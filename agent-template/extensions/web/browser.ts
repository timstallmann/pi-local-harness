/**
 * Headless Chromium for the web tools.
 *
 * One browser process per pi session, started on first use and closed on
 * session shutdown. Every context is a fresh in-memory profile (no user data
 * dir): no cookies, logins or history survive the context, let alone the VM.
 */

import { open, stat } from "node:fs/promises";
import { deps } from "./deps.ts";

const NAV_TIMEOUT = 30_000;
/** Largest response body the web tools read (fast fetch and browser alike). */
export const MAX_BODY = 10 * 1024 * 1024;

/** A response too large to read in the browser; the caller falls back to a capped fetch. */
export class TooLargeError extends Error {}

const mb = (n: number) => `${(n / 1024 / 1024).toFixed(1)}MB`;

export class BrowserManager {
	private browser: any;
	private launching: Promise<any> | undefined;
	/** Chromium's child process; ref'd only while a tool uses it (see use()). */
	private proc: any;
	private busy = 0;
	userAgent = "";

	/**
	 * Runs fn while holding Chromium's process and pipes ref'd. When idle they
	 * are unref'd, so a launched browser never keeps Node (e.g. `pi -p`, a
	 * subagent child) alive; Playwright kills it in its process 'exit' hook.
	 */
	async use<T>(fn: () => Promise<T>): Promise<T> {
		this.busy++;
		this.applyRef();
		try {
			return await fn();
		} finally {
			this.busy--;
			this.applyRef();
		}
	}

	private applyRef(): void {
		const p = this.proc;
		if (!p) return;
		const m = this.busy > 0 ? "ref" : "unref";
		try {
			p[m]();
			for (const s of p.stdio ?? []) s?.[m]?.();
		} catch {
			/* best effort */
		}
	}

	async get(): Promise<any> {
		if (this.browser?.isConnected()) return this.browser;
		if (!this.launching) {
			this.launching = (async () => {
				const { chromium } = deps().playwright;
				const browser = await chromium.launch({ headless: true, args: ["--disable-dev-shm-usage"] });
				const major = String(browser.version()).split(".")[0];
				// Headless Chromium announces itself as "HeadlessChrome", which many sites block.
				this.userAgent = `Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/${major}.0.0.0 Safari/537.36`;
				// Playwright does not expose the process of a launched browser; find it among
				// Node's handles (the newest Chromium started with a debugging pipe).
				const procs = ((process as any)._getActiveHandles?.() ?? []).filter(
					(h: any) => h?.exitCode === null && h.spawnargs?.includes?.("--remote-debugging-pipe"),
				);
				const proc = procs[procs.length - 1];
				browser.on("disconnected", () => {
					if (this.browser === browser) this.browser = undefined;
					if (this.proc === proc) this.proc = undefined;
				});
				this.browser = browser;
				this.proc = proc;
				this.applyRef();
				return browser;
			})().finally(() => {
				this.launching = undefined;
			});
		}
		return this.launching;
	}

	/** A fresh, throwaway context (incognito-like; never persisted). */
	async newContext(options: Record<string, unknown> = {}): Promise<any> {
		const browser = await this.get();
		return browser.newContext({
			userAgent: this.userAgent,
			locale: "en-US",
			viewport: { width: 1280, height: 900 },
			acceptDownloads: false,
			...options,
		});
	}

	async close(): Promise<void> {
		const b = this.browser;
		this.browser = undefined;
		if (!b) return;
		// A wedged browser must not stall shutdown: give it 5s, then let the exit hook kill it.
		await Promise.race([b.close().catch(() => {}), new Promise((r) => setTimeout(r, 5000).unref())]);
	}
}

/** Waits briefly for a page to settle after navigation or an action. */
export async function settle(page: any, ms = 3000): Promise<void> {
	await page.waitForLoadState("domcontentloaded", { timeout: NAV_TIMEOUT }).catch(() => {});
	await page.waitForLoadState("networkidle", { timeout: ms }).catch(() => {});
}

/** Bot-check interstitials that usually clear by themselves in a real browser. */
async function waitOutChallenge(page: any, signal?: AbortSignal): Promise<void> {
	for (let i = 0; i < 8 && !signal?.aborted; i++) {
		const title = await page.title().catch(() => "");
		if (!/just a moment|attention required|checking your browser|please wait/i.test(title)) return;
		await page.waitForTimeout(1000);
	}
}

