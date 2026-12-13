/**
 * HTML -> readable markdown: Readability picks the main content (falling back
 * to the whole body), Turndown converts it. Runs in Node on jsdom; scripts in
 * the page are never executed here (the browser does that, when used).
 */

import { deps } from "./deps.ts";

export interface Extracted {
	title: string;
	markdown: string;
	/** Characters of plain text in the extracted content. */
	textLength: number;
	/** "article" when Readability found main content, else "page". */
	mode: "article" | "page";
	/** Set when the HTML was cut before extraction. */
	note?: string;
}

/** HTML above this size (chars) is slimmed, then cut: jsdom on huge pages blocks the TUI for long. */
const MAX_HTML = 2.5 * 1024 * 1024;

/** Drops script/style/svg bodies and comments from oversized HTML, then cuts it at MAX_HTML. */
function slimHtml(html: string): { html: string; note?: string } {
	if (html.length <= MAX_HTML) return { html };
	const slim = html
		.replace(/<!--[\s\S]*?-->/g, "")
		.replace(/<(script|style|svg)\b[^>]*>[\s\S]*?<\/\1\s*>/gi, "");
	if (slim.length <= MAX_HTML) return { html: slim };
	let cut = slim.lastIndexOf("<", MAX_HTML);
	if (cut < MAX_HTML - 10_000) cut = MAX_HTML;
	const mb = (n: number) => `${(n / 1024 / 1024).toFixed(1)}MB`;
	return {
		html: slim.slice(0, cut),
		note: `page HTML is ${mb(html.length)}; only the first ${mb(MAX_HTML)} (scripts and styles removed) was converted`,
	};
}

const DROP = ["script", "style", "noscript", "template", "svg", "canvas", "iframe", "object", "embed", "link", "meta"];

let turndown: any;
function getTurndown(): any {
	if (turndown) return turndown;
	const { TurndownService, gfm } = deps();
	const td = new TurndownService({
		headingStyle: "atx",
		codeBlockStyle: "fenced",
		bulletListMarker: "-",
		emDelimiter: "*",
	});
	td.use(gfm);
	td.remove(DROP);
	// Images: alt text only (URLs of images are rarely useful and cost tokens).
	td.addRule("pibox-img", {
		filter: "img",
		replacement: (_c: string, node: any) => {
			const alt = (node.getAttribute("alt") || "").trim().replace(/\s+/g, " ");
			return alt ? `[image: ${alt}]` : "";
		},
	});
	// Links: drop javascript:/empty ones, keep text; keep absolute hrefs.
	td.addRule("pibox-link", {
		filter: (node: any) => node.nodeName === "A" && node.getAttribute("href"),
		replacement: (content: string, node: any) => {
			const text = content.replace(/\s+/g, " ").trim();
			const href = node.getAttribute("href") || "";
			if (!text) return "";
			// A link around just an image: keep the alt text, drop the link.
			if (/^\[image: [^\]]*\]$/.test(text)) return text;
			if (/^(javascript|data|mailto):/i.test(href) || href.startsWith("#")) return text;
			// Turndown already escaped brackets in the text; escape only bare ones.
			return `[${text.replace(/(?<!\\)[[\]]/g, "\\$&")}](${href.replace(/[()\s]/g, encodeURIComponent)})`;
		},
	});
	// The gfm plugin keeps tables without a header row as raw HTML. Those are
	// mostly layout tables (e.g. Hacker News): render each row as a plain line.
	const layoutTable = (n: any) => n?.nodeName === "TABLE" && !hasHeaderRow(n);
	const tableOf = (n: any) => {
		while (n && n.nodeName !== "TABLE") n = n.parentNode;
		return n;
	};
	td.addRule("pibox-layout-table", {
		filter: (n: any) => layoutTable(n),
		replacement: (content: string) => `\n\n${content}\n\n`,
	});
	td.addRule("pibox-layout-row", {
		filter: (n: any) => n.nodeName === "TR" && layoutTable(tableOf(n)),
		replacement: (content: string) => {
			const line = content.replace(/[ \t]+/g, " ").trim();
			return line ? `\n${line}\n` : "";
		},
	});
	td.addRule("pibox-layout-cell", {
		filter: (n: any) => (n.nodeName === "TD" || n.nodeName === "TH") && layoutTable(tableOf(n)),
		replacement: (content: string) => ` ${content.trim()} `,
	});
	turndown = td;
	return td;
}

/** Same test as turndown-plugin-gfm: a header row is in <thead> or is all <th> and first. */
function hasHeaderRow(table: any): boolean {
	const tr = table.rows?.[0];
	if (!tr) return false;
	const parent = tr.parentNode;
	if (parent.nodeName === "THEAD") return true;
	const first =
		parent.firstChild === tr &&
		(parent.nodeName === "TABLE" || (parent.nodeName === "TBODY" && !parent.previousSibling));
	return first && Array.from(tr.childNodes as ArrayLike<any>).every((c: any) => c.nodeName === "TH");
}

export function htmlToMarkdown(rawHtml: string, url: string): Extracted {
	const { JSDOM, VirtualConsole, Readability } = deps();
	const { html, note } = slimHtml(rawHtml);
	// A silent virtual console: jsdom otherwise prints CSS parse errors to stderr (the TUI).
	const dom = new JSDOM(html, { url, virtualConsole: new VirtualConsole() });
	try {
		const doc = dom.window.document;
		// Absolute URLs everywhere, before Readability clones the document.
		// In-page anchors (footnotes, TOC) lose their href: the text is enough.
		const here = url.split("#")[0];
		for (const a of doc.querySelectorAll("a[href]")) {
			try {
				const abs = new URL(a.getAttribute("href"), doc.baseURI).href;
				if (abs.startsWith(`${here}#`)) a.removeAttribute("href");
				else a.setAttribute("href", abs);
			} catch {
				/* leave as is */
			}
		}
		const title = (doc.title || "").trim();

		let contentHtml: string | undefined;
		let mode: Extracted["mode"] = "page";
		try {
			const article = new Readability(doc.cloneNode(true), { charThreshold: 300, keepClasses: false }).parse();
			if (article?.content && (article.textContent || "").trim().length >= 300) {
				contentHtml = article.content;
				mode = "article";
			}
		} catch {
			/* fall back to the body */
		}
		if (!contentHtml) {
			for (const el of doc.querySelectorAll(DROP.join(","))) el.remove();
			contentHtml = doc.body?.innerHTML ?? "";
		}

		let markdown = getTurndown().turndown(contentHtml) as string;
		markdown = markdown
			.replace(/[ \t]+\n/g, "\n")
			.replace(/\n{3,}/g, "\n\n")
			.trim();
		const textLength = markdown.replace(/\[([^\]]*)\]\([^)]*\)/g, "$1").replace(/\s+/g, " ").length;
		return { title, markdown, textLength, mode, note };
	} finally {
		dom.window.close();
	}
}

/**
 * Heuristic: did a plain HTTP fetch get a page that only renders with
 * JavaScript, or a bot challenge a real browser may pass?
 */
export function needsBrowser(html: string, extracted: Extracted | undefined, status: number): boolean {
	if ([403, 429, 503].includes(status) && /cf-chl|challenge|captcha|just a moment/i.test(html)) return true;
	if (!extracted) return true;
	if (extracted.textLength >= 600) return false;
	// Little text from a big document: typical of client-rendered apps.
	if (html.length > 5000) return true;
	return /enable javascript|requires javascript|<noscript/i.test(html);
}
