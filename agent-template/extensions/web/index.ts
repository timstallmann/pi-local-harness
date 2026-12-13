/**
 * Web tools for pibox: web_fetch (page -> markdown), web_search, and an
 * interactive headless browser. Dependencies and Chromium live in the image
 * at /opt/pibox-web (see deps.ts); nothing starts until a tool is used.
 */

import { execFile } from "node:child_process";
import { createHash } from "node:crypto";
import { mkdir, writeFile } from "node:fs/promises";
import path from "node:path";
import { StringEnum } from "@earendil-works/pi-ai";
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { formatSize, truncateHead } from "@earendil-works/pi-coding-agent";
import { Text } from "@earendil-works/pi-tui";
import { Type } from "typebox";
import { BrowserManager, gotoPage, renderHtml, settle, snapshot } from "./browser.ts";
import { MissingDepsError } from "./deps.ts";
import { type Extracted, htmlToMarkdown, needsBrowser } from "./extract.ts";
import { DEFAULT_UA, formatResults, webSearch } from "./search.ts";

const TMP = "/tmp/pibox-web";
const FETCH_TIMEOUT = 20_000;
const MAX_BODY = 10 * 1024 * 1024;
const MAX_IMAGE = 5 * 1024 * 1024;
const MAX_LINES = 800;
const maxBytes = () => Number(process.env.PIBOX_WEB_MAX_BYTES) || 20_000;

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

const shortHash = (s: string) => createHash("sha1").update(s).digest("hex").slice(0, 8);

function normalizeUrl(raw: string): string {
	const s = raw.trim();
	if (/^[a-z][a-z0-9+.-]*:/i.test(s)) return s;
	return `https://${s.replace(/^\/\//, "")}`;
}

function hostOf(url: string): string {
	try {
		return new URL(url).hostname.replace(/[^a-z0-9.-]/gi, "_") || "page";
	} catch {
		return "page";
	}
}

/** First line of an error message, without Playwright's call log. */
function errText(e: unknown): string {
	if (e instanceof MissingDepsError) return e.message;
	let msg = e instanceof Error ? e.message : String(e);
	const cause = (e as any)?.cause;
	if (cause) msg += ` (${cause.code || cause.message || cause})`;
	msg = msg.split(/\n\s*(Call log|=====)/)[0].replace(/^\w+\.\w+: /, "");
	return msg.length > 400 ? `${msg.slice(0, 400)}…` : msg;
}

async function saveFile(name: string, data: string | Uint8Array, sub = ""): Promise<string> {
	const dir = path.join(TMP, sub);
	await mkdir(dir, { recursive: true });
	const file = path.join(dir, name);
	await writeFile(file, data);
	return file;
}

const EXT: Record<string, string> = {
	"application/pdf": "pdf",
	"application/zip": "zip",
	"application/gzip": "gz",
	"application/octet-stream": "bin",
	"image/png": "png",
	"image/jpeg": "jpg",
	"image/gif": "gif",
	"image/webp": "webp",
	"image/svg+xml": "svg",
};

function fileNameFor(url: string, mime: string): string {
	let base = "";
	try {
		base = path.basename(new URL(url).pathname);
	} catch {
		/* none */
	}
	base = base.replace(/[^a-z0-9._-]/gi, "_").slice(0, 60);
	const ext = EXT[mime] || mime.split("/")[1]?.replace(/[^a-z0-9]/gi, "") || "bin";
	if (!base || base === "_") base = hostOf(url);
	const have = path.extname(base).slice(1).toLowerCase();
	if (have !== ext && !(ext === "jpg" && have === "jpeg")) base += `.${ext}`;
	return `${shortHash(url)}-${base}`;
}

interface Truncated {
	text: string;
	truncated: boolean;
	savedPath?: string;
}

/** Truncates page text for the model; the full text goes to a file it can read. */
async function truncatePage(full: string, url: string): Promise<Truncated> {
	const t = truncateHead(full, { maxLines: MAX_LINES, maxBytes: maxBytes() });
	if (!t.truncated) return { text: full, truncated: false };
	const savedPath = await saveFile(`${hostOf(url)}-${shortHash(url + full.length)}.md`, full, "pages");
	let text = t.content;
	const shownLines = t.outputLines;
	if (t.truncatedBy === "bytes" && t.outputBytes < maxBytes() / 2) {
		// The next line alone is huge (minified text, one-line tables): show part of it
		// rather than (almost) nothing. The model continues from that line.
		text = Buffer.from(full).subarray(0, maxBytes()).toString("utf8").replace(/\uFFFD+$/, "");
	}
	const partial = text.length > t.content.length ? `, line ${shownLines + 1} in part` : "";
	text +=
		`\n\n[Truncated: showing ${shownLines} of ${t.totalLines} lines${partial} (${formatSize(Buffer.byteLength(text))} of ` +
		`${formatSize(t.totalBytes)}). Full text saved to ${savedPath}; use the read tool with offset=${shownLines + 1} to continue.]`;
	return { text, truncated: true, savedPath };
}