/** goto with one retry: a page still busy with its own navigation aborts ours. */
export async function gotoPage(page: any, url: string, signal?: AbortSignal): Promise<any> {
	let response: any;
	try {
		response = await page.goto(url, { waitUntil: "domcontentloaded", timeout: NAV_TIMEOUT });
	} catch (e: any) {
		if (signal?.aborted || !/ERR_ABORTED|interrupted by another navigation/i.test(String(e?.message))) throw e;
		await page.waitForTimeout(500);
		response = await page.goto(url, { waitUntil: "domcontentloaded", timeout: NAV_TIMEOUT });
	}
	if (signal?.aborted) return response;
	await settle(page);
	await waitOutChallenge(page, signal);
	return response;
}

export interface Rendered {
	html: string;
	url: string;
	status: number;
	title: string;
	/**
	 * Set when the URL is not an HTML page: a download (e.g. a PDF behind a bot
	 * check) or a resource Chromium shows in a viewer (JSON, text, images).
	 */
	file?: { body: Buffer; contentType: string; filename: string; capped: boolean };
}

/** Reads at most MAX_BODY bytes of a file. */
async function readCapped(file: string): Promise<{ body: Buffer; capped: boolean }> {
	const size = (await stat(file)).size;
	const fh = await open(file, "r");
	try {
		const body = Buffer.alloc(Math.min(size, MAX_BODY));
		await fh.read(body, 0, body.length, 0);
		return { body, capped: size > MAX_BODY };
	} finally {
		await fh.close();
	}
}

/**
 * Renders a URL in a throwaway context and returns the resulting HTML.
 * Images, media and fonts are skipped: only the DOM is wanted.
 */
export async function renderHtml(mgr: BrowserManager, url: string, signal?: AbortSignal): Promise<Rendered> {
	if (signal?.aborted) throw new Error("cancelled");
	const context = await mgr.newContext({ acceptDownloads: true });
	const abort = () => context.close().catch(() => {});
	signal?.addEventListener("abort", abort, { once: true });
	try {
		if (signal?.aborted) throw new Error("cancelled");
		await context.route("**/*", (route: any) => {
			const t = route.request().resourceType();
			return ["image", "media", "font"].includes(t) ? route.abort() : route.continue();
		});
		const page = await context.newPage();
		// Size of the latest main-frame response, to refuse huge downloads early.
		let navLength = 0;
		page.on("response", (r: any) => {
			if (r.frame() === page.mainFrame() && r.request().isNavigationRequest()) {
				navLength = Number(r.headers()["content-length"]) || 0;
			}
		});
		const download = page.waitForEvent("download", { timeout: NAV_TIMEOUT + 15_000 }).catch(() => undefined);
		let response: any;
		try {
			response = await gotoPage(page, url, signal);
		} catch (e: any) {
			if (!/download is starting/i.test(String(e?.message))) throw e;
			const d = await download;
			if (!d) throw e;
			if (navLength > MAX_BODY) {
				await d.cancel().catch(() => {});
				throw new TooLargeError(`download is ${mb(navLength)}, over the ${mb(MAX_BODY)} limit`);
			}
			let timer: NodeJS.Timeout | undefined;
			const file: string | null = await Promise.race([
				d.path(),
				new Promise<null>((r) => {
					timer = setTimeout(() => r(null), 60_000);
				}),
			]).finally(() => clearTimeout(timer));
			if (!file) {
				await d.cancel().catch(() => {});
				throw new Error("download did not finish within 60s");
			}
			const { body, capped } = await readCapped(file);
			return { html: "", url: d.url(), status: 200, title: "", file: { body, capped, contentType: "", filename: d.suggestedFilename() } };
		}
		const status = response?.status() ?? 0;
		const headers = (await response?.allHeaders().catch(() => ({}))) ?? {};
		const contentType = String(headers["content-type"] ?? "");
		// Same document as the response (no client-side redirect since) and not HTML.
		if (contentType && !/html/i.test(contentType) && response.url() === page.url()) {
			const length = Number(headers["content-length"]) || 0;
			if (length > MAX_BODY) throw new TooLargeError(`response is ${mb(length)}, over the ${mb(MAX_BODY)} limit`);
			const body: Buffer | undefined = await response.body().catch(() => undefined);
			if (body) {
				const capped = body.length > MAX_BODY;
				const file = { body: capped ? body.subarray(0, MAX_BODY) : body, contentType, filename: "", capped };
				return { html: "", url: page.url(), status, title: "", file };
			}
		}
		return { html: await page.content(), url: page.url(), status, title: await page.title() };
	} finally {
		signal?.removeEventListener("abort", abort);
		await context.close().catch(() => {});
	}
}

