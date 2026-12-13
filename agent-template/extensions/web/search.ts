/**
 * Web search backends, tried in order:
 *   1. Brave Search API, when BRAVE_API_KEY is set (stable, needs a free key).
 *   2. Bing, scraped in the headless browser (keyless default).
 *   3. DuckDuckGo's HTML endpoint via plain fetch (often answers with a CAPTCHA).
 * Google, Mojeek and Startpage block automated clients; Brave's HTML cloaks URLs.
 */

import type { BrowserManager } from "./browser.ts";
import { deps, MissingDepsError } from "./deps.ts";

export interface SearchResult {
	title: string;
	url: string;
	snippet: string;
}

export interface SearchOutcome {
	backend: "brave" | "bing" | "duckduckgo";
	results: SearchResult[];
	/** Backends that failed before the one used, with their reasons. */
	failures: string[];
}

const TIMEOUT = 20_000;
export const DEFAULT_UA =
	"Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/140.0.0.0 Safari/537.36";

const clean = (s: string | null | undefined) =>
	(s || "")
		.replace(/<[^>]*>/g, "")
		.replace(/&nbsp;/g, " ")
		.replace(/&amp;/g, "&")
		.replace(/&lt;/g, "<")
		.replace(/&gt;/g, ">")
		.replace(/&quot;/g, '"')
		.replace(/&#0?39;|&apos;/g, "'")
		.replace(/\s+/g, " ")
		.trim();

function timeoutSignal(signal?: AbortSignal): AbortSignal {
	const t = AbortSignal.timeout(TIMEOUT);
	return signal ? AbortSignal.any([signal, t]) : t;
}

async function searchBrave(query: string, count: number, key: string, signal?: AbortSignal): Promise<SearchResult[]> {
	const url = `https://api.search.brave.com/res/v1/web/search?q=${encodeURIComponent(query)}&count=${count}`;
	const res = await fetch(url, {
		headers: { Accept: "application/json", "X-Subscription-Token": key },
		signal: timeoutSignal(signal),
	});
	if (!res.ok) throw new Error(`Brave API HTTP ${res.status}: ${clean((await res.text()).slice(0, 200))}`);
	const data: any = await res.json();
	return ((data?.web?.results ?? []) as any[]).slice(0, count).map((r) => ({
		title: clean(r.title),
		url: String(r.url ?? ""),
		snippet: clean(r.description),
	}));
}

/** Bing wraps result links as /ck/a?...&u=a1<base64url(real url)>. */
export function decodeBingUrl(href: string): string {
	try {
		const u = new URL(href, "https://www.bing.com");
		if (u.hostname.endsWith("bing.com") && u.pathname.startsWith("/ck/")) {
			const enc = u.searchParams.get("u");
			if (enc) {
				const real = Buffer.from(enc.replace(/^a1/, ""), "base64url").toString("utf8");
				if (/^https?:\/\//i.test(real)) return real;
			}
		}
		return u.href;
	} catch {
		return href;
	}
}

async function searchBing(
	mgr: BrowserManager,
	query: string,
	count: number,
	signal?: AbortSignal,
): Promise<SearchResult[]> {
	const context = await mgr.newContext();
	const abort = () => context.close().catch(() => {});
	signal?.addEventListener("abort", abort, { once: true });
	try {
		await context.route("**/*", (route: any) => {
			const t = route.request().resourceType();
			return ["image", "media", "font"].includes(t) ? route.abort() : route.continue();
		});
		const page = await context.newPage();
		// One page only: Bing redirects automated clients asking for page 2 back to page 1.
		const url = `https://www.bing.com/search?q=${encodeURIComponent(query)}&setlang=en-US&cc=US`;
		try {
			await page.goto(url, { waitUntil: "domcontentloaded", timeout: 30_000 });
		} catch (e: any) {
			if (!/ERR_ABORTED|interrupted by another navigation/i.test(String(e?.message))) throw e;
		}
		await page.waitForSelector("#b_results > li.b_algo", { timeout: 8000 }).catch(() => {});
		const raw: { title: string; href: string; snippet: string }[] = await page.$$eval(
			"#b_results > li.b_algo",
			(items: Element[]) =>
				items.map((li) => {
					const a = li.querySelector("h2 a");
					const p = li.querySelector(".b_caption p") || li.querySelector("p");
					return {
						title: li.querySelector("h2")?.textContent || "",
						href: a?.getAttribute("href") || "",
						snippet: p?.textContent || "",
					};
				}),
		);
		const results: SearchResult[] = [];
		const seen = new Set<string>();
		for (const r of raw) {
			if (!r.href) continue;
			const real = decodeBingUrl(r.href);
			if (seen.has(real)) continue;
			seen.add(real);
			results.push({ title: clean(r.title), url: real, snippet: clean(r.snippet) });
		}
		return results.slice(0, count);
	} finally {
		signal?.removeEventListener("abort", abort);
		await context.close().catch(() => {});
	}
}

async function searchDuckDuckGo(
	query: string,
	count: number,
	userAgent: string,
	signal?: AbortSignal,
): Promise<SearchResult[]> {
	const res = await fetch("https://html.duckduckgo.com/html/", {
		method: "POST",
		headers: {
			"User-Agent": userAgent,
			"Content-Type": "application/x-www-form-urlencoded",
			Accept: "text/html",
			"Accept-Language": "en-US,en;q=0.9",
		},
		body: new URLSearchParams({ q: query }).toString(),
		signal: timeoutSignal(signal),
	});
	const html = await res.text();
	if (/bots use DuckDuckGo too|anomaly-modal|challenge-form/i.test(html)) {
		throw new Error("DuckDuckGo answered with a CAPTCHA");
	}
	if (!res.ok) {
		const blocked = res.status === 403 || /error getting results/i.test(html);
		throw new Error(`DuckDuckGo HTTP ${res.status}${blocked ? " (it blocks automated requests from this network)" : ""}`);
	}
	const { JSDOM, VirtualConsole } = deps();
	const dom = new JSDOM(html, { url: "https://html.duckduckgo.com/html/", virtualConsole: new VirtualConsole() });
	try {
		const out: SearchResult[] = [];
		for (const r of dom.window.document.querySelectorAll(".result")) {
			if (r.classList.contains("result--ad")) continue;
			const a = r.querySelector("a.result__a");
			if (!a) continue;
			let url = a.getAttribute("href") || "";
			try {
				const u = new URL(url, "https://duckduckgo.com");
				url = u.searchParams.get("uddg") || u.href;
			} catch {
				/* keep raw */
			}
			out.push({ title: clean(a.textContent), url, snippet: clean(r.querySelector(".result__snippet")?.textContent) });
			if (out.length >= count) break;
		}
		return out;
	} finally {
		dom.window.close();
	}
}

const errMsg = (e: unknown) => (e instanceof Error ? e.message : String(e)).split("\n")[0];

export async function webSearch(
	mgr: BrowserManager,
	query: string,
	count: number,
	signal?: AbortSignal,
): Promise<SearchOutcome> {
	const failures: string[] = [];
	const key = process.env.BRAVE_API_KEY;
	if (key) {
		try {
			const results = await searchBrave(query, count, key, signal);
			if (results.length) return { backend: "brave", results, failures };
			failures.push("brave: no results");
		} catch (e) {
			if (signal?.aborted) throw new Error("web_search cancelled");
			failures.push(`brave: ${errMsg(e)}`);
		}
	}
	try {
		const results = await searchBing(mgr, query, count, signal);
		if (results.length) return { backend: "bing", results, failures };
		failures.push("bing: no results");
	} catch (e) {
		if (signal?.aborted) throw new Error("web_search cancelled");
		// Missing deps means no browser *and* no jsdom: nothing else can work.
		if (e instanceof MissingDepsError) throw e;
		failures.push(`bing: ${errMsg(e)}`);
	}
	try {
		const results = await searchDuckDuckGo(query, count, mgr.userAgent || DEFAULT_UA, signal);
		if (results.length) return { backend: "duckduckgo", results, failures };
		failures.push("duckduckgo: no results");
	} catch (e) {
		if (signal?.aborted) throw new Error("web_search cancelled");
		failures.push(`duckduckgo: ${errMsg(e)}`);
	}
	throw new Error(
		`web_search failed (${failures.join("; ")}). Try the browser tool on a search page, ` +
			"or ask the person to set BRAVE_API_KEY for the Brave Search API.",
	);
}

export function formatResults(query: string, outcome: SearchOutcome): string {
	const lines = [`Results for "${query}" via ${outcome.backend}:`];
	outcome.results.forEach((r, i) => {
		lines.push(`${i + 1}. ${r.title || "(no title)"}`);
		lines.push(`   ${r.url}`);
		if (r.snippet) lines.push(`   ${r.snippet}`);
	});
	return lines.join("\n");
}