function pageHeader(title: string, url: string, via: string, extra: string[] = []): string {
	return [title ? `# ${title}` : "", `URL: ${url}`, `Via: ${via}`, ...extra].filter(Boolean).join("\n");
}

function runPdftotext(file: string, signal?: AbortSignal): Promise<string> {
	return new Promise((resolve, reject) => {
		execFile(
			"pdftotext",
			["-enc", "UTF-8", file, "-"],
			{ maxBuffer: 64 * 1024 * 1024, signal, timeout: 60_000 },
			(err, stdout) => (err ? reject(err) : resolve(stdout)),
		);
	});
}

/** Reads a response body up to MAX_BODY bytes. */
async function readBody(res: Response): Promise<{ buf: Buffer; capped: boolean }> {
	if (!res.body) return { buf: Buffer.alloc(0), capped: false };
	const chunks: Uint8Array[] = [];
	let size = 0;
	let capped = false;
	const reader = res.body.getReader();
	while (true) {
		const { done, value } = await reader.read();
		if (done) break;
		chunks.push(value);
		size += value.byteLength;
		if (size >= MAX_BODY) {
			capped = true;
			await reader.cancel().catch(() => {});
			break;
		}
	}
	return { buf: Buffer.concat(chunks).subarray(0, MAX_BODY), capped };
}