// ---------------------------------------------------------------------------
// Page snapshot: a screen-reader-like text view of the page with numbered refs
// for interactive elements, e.g.
//   ## Sign in
//   Email [3 textbox "Email" value=""] [4 button "Continue"]
// Refs are stored as data-pibox-ref attributes, so they stay stable while the
// element exists, and are clicked via a CSS locator (which pierces open shadow DOM).
// ---------------------------------------------------------------------------

export interface SnapshotOptions {
	/** Whole page instead of the viewport and the screen below it. */
	full: boolean;
	maxChars: number;
	/** Only list interactive elements whose text matches (case-insensitive), page-wide. */
	find?: string;
	/** Highest ref handed out so far in this browser session; new refs continue above it. */
	lastRef: number;
}

export interface SnapshotResult {
	text: string;
	truncated: boolean;
	scrollY: number;
	pageHeight: number;
	viewportHeight: number;
	refs: number;
	/** Highest ref now in use (pass back as lastRef next time). */
	lastRef: number;
}

// Runs inside the page. Must be self-contained (serialised by Playwright).
function snapshotInPage(opts: SnapshotOptions): SnapshotResult {
	const w = window as any;
	// Refs never repeat within a session: a ref from an earlier page cannot hit an element on this one.
	w.__piboxRefSeq = Math.max(w.__piboxRefSeq || 0, opts.lastRef);
	const vh = window.innerHeight;
	const top = opts.full || opts.find ? -Infinity : -50;
	const bottom = opts.full || opts.find ? Infinity : vh * 2;
	const SKIP = new Set(["SCRIPT", "STYLE", "NOSCRIPT", "TEMPLATE", "HEAD", "META", "LINK", "IFRAME", "OBJECT"]);
	const BLOCK = new Set([
		"ADDRESS", "ARTICLE", "ASIDE", "BLOCKQUOTE", "BR", "DD", "DETAILS", "DIALOG", "DIV", "DL", "DT", "FIELDSET",
		"FIGCAPTION", "FIGURE", "FOOTER", "FORM", "H1", "H2", "H3", "H4", "H5", "H6", "HEADER", "HR", "LI", "MAIN",
		"NAV", "OL", "P", "PRE", "SECTION", "TABLE", "TR", "UL",
	]);
	const INTERACTIVE_ROLES = new Set([
		"button", "link", "checkbox", "radio", "tab", "menuitem", "menuitemcheckbox", "menuitemradio", "option",
		"switch", "combobox", "textbox", "searchbox", "slider", "spinbutton", "treeitem",
	]);
	const clip = (s: string, n: number) => (s.length > n ? `${s.slice(0, n - 1)}…` : s);
	const norm = (s: string | null | undefined) => (s || "").replace(/\s+/g, " ").trim();

	const shown = (el: Element) => {
		const r = el.getBoundingClientRect();
		return r.width > 1 && r.height > 1 && (el as any).checkVisibility?.({ opacityProperty: true, visibilityProperty: true }) !== false;
	};
	/** A label standing in for its hidden checkbox/radio (custom-styled controls). */
	const proxied = (el: Element): HTMLInputElement | null => {
		const c = el.tagName === "LABEL" ? (el as HTMLLabelElement).control : null;
		return c instanceof HTMLInputElement && (c.type === "checkbox" || c.type === "radio") && !shown(c) ? c : null;
	};

	function roleOf(el: Element): string | null {
		const explicit = el.getAttribute("role");
		if (explicit && INTERACTIVE_ROLES.has(explicit)) return explicit;
		const tag = el.tagName;
		if (tag === "LABEL") return proxied(el)?.type ?? null;
		if (tag === "A") return (el as HTMLAnchorElement).hasAttribute("href") ? "link" : null;
		if (tag === "BUTTON" || tag === "SUMMARY") return "button";
		if (tag === "SELECT") return "combobox";
		if (tag === "TEXTAREA") return "textbox";
		if (tag === "INPUT") {
			const t = ((el as HTMLInputElement).type || "text").toLowerCase();
			if (t === "hidden") return null;
			if (["button", "submit", "reset", "image"].includes(t)) return "button";
			if (t === "checkbox" || t === "radio") {
				// Visually hidden behind a styled label: the label is listed instead.
				const labels = Array.from((el as HTMLInputElement).labels ?? []);
				return !shown(el) && labels.some(shown) ? null : t;
			}
			if (t === "range") return "slider";
			if (t === "search") return "searchbox";
			return "textbox";
		}
		const ce = el.getAttribute("contenteditable");
		if (ce === "" || ce === "true") return "textbox";
		if (el.hasAttribute("onclick")) return "button";
		return null;
	}

	function nameOf(el: Element): string {
		const label = el.getAttribute("aria-label");
		if (label) return norm(label);
		const by = el.getAttribute("aria-labelledby");
		if (by) {
			const t = by.split(/\s+/).map((id) => document.getElementById(id)?.textContent || "").join(" ");
			if (norm(t)) return norm(t);
		}
		if (el instanceof HTMLInputElement || el instanceof HTMLTextAreaElement || el instanceof HTMLSelectElement) {
			const labels = (el as HTMLInputElement).labels;
			if (labels && labels.length) return norm(Array.from(labels).map((l) => l.textContent).join(" "));
			if (el instanceof HTMLInputElement && ["button", "submit", "reset"].includes(el.type)) return norm(el.value);
			return norm(el.getAttribute("placeholder") || el.getAttribute("title") || el.getAttribute("name"));
		}
		const text = norm((el as HTMLElement).innerText ?? el.textContent);
		if (text) return text;
		const img = el.querySelector("img[alt]");
		return norm(el.getAttribute("title") || img?.getAttribute("alt") || "");
	}

	function describe(el: Element, role: string): string {
		let ref = el.getAttribute("data-pibox-ref");
		if (!ref) {
			ref = String(++w.__piboxRefSeq);
			el.setAttribute("data-pibox-ref", ref);
		}
		const bits = [`${ref} ${role}`];
		const fullName = nameOf(el);
		recentNames.push(fullName.toLowerCase());
		if (recentNames.length > 4) recentNames.shift();
		const name = clip(fullName, 80);
		if (name) bits.push(JSON.stringify(name));
		const proxy = proxied(el);
		if (proxy) {
			bits.push(proxy.checked ? "checked" : "unchecked");
		} else if (el instanceof HTMLInputElement || el instanceof HTMLTextAreaElement) {
			if (el instanceof HTMLInputElement && (el.type === "checkbox" || el.type === "radio")) {
				bits.push(el.checked ? "checked" : "unchecked");
			} else if (role === "textbox" || role === "searchbox" || role === "slider") {
				const v = el instanceof HTMLInputElement && el.type === "password" && el.value ? "•••" : el.value;
				bits.push(`value=${JSON.stringify(clip(v, 60))}`);
			}
		} else if (el instanceof HTMLSelectElement) {
			bits.push(`selected=${JSON.stringify(clip(norm(el.selectedOptions[0]?.textContent), 60))}`);
			const opts = Array.from(el.options).slice(0, 8).map((o) => clip(norm(o.textContent), 30));
			bits.push(`options=${JSON.stringify(opts)}${el.options.length > 8 ? `+${el.options.length - 8}` : ""}`);
		} else if (role === "link") {
			const href = (el as HTMLAnchorElement).href || "";
			try {
				const u = new URL(href);
				const here = u.origin === location.origin && u.pathname === location.pathname && u.search === location.search;
				const target = here && u.hash ? u.hash : u.origin === location.origin ? u.pathname + u.search + u.hash : href;
				if (target && !/^javascript:/i.test(href)) bits.push(`→ ${clip(target, 80)}`);
			} catch {
				/* no href shown */
			}
		}
		const aria = el.getAttribute("aria-expanded");
		if (aria) bits.push(aria === "true" ? "expanded" : "collapsed");
		if ((el as HTMLButtonElement).disabled || el.getAttribute("aria-disabled") === "true") bits.push("disabled");
		return `[${bits.join(" ")}]`;
	}

	function inRegion(rect: DOMRect): boolean {
		return rect.width > 0 && rect.height > 0 && rect.bottom > top && rect.top < bottom;
	}

	const out: string[] = [];
	// Names of the last few refs: card layouts repeat a link's name as plain text.
	const recentNames: string[] = [];
	let line = "";
	let refs = 0;
	let size = 0;
	let truncated = false;
	/**
	 * Ends the current line. A line holding only a list/heading marker is kept
	 * for the next line when `carry` is set (an <li> whose content is in a <div>).
	 */
	const flush = (carry = false) => {
		const t = line.replace(/\s+/g, " ").trim();
		line = "";
		if (/^(-|#+)$/.test(t)) {
			if (carry) line = `${t} `;
			return;
		}
		const bare = t.replace(/^(-|#+) /, "").toLowerCase();
		if (t && !(bare.length > 15 && recentNames.includes(bare))) {
			out.push(t);
			size += t.length + 1;
		}
		if (size > opts.maxChars) truncated = true;
	};
	const range = document.createRange();
	const needle = opts.find?.toLowerCase();

	// skipText: inside a <label> of a listed control (its text is the control's name).
	function walk(node: Node, skipText = false): void {
		if (truncated) return;
		if (node.nodeType === Node.TEXT_NODE) {
			if (needle || skipText) return;
			const text = node.textContent || "";
			if (!text.trim()) {
				line += " ";
				return;
			}
			range.selectNodeContents(node);
			if (!inRegion(range.getBoundingClientRect())) return;
			line += text; // keeps the page's own spacing ("word, word"), normalised in flush
			return;
		}
		if (node.nodeType !== Node.ELEMENT_NODE && node.nodeType !== Node.DOCUMENT_FRAGMENT_NODE) return;
		const el = node as Element;
		let block = false;
		let spaced = false;
		if (node.nodeType === Node.ELEMENT_NODE) {
			if (SKIP.has(el.tagName) || el.getAttribute("aria-hidden") === "true") return;
			const display = getComputedStyle(el).display;
			// checkVisibility() is false for display:contents (no box) but its children render.
			if (display !== "contents" && (el as any).checkVisibility?.({ visibilityProperty: true }) === false) return;
			const role = roleOf(el);
			if (role) {
				if (!inRegion(el.getBoundingClientRect())) return;
				if (needle && !nameOf(el).toLowerCase().includes(needle)) return;
				line += `${/\S$/.test(line) ? " " : ""}${describe(el, role)}`;
				refs++;
				if (needle) flush();
				return; // its text is in the name
			}
			if (el.tagName === "LABEL") {
				const c = (el as HTMLLabelElement).control;
				if (c && c !== el && roleOf(c) && shown(c)) skipText = true;
			}
			block = BLOCK.has(el.tagName);
			// Inline-blocks, flex items, table cells: keep words of neighbours apart.
			spaced = !block && display !== "inline" && display !== "contents";
			if (block) flush(true);
			if (spaced) line += " ";
			if (!needle) {
				if (/^H[1-6]$/.test(el.tagName)) line += `${"#".repeat(Number(el.tagName[1]))} `;
				else if (el.tagName === "LI") line += "- ";
			}
			if ((el as HTMLElement).shadowRoot) walk((el as HTMLElement).shadowRoot as ShadowRoot, skipText);
		}
		for (const child of Array.from(node.childNodes)) walk(child, skipText);
		if (block) flush();
		else if (spaced) line += " ";
	}

	if (document.body) walk(document.body);
	flush();
	let text = out.join("\n");
	if (text.length > opts.maxChars) text = text.slice(0, opts.maxChars);
	return {
		text,
		truncated,
		scrollY: Math.round(window.scrollY),
		pageHeight: Math.round(document.documentElement.scrollHeight),
		viewportHeight: vh,
		refs,
		lastRef: w.__piboxRefSeq,
	};
}

export async function snapshot(page: any, opts: SnapshotOptions): Promise<SnapshotResult> {
	try {
		return await page.evaluate(snapshotInPage, opts);
	} catch (e: any) {
		// The page navigated mid-snapshot (late redirect, error page): settle and retry once.
		if (!/context was destroyed|navigat/i.test(String(e?.message))) throw e;
		await settle(page);
		return page.evaluate(snapshotInPage, opts);
	}
}