function decodeText(buf: Buffer, contentType: string): string {
	let charset = /charset=["']?([\w-]+)/i.exec(contentType)?.[1];
	if (!charset) charset = /<meta[^>]+charset=["']?([\w-]+)/i.exec(buf.subarray(0, 4096).toString("latin1"))?.[1];
	try {
		return new TextDecoder(charset || "utf-8").decode(buf);
	} catch {
		return new TextDecoder("utf-8").decode(buf);
	}
}

// ---------------------------------------------------------------------------
// web_fetch
// ---------------------------------------------------------------------------

type Kind = "html" | "json" | "text" | "pdf" | "image" | "binary";

interface FetchDetails {
	url: string;
	finalUrl: string;
	status: number;
	contentType: string;
	kind: Kind;
	via: "fast" | "browser";
	title: string;
	truncated: boolean;
	savedPath?: string;
	note?: string;
}

interface ToolOut<D> {
	content: ({ type: "text"; text: string } | { type: "image"; data: string; mimeType: string })[];
	details: D;
}

async function webFetch(
	mgr: BrowserManager,
	rawUrl: string,
	render: "auto" | "fast" | "browser",
	signal: AbortSignal | undefined,
	modelSeesImages: boolean,
): Promise<ToolOut<FetchDetails>> {
	const url = normalizeUrl(rawUrl);
	if (!/^https?:/i.test(url)) throw new Error(`web_fetch only supports http(s) URLs, got: ${rawUrl}`);

	const htmlResult = async (html: string, finalUrl: string, status: number, via: "fast" | "browser", note?: string) => {
		const ex = htmlToMarkdown(html, finalUrl);
		return finish(ex, finalUrl, status, "text/html", via, note);
	};
	const finish = async (
		ex: Extracted,
		finalUrl: string,
		status: number,
		contentType: string,
		via: "fast" | "browser",
		note?: string,
	): Promise<ToolOut<FetchDetails>> => {
		const extra: string[] = [];
		if (status && (status < 200 || status >= 300)) extra.push(`Status: HTTP ${status} (content shown anyway)`);
		if (note) extra.push(`Note: ${note}`);
		const full = `${pageHeader(ex.title, finalUrl, `${via}, ${ex.mode}`, extra)}\n\n${ex.markdown || "(no readable text)"}`;
		const t = await truncatePage(full, finalUrl);
		return {
			content: [{ type: "text", text: t.text }],
			details: {
				url,
				finalUrl,
				status,
				contentType,
				kind: "html",
				via,
				title: ex.title,
				truncated: t.truncated,
				savedPath: t.savedPath,
				note,
			},
		};
	};
	const viaBrowser = async (note?: string) => {
		const r = await renderHtml(mgr, url, signal);
		if (r.file) {
			const { body, filename } = r.file;
			const contentType = r.file.contentType.toLowerCase();
			let mime = contentType.split(";")[0].trim();
			if (!mime || mime === "application/octet-stream") {
				const pdf = body.subarray(0, 8).toString("latin1").startsWith("%PDF") || /\.pdf$/i.test(filename);
				mime = pdf ? "application/pdf" : "application/octet-stream";
			}
			return bodyResult(
				{ url, finalUrl: r.url, status: r.status, mime, contentType: contentType || mime, buf: body, capped: false, via: "browser" },
				signal,
				modelSeesImages,
			);
		}
		return htmlResult(r.html, r.url, r.status, "browser", note);
	};

	if (render === "browser") {
		try {
			return await viaBrowser();
		} catch (e) {
			if (signal?.aborted) throw new Error("web_fetch cancelled");
			if (e instanceof MissingDepsError) throw e;
			// Downloads (PDFs, files) do not render; the fast path handles them.
			if (!/download/i.test(errText(e))) throw new Error(`web_fetch: browser could not load ${url}: ${errText(e)}`);
		}
	}

	let res: Response;
	const timeout = AbortSignal.timeout(FETCH_TIMEOUT);
	try {
		res = await fetch(url, {
			redirect: "follow",
			signal: signal ? AbortSignal.any([signal, timeout]) : timeout,
			headers: {
				"User-Agent": mgr.userAgent || DEFAULT_UA,
				Accept: "text/html,application/xhtml+xml,application/xml;q=0.9,application/json;q=0.8,*/*;q=0.7",
				"Accept-Language": "en-US,en;q=0.9",
			},
		});
	} catch (e) {
		if (signal?.aborted) throw new Error("web_fetch cancelled");
		if (timeout.aborted) throw new Error(`web_fetch: ${url} timed out after ${FETCH_TIMEOUT / 1000}s`);
		throw new Error(`web_fetch: could not fetch ${url}: ${errText(e)}`);
	}
	const finalUrl = res.url || url;
	const status = res.status;
	let buf: Buffer;
	let capped: boolean;
	try {
		({ buf, capped } = await readBody(res));
	} catch (e) {
		throw new Error(`web_fetch: error reading ${finalUrl}: ${errText(e)}`);
	}
	let contentType = (res.headers.get("content-type") || "").toLowerCase();
	let mime = contentType.split(";")[0].trim();
	if (!mime || mime === "application/octet-stream") {
		const head = buf.subarray(0, 512).toString("latin1").trimStart();
		if (head.startsWith("%PDF")) mime = "application/pdf";
		else if (/^<(!doctype html|html|head|body)/i.test(head)) mime = "text/html";
		contentType ||= mime;
	}
	// HTML
	if (mime === "text/html" || mime === "application/xhtml+xml") {
		const html = decodeText(buf, contentType);
		let ex: Extracted | undefined;
		try {
			ex = htmlToMarkdown(html, finalUrl);
		} catch (e) {
			if (signal?.aborted) throw new Error("web_fetch cancelled");
			if (e instanceof MissingDepsError) throw e;
		}
		if (render === "auto" && needsBrowser(html, ex, status)) {
			try {
				return await viaBrowser("fast fetch looked JavaScript-rendered or blocked; rendered in browser");
			} catch (e) {
				if (signal?.aborted) throw new Error("web_fetch cancelled");
				if (!ex) throw new Error(`web_fetch: could not extract or render ${finalUrl}: ${errText(e)}`);
				return finish(ex, finalUrl, status, mime, "fast", `browser rendering failed (${errText(e)})`);
			}
		}
		if (!ex) throw new Error(`web_fetch: could not parse HTML from ${finalUrl}`);
		return finish(ex, finalUrl, status, mime, "fast", capped ? `body cut at ${formatSize(MAX_BODY)}` : undefined);
	}

	return bodyResult({ url, finalUrl, status, mime, contentType, buf, capped, via: "fast" }, signal, modelSeesImages);
}


interface Body {
	url: string;
	finalUrl: string;
	status: number;
	mime: string;
	contentType: string;
	buf: Buffer;
	capped: boolean;
	via: "fast" | "browser";
}

/** Non-HTML responses: JSON, text, PDF, images, other files. */
async function bodyResult(b: Body, signal: AbortSignal | undefined, modelSeesImages: boolean): Promise<ToolOut<FetchDetails>> {
	const { url, finalUrl, status, mime, contentType, buf, capped, via } = b;
	const statusExtra = status < 200 || status >= 300 ? [`Status: HTTP ${status} (content shown anyway)`] : [];
	const cappedExtra = capped ? [`Note: body cut at ${formatSize(MAX_BODY)}`] : [];
	const base = { url, finalUrl, status, contentType: mime, via };

	// JSON
	if (mime === "application/json" || mime.endsWith("+json")) {
		let body = decodeText(buf, contentType);
		try {
			body = JSON.stringify(JSON.parse(body), null, 2);
		} catch {
			/* leave as is */
		}
		const full = `${pageHeader("", finalUrl, `${via}, json`, [...statusExtra, ...cappedExtra])}\n\n${body}`;
		const t = await truncatePage(full, finalUrl);
		return {
			content: [{ type: "text", text: t.text }],
			details: { ...base, kind: "json", title: "", truncated: t.truncated, savedPath: t.savedPath },
		};
	}

	// Other text
	if (mime.startsWith("text/") || /\/(xml|javascript|ecmascript|x-yaml|yaml|csv|x-sh)$/.test(mime) || mime.endsWith("+xml")) {
		const full = `${pageHeader("", finalUrl, `${via}, text`, [...statusExtra, ...cappedExtra])}\n\n${decodeText(buf, contentType)}`;
		const t = await truncatePage(full, finalUrl);
		return {
			content: [{ type: "text", text: t.text }],
			details: { ...base, kind: "text", title: "", truncated: t.truncated, savedPath: t.savedPath },
		};
	}

	const saved = await saveFile(fileNameFor(finalUrl, mime), buf);
	const sizeNote = `${formatSize(buf.length)}${capped ? ", cut at the 10MB limit" : ""}`;

	// PDF
	if (mime === "application/pdf") {
		let text: string;
		try {
			text = await runPdftotext(saved, signal);
		} catch (e: any) {
			const why = e?.code === "ENOENT" ? "pdftotext is not installed" : `pdftotext failed: ${errText(e)}`;
			return {
				content: [{ type: "text", text: `PDF saved to ${saved} (${sizeNote}); ${why}.` }],
				details: { ...base, kind: "pdf", title: "", truncated: false, savedPath: saved, note: why },
			};
		}
		text = text.replace(/[ \t]+\n/g, "\n").replace(/\n{4,}/g, "\n\n\n").trim();
		const title = fileNameFor(finalUrl, mime).replace(/^\w{8}-/, "");
		const full = `${pageHeader(title, finalUrl, `${via}, pdf`, [...statusExtra, `PDF saved to: ${saved}`])}\n\n${text || "(no extractable text; the PDF may be scanned images)"}`;
		const t = await truncatePage(full, finalUrl);
		return {
			content: [{ type: "text", text: t.text }],
			details: { ...base, kind: "pdf", title, truncated: t.truncated, savedPath: t.savedPath ?? saved },
		};
	}

	// Images
	if (mime.startsWith("image/")) {
		const inline = modelSeesImages && buf.length < MAX_IMAGE && /^image\/(png|jpeg|gif|webp)$/.test(mime) && !capped;
		const line = `Image ${mime}, ${sizeNote}, from ${finalUrl}; saved to ${saved}`;
		return {
			content: inline
				? [{ type: "text", text: line }, { type: "image", data: buf.toString("base64"), mimeType: mime }]
				: [{ type: "text", text: modelSeesImages ? line : `${line} (this model cannot view images)` }],
			details: { ...base, kind: "image", title: "", truncated: false, savedPath: saved },
		};
	}

	return {
		content: [
			{ type: "text", text: `Binary content (${mime || "unknown type"}, ${sizeNote}) from ${finalUrl} saved to ${saved}` },
		],
		details: { ...base, kind: "binary", title: "", truncated: false, savedPath: saved },
	};
}

// ---------------------------------------------------------------------------
// Interactive browser session
// ---------------------------------------------------------------------------

const ACTIONS = [
	"open",
	"snapshot",
	"click",
	"type",
	"select",
	"press",
	"scroll",
	"back",
	"forward",
	"find",
	"text",
	"screenshot",
	"close",
] as const;
type Action = (typeof ACTIONS)[number];

interface BrowserDetails {
	action: Action;
	url?: string;
	title?: string;
	refs?: number;
	truncated?: boolean;
	savedPath?: string;
	notes?: string[];
}

class BrowserSession {
	context: any;
	page: any;
	notes: string[] = [];
	shots = 0;

	constructor(private mgr: BrowserManager) {}

	private watch(page: any) {
		page.on("dialog", (d: any) => {
			const msg = String(d.message() || "").slice(0, 300);
			const type = d.type();
			this.notes.push(`${/^[aeiou]/.test(type) ? "An" : "A"} ${type} dialog was dismissed: "${msg}"`);
			(d.type() === "beforeunload" ? d.accept() : d.dismiss()).catch(() => {});
		});
		page.on("close", () => {
			if (this.page !== page) return;
			const rest = this.context?.pages().filter((p: any) => !p.isClosed()) ?? [];
			this.page = rest[rest.length - 1];
			if (this.page) this.notes.push(`The tab closed; switched to ${this.page.url()}`);
		});
	}

	async ensure(create: boolean): Promise<any> {
		if (this.page && !this.page.isClosed()) return this.page;
		if (!create) throw new Error("browser: no page open; call open first (action=open, url=...)");
		if (!this.context) {
			const context = await this.mgr.newContext();
			context.on("page", (p: any) => {
				this.watch(p);
				if (this.page && p !== this.page) {
					this.notes.push("A new tab opened and is now the current page.");
				}
				this.page = p;
			});
			context.on("close", () => {
				if (this.context === context) {
					this.context = undefined;
					this.page = undefined;
				}
			});
			this.context = context;
		}
		this.page = this.context.pages().find((p: any) => !p.isClosed()) ?? (await this.context.newPage());
		return this.page;
	}

	takeNotes(): string[] {
		const n = this.notes;
		this.notes = [];
		return n;
	}

	async close(): Promise<void> {
		const c = this.context;
		this.context = undefined;
		this.page = undefined;
		this.notes = [];
		await c?.close().catch(() => {});
	}
}

function locate(page: any, ref: number | undefined, action: string): any {
	if (ref === undefined) throw new Error(`browser: ${action} needs a ref from the latest snapshot`);
	return page.locator(`[data-pibox-ref="${ref}"]`).first();
}

/**
 * Runs an input action, then waits for a navigation it caused to commit.
 * settle() alone returns at once because the old document is still loaded.
 * The short pause also lets a popup tab register (context "page" event).
 */
async function withNavigation(page: any, fn: () => Promise<void>): Promise<void> {
	let nav: Promise<unknown> | undefined;
	const onRequest = (req: any) => {
		if (nav || !req.isNavigationRequest() || req.frame() !== page.mainFrame()) return;
		nav = Promise.race([
			page.waitForEvent("framenavigated", { predicate: (f: any) => f === page.mainFrame(), timeout: 30_000 }),
			// Downloads, 204s and failures never commit: give up shortly after the response.
			req.response().then(() => new Promise((r) => setTimeout(r, 2000))),
		]).catch(() => {});
	};
	page.on("request", onRequest);
	try {
		await fn();
		// Not page.waitForTimeout: the action may have closed the page.
		await new Promise((r) => setTimeout(r, 300));
	} finally {
		page.off("request", onRequest);
	}
	if (nav) await nav;
}

async function mustExist(loc: any, ref: number): Promise<void> {
	if ((await loc.count()) === 0) throw new Error(`browser: ref ${ref} not found on the current page; take a new snapshot`);
}

async function pageView(
	session: BrowserSession,
	action: Action,
	opts: { full?: boolean; find?: string; notes?: string[]; settled?: boolean } = {},
): Promise<ToolOut<BrowserDetails>> {
	let page = session.page;
	if (!opts.settled) await settle(page);
	// A click may have opened a tab; settle that one instead.
	if (session.page !== page) {
		page = session.page;
		await settle(page);
	}
	const maxChars = opts.full ? 20_000 : 8000;
	const snap = await snapshot(page, { full: !!opts.full, maxChars, find: opts.find });
	const title = await page.title().catch(() => "");
	const notes = [...(opts.notes ?? []), ...session.takeNotes()];
	const header = [
		`URL: ${page.url()}`,
		`Title: ${title}`,
		`Viewport: ${snap.viewportHeight}px of ${snap.pageHeight}px page, scrolled to ${snap.scrollY}`,
		...notes.map((n) => `Note: ${n}`),
	];
	let body = snap.text || (opts.find ? `(no interactive elements match "${opts.find}")` : "(page has no visible text)");
	if (snap.truncated) {
		body += opts.find
			? `\n[Truncated at ${maxChars} chars; use a more specific find]`
			: `\n[Snapshot truncated at ${maxChars} chars: scroll down or use find]`;
	} else if (!opts.full && !opts.find && snap.scrollY + 2 * snap.viewportHeight < snap.pageHeight) {
		body += "\n[More below: scroll down, find, or snapshot with full=true]";
	}
	return {
		content: [{ type: "text", text: `${header.join("\n")}\n\n${body}` }],
		details: { action, url: page.url(), title, refs: snap.refs, truncated: snap.truncated, notes },
	};
}

async function browserAction(
	session: BrowserSession,
	p: { action: Action; url?: string; ref?: number; text?: string; key?: string; submit?: boolean; full?: boolean },
	modelSeesImages: boolean,
): Promise<ToolOut<BrowserDetails>> {
	const { action } = p;
	if (action === "close") {
		const had = !!session.context;
		await session.close();
		return { content: [{ type: "text", text: had ? "Browser closed." : "No browser was open." }], details: { action } };
	}
	if (action === "open") {
		if (!p.url) throw new Error("browser: open needs a url");
		const url = normalizeUrl(p.url);
		const page = await session.ensure(true);
		let status = 0;
		try {
			const res = await gotoPage(page, url);
			status = res?.status() ?? 0;
		} catch (e) {
			throw new Error(`browser: could not open ${url}: ${errText(e)}`);
		}
		const notes = status >= 400 ? [`HTTP ${status}`] : [];
		return pageView(session, action, { notes, settled: true });
	}

	const page = await session.ensure(false);
	switch (action) {
		case "snapshot":
			return pageView(session, action, { full: p.full });
		case "find":
			if (!p.text) throw new Error("browser: find needs text (what to look for)");
			return pageView(session, action, { find: p.text });
		case "click": {
			const loc = locate(page, p.ref, "click");
			await mustExist(loc, p.ref!);
			const notes: string[] = [];
			await withNavigation(page, async () => {
				try {
					await loc.click({ timeout: 5000 });
				} catch (e) {
					try {
						await loc.click({ timeout: 5000, force: true });
						notes.push(`normal click failed (${errText(e)}); forced the click`);
					} catch (e2) {
						throw new Error(`browser: could not click ref ${p.ref}: ${errText(e2)}`);
					}
				}
			});
			return pageView(session, action, { notes });
		}
		case "type": {
			if (p.text === undefined) throw new Error("browser: type needs text");
			if (p.ref === undefined) {
				await page.keyboard.type(p.text);
			} else {
				const loc = locate(page, p.ref, "type");
				await mustExist(loc, p.ref);
				try {
					await loc.fill(p.text, { timeout: 5000 });
				} catch {
					try {
						await loc.click({ timeout: 5000 });
						await page.keyboard.type(p.text);
					} catch (e) {
						throw new Error(`browser: could not type into ref ${p.ref}: ${errText(e)}`);
					}
				}
			}
			if (p.submit) await withNavigation(page, () => page.keyboard.press("Enter"));
			return pageView(session, action);
		}
		case "select": {
			if (p.text === undefined) throw new Error("browser: select needs text (option label or value)");
			const loc = locate(page, p.ref, "select");
			await mustExist(loc, p.ref!);
			// Match by label, then value, then partial label; selectOption itself
			// would wait out its timeout on a miss.
			const pick: { index?: number; options?: string[] } = await loc.evaluate((sel: any, want: string) => {
				if (!(sel instanceof HTMLSelectElement)) return {};
				const norm = (s: string) => s.replace(/\s+/g, " ").trim().toLowerCase();
				const opts = Array.from(sel.options);
				const w = norm(want);
				const o =
					opts.find((o) => norm(o.label) === w) ||
					opts.find((o) => o.value === want) ||
					opts.find((o) => norm(o.label).includes(w));
				return o ? { index: o.index } : { options: opts.slice(0, 30).map((o) => o.label.trim()) };
			}, p.text);
			if (pick.index === undefined && !pick.options) {
				throw new Error(`browser: ref ${p.ref} is not a <select>; click it and then click the option instead`);
			}
			if (pick.index === undefined) {
				throw new Error(`browser: no option "${p.text}" in ref ${p.ref}; options: ${JSON.stringify(pick.options)}`);
			}
			await withNavigation(page, () => loc.selectOption({ index: pick.index }, { timeout: 5000 }));
			return pageView(session, action);
		}
		case "press":
			if (!p.key) throw new Error("browser: press needs key (e.g. Enter, Escape, ArrowDown)");
			try {
				await withNavigation(page, () => page.keyboard.press(p.key));
			} catch (e) {
				throw new Error(`browser: could not press ${p.key}: ${errText(e)}`);
			}
			return pageView(session, action);
		case "scroll":
			if (p.ref !== undefined) {
				const loc = locate(page, p.ref, "scroll");
				await mustExist(loc, p.ref);
				await loc.scrollIntoViewIfNeeded({ timeout: 5000 });
			} else {
				const dir = /^\s*up\s*$/i.test(p.text ?? "") ? -1 : 1;
				await page.evaluate((d: number) => window.scrollBy(0, d * 0.85 * window.innerHeight), dir);
				await page.waitForTimeout(300);
			}
			return pageView(session, action);
		case "back":
		case "forward": {
			let res: any;
			const before = page.url();
			try {
				res =
					action === "back"
						? await page.goBack({ waitUntil: "domcontentloaded", timeout: 30_000 })
						: await page.goForward({ waitUntil: "domcontentloaded", timeout: 30_000 });
			} catch (e) {
				throw new Error(`browser: ${action} failed: ${errText(e)}`);
			}
			// null also means a same-document move (#hash), which changes the URL.
			const none = res === null && page.url() === before;
			return pageView(session, action, { notes: none ? [`no page to go ${action} to`] : [] });
		}
		case "text": {
			await settle(page);
			const ex = htmlToMarkdown(await page.content(), page.url());
			const notes = session.takeNotes();
			const full = `${pageHeader(ex.title, page.url(), `browser, ${ex.mode}`, notes.map((n) => `Note: ${n}`))}\n\n${ex.markdown || "(no readable text)"}`;
			const t = await truncatePage(full, page.url());
			return {
				content: [{ type: "text", text: t.text }],
				details: { action, url: page.url(), title: ex.title, truncated: t.truncated, savedPath: t.savedPath, notes },
			};
		}
		case "screenshot": {
			await settle(page);
			const height: number = await page.evaluate(() => document.documentElement.scrollHeight);
			const opts: any = { type: "jpeg", quality: 70, fullPage: !!p.full };
			let note = "";
			if (p.full && height > 8000) {
				const width: number = await page.evaluate(() => document.documentElement.scrollWidth);
				opts.clip = { x: 0, y: 0, width, height: 8000 };
				note = ` (page is ${height}px tall; cut at 8000px)`;
			}
			const buf: Buffer = await page.screenshot(opts);
			await mkdir(path.join(TMP, "shots"), { recursive: true });
			const file = path.join(TMP, "shots", `shot-${++session.shots}.jpg`);
			await writeFile(file, buf);
			const notes = session.takeNotes();
			const line = `Screenshot of ${page.url()} saved to ${file}${note}${notes.map((n) => `\nNote: ${n}`).join("")}`;
			return {
				content: modelSeesImages
					? [{ type: "text", text: line }, { type: "image", data: buf.toString("base64"), mimeType: "image/jpeg" }]
					: [{ type: "text", text: `${line}\n(This model cannot view images; use snapshot or text instead.)` }],
				details: { action, url: page.url(), title: await page.title().catch(() => ""), savedPath: file, notes },
			};
		}
		default:
			throw new Error(`browser: unknown action ${action}`);
	}
}

// ---------------------------------------------------------------------------
// Rendering helpers
// ---------------------------------------------------------------------------

function firstText(result: any): string {
	const c = result?.content?.find((x: any) => x.type === "text");
	return c?.text ?? "";
}

function renderBody(result: any, expanded: boolean, theme: any, summary: string, isError: boolean): Text {
	if (isError) return new Text(theme.fg("error", firstText(result).split("\n").slice(0, expanded ? 20 : 2).join("\n")), 0, 0);
	let s = theme.fg("muted", summary);
	if (expanded) {
		const lines = firstText(result).split("\n");
		s += `\n${theme.fg("dim", lines.slice(0, 60).join("\n"))}`;
		if (lines.length > 60) s += `\n${theme.fg("dim", `… ${lines.length - 60} more lines`)}`;
	}
	return new Text(s, 0, 0);
}

const lineCount = (r: any) => firstText(r).split("\n").length;

// ---------------------------------------------------------------------------
// Extension
// ---------------------------------------------------------------------------

export default function (pi: ExtensionAPI) {
	const mgr = new BrowserManager();
	const session = new BrowserSession(mgr);
	const seesImages = (ctx: any) => !!ctx?.model?.input?.includes?.("image");

	pi.registerTool({
		name: "web_fetch",
		label: "Web Fetch",
		description:
			"Fetch a URL and return readable markdown (HTML), pretty JSON, plain text, or PDF text. " +
			"render: auto (default; uses a headless browser if the page needs JavaScript), fast (no browser), browser. " +
			`Long pages are cut to ~${Math.round(maxBytes() / 1000)}KB; the full text is saved to a file.`,
		promptSnippet: "Fetch a web page as readable markdown (renders JavaScript when needed)",
		promptGuidelines: [
			"Use web_fetch instead of curl/wget via bash to read web pages; it returns readable markdown and renders JavaScript when needed.",
			"When web_fetch says the output was truncated, use the read tool with offset on the saved file to read further.",
		],
		parameters: Type.Object({
			url: Type.String({ description: "http(s) URL" }),
			render: Type.Optional(StringEnum(["auto", "fast", "browser"] as const, { description: "default auto" })),
		}),
		async execute(_id, params, signal, _onUpdate, ctx) {
			return webFetch(mgr, params.url, params.render ?? "auto", signal, seesImages(ctx));
		},
		renderCall(args, theme) {
			let s = theme.fg("toolTitle", theme.bold("web_fetch ")) + theme.fg("accent", args.url ?? "");
			if (args.render && args.render !== "auto") s += theme.fg("dim", ` (${args.render})`);
			return new Text(s, 0, 0);
		},
		renderResult(result, { expanded, isPartial }, theme, context) {
			if (isPartial) return new Text(theme.fg("warning", "Fetching…"), 0, 0);
			const d = result.details as FetchDetails | undefined;
			const summary = d
				? `${d.title || d.finalUrl} · ${d.kind}, ${d.via}${d.status >= 300 ? `, HTTP ${d.status}` : ""} · ${lineCount(result)} lines${d.truncated ? " (truncated)" : ""}`
				: firstText(result).split("\n")[0];
			return renderBody(result, expanded, theme, summary, !!context?.isError);
		},
	});

	pi.registerTool({
		name: "web_search",
		label: "Web Search",
		description: "Search the web. Returns titles, URLs and snippets; read pages with web_fetch.",
		promptSnippet: "Search the web (titles, URLs, snippets)",
		promptGuidelines: [
			"Use web_search to find pages, then web_fetch to read the most relevant results; do not scrape search engines with curl.",
		],
		parameters: Type.Object({
			query: Type.String(),
			count: Type.Optional(Type.Integer({ minimum: 1, maximum: 20, description: "results, default 8" })),
		}),
		async execute(_id, params, signal) {
			const count = Math.min(20, Math.max(1, Math.round(params.count ?? 8)));
			const outcome = await webSearch(mgr, params.query, count, signal);
			return {
				content: [{ type: "text", text: formatResults(params.query, outcome) }],
				details: {
					query: params.query,
					backend: outcome.backend,
					results: outcome.results,
					failures: outcome.failures,
				},
			};
		},
		renderCall(args, theme) {
			return new Text(theme.fg("toolTitle", theme.bold("web_search ")) + theme.fg("accent", `"${args.query ?? ""}"`), 0, 0);
		},
		renderResult(result, { expanded, isPartial }, theme, context) {
			if (isPartial) return new Text(theme.fg("warning", "Searching…"), 0, 0);
			const d = result.details as { backend: string; results: { title: string; url: string }[] } | undefined;
			if (context?.isError || !d) return renderBody(result, expanded, theme, "", true);
			let s = theme.fg("muted", `${d.results.length} results via ${d.backend}`);
			const shown = expanded ? d.results : d.results.slice(0, 3);
			for (const r of shown) s += `\n${theme.fg("text", r.title)} ${theme.fg("dim", r.url)}`;
			if (!expanded && d.results.length > 3) s += `\n${theme.fg("dim", `… ${d.results.length - 3} more`)}`;
			return new Text(s, 0, 0);
		},
	});

	pi.registerTool({
		name: "browser",
		label: "Browser",
		description:
			"Interactive headless browser (one tab, persists across calls). Actions: open(url), snapshot(full?), " +
			"click(ref), type(ref,text,submit?), select(ref,text), press(key), scroll(text 'up'|'down' or ref), back, forward, " +
			"find(text), text (page as markdown), screenshot(full?), close. Results list elements as [ref role \"name\"].",
		promptSnippet: "Interactive headless browser: open, click, type, read pages by ref",
		promptGuidelines: [
			'Use browser only when you must interact (click, fill forms, log-in-free navigation) or see the page; refs in [N role "name"] come from the latest browser result; take a new snapshot if a ref is not found.',
			"The browser keeps no cookies or profile between sessions; never enter the person's credentials into browser.",
		],
		executionMode: "sequential",
		parameters: Type.Object({
			action: StringEnum(ACTIONS),
			url: Type.Optional(Type.String({ description: "open" })),
			ref: Type.Optional(Type.Integer({ description: "element ref from the latest result" })),
			text: Type.Optional(
				Type.String({ description: "type: text to enter; select: option; find: query; scroll: up|down" }),
			),
			key: Type.Optional(Type.String({ description: "press: e.g. Enter, Escape, ArrowDown" })),
			submit: Type.Optional(Type.Boolean({ description: "type: press Enter after" })),
			full: Type.Optional(Type.Boolean({ description: "snapshot/screenshot: whole page" })),
		}),
		async execute(_id, params, _signal, _onUpdate, ctx) {
			try {
				return await browserAction(session, params, seesImages(ctx));
			} catch (e) {
				if (e instanceof MissingDepsError || (e instanceof Error && e.message.startsWith("browser:"))) throw e;
				throw new Error(`browser: ${params.action} failed: ${errText(e)}`);
			}
		},
		renderCall(args, theme) {
			let s = theme.fg("toolTitle", theme.bold("browser ")) + theme.fg("muted", args.action ?? "");
			if (args.ref !== undefined) s += theme.fg("accent", ` #${args.ref}`);
			if (args.url) s += ` ${theme.fg("accent", args.url)}`;
			if (args.text) s += ` ${theme.fg("dim", JSON.stringify(args.text))}`;
			if (args.key) s += ` ${theme.fg("dim", args.key)}`;
			if (args.full) s += theme.fg("dim", " (full)");
			return new Text(s, 0, 0);
		},
		renderResult(result, { expanded, isPartial }, theme, context) {
			if (isPartial) return new Text(theme.fg("warning", "Working…"), 0, 0);
			const d = result.details as BrowserDetails | undefined;
			let summary = firstText(result).split("\n")[0];
			if (d?.url) {
				summary = `${d.title || d.url}`;
				if (d.refs !== undefined) summary += ` · ${d.refs} refs`;
				if (d.savedPath) summary += ` · ${d.savedPath}`;
				if (d.notes?.length) summary += ` · ${d.notes.join("; ")}`;
			}
			return renderBody(result, expanded, theme, summary, !!context?.isError);
		},
	});

	pi.on("session_shutdown", async () => {
		await session.close();
		await mgr.close();
	});
}
