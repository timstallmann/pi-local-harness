// Offline smoke test of agent-template/extensions/web: loads the extension the
// way pi does (jiti + pi's aliases) with a fake ExtensionAPI and runs the tools
// against a local HTTP server. Needs the pibox image's runtime (/opt/pibox-web,
// Chromium) and pi installed; run inside the image or the pibox VM:
//   node test/web-smoke.mjs
// Env: PI_ROOT (pi package dir; default: $(npm root -g)/@earendil-works/pi-coding-agent)
import { execFileSync } from "node:child_process";
import { existsSync, readFileSync } from "node:fs";
import http from "node:http";
import { createRequire } from "node:module";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

const HERE = path.dirname(fileURLToPath(import.meta.url));
const EXT = path.join(HERE, "../agent-template/extensions/web/index.ts");
const PI =
	process.env.PI_ROOT ||
	path.join(execFileSync("npm", ["root", "-g"], { encoding: "utf8" }).trim(), "@earendil-works/pi-coding-agent");
const NM = path.join(PI, "node_modules");
const { createJiti } = await import(pathToFileURL(path.join(NM, "jiti/lib/jiti.mjs")).href);
const alias = {
	"@earendil-works/pi-coding-agent": path.join(PI, "dist/index.js"),
	"@earendil-works/pi-ai": path.join(PI, "dist/core/extensions/pi-ai-extension-view.js"),
	"@earendil-works/pi-tui": path.join(NM, "@earendil-works/pi-tui/dist/index.js"),
	typebox: createRequire(path.join(PI, "package.json")).resolve("typebox"),
};

let failed = 0;
const check = (name, ok, info = "") => {
	console.log(`${ok ? "PASS" : "FAIL"}: ${name}${ok || !info ? "" : `\n  got: ${String(info).slice(0, 600)}`}`);
	if (!ok) failed++;
};

// Loads a fresh copy of the extension (module cache off, so env changes apply).
async function load() {
	const jiti = createJiti(import.meta.url, { moduleCache: false, alias });
	const mod = await jiti.import(EXT);
	const tools = {};
	const handlers = {};
	const pi = new Proxy(
		{ registerTool: (t) => (tools[t.name] = t), on: (ev, fn) => (handlers[ev] ??= []).push(fn) },
		{ get: (o, k) => (k in o ? o[k] : () => {}) },
	);
	mod.default(pi);
	const ctx = { cwd: "/tmp", hasUI: false, model: { input: ["text"] }, ui: new Proxy({}, { get: () => () => {} }) };
	// raw: the tool's content array (a vision model's ctx), else its text joined.
	const call = async (name, params, raw = false) => {
		try {
			const c = raw ? { ...ctx, model: { input: ["text", "image"] } } : ctx;
			const r = await tools[name].execute("id", params, undefined, () => {}, c);
			return raw ? r.content : r.content.map((c) => (c.type === "text" ? c.text : `[${c.type}]`)).join("\n");
		} catch (e) {
			return raw ? [{ type: "text", text: `ERROR: ${e.message}` }] : `ERROR: ${e.message}`;
		}
	};
	const shutdown = async () => {
		for (const fn of handlers.session_shutdown ?? []) await fn({}, ctx);
	};
	return { mod, tools, handlers, call, shutdown };
}

// --- local site -------------------------------------------------------------
const PAGES = {
	"/article": `<!doctype html><html><head><title>Smoke Article</title></head><body><main><article>
<h1>Smoke Heading</h1><p>${"The quick brown fox jumps over the lazy dog. ".repeat(20)}</p>
<h2>Second part</h2><p>See <a href="/form">the form page</a> for more. ${"Lorem ipsum dolor sit amet. ".repeat(20)}</p>
</article></main></body></html>`,
	"/spa": `<!doctype html><html><head><title>Spa</title></head><body><div id="app"></div><script>
document.getElementById('app').innerHTML = '<article><h1>Rendered By Script</h1><p>' +
  'Client side content is here. '.repeat(30) + '</p></article>';
</script></body></html>`,
	"/form": `<!doctype html><html><head><title>Form</title></head><body><h1>Form</h1>
<form action="/result" method="get"><label>Your name <input name="name"></label>
<button type="submit">Send</button></form></body></html>`,
	"/long": `<!doctype html><html><head><title>Long</title></head><body style="margin:0">
<div style="height:6000px;background:linear-gradient(#fff,#36c)"><h1 style="margin:0">Long page</h1></div></body></html>`,
};
// 3x2 PNG.
const PNG = Buffer.from(
	"iVBORw0KGgoAAAANSUhEUgAAAAMAAAACCAIAAAASFvFNAAAAEklEQVR4nGP4z8DAwMDAwMDAAAAMAAH7jVVhAAAAAElFTkSuQmCC",
	"base64",
);
const server = http.createServer((req, res) => {
	const u = new URL(req.url, "http://x");
	if (u.pathname === "/pic.png") {
		res.writeHead(200, { "content-type": "image/png" });
		return res.end(PNG);
	}
	let body = PAGES[u.pathname];
	if (u.pathname === "/result") {
		const name = (u.searchParams.get("name") || "").replace(/[<>&]/g, "");
		body = `<!doctype html><html><head><title>Result</title></head><body><h1>Hello ${name}</h1></body></html>`;
	}
	res.writeHead(body ? 200 : 404, { "content-type": "text/html; charset=utf-8" });
	res.end(body || "not found");
});
await new Promise((r) => server.listen(0, "127.0.0.1", r));
const BASE = `http://127.0.0.1:${server.address().port}`;

// --- checks -----------------------------------------------------------------
const h = await load();
check("tools registered", ["web_fetch", "web_search", "browser"].every((t) => h.tools[t]), Object.keys(h.tools));

const nu = h.mod.normalizeUrl;
for (const [input, want] of [
	["localhost:8080/x", "http://localhost:8080/x"],
	["127.0.0.1:3000", "http://127.0.0.1:3000"],
	["host.microsandbox.internal:1234/v1", "http://host.microsandbox.internal:1234/v1"],
	["example.com:8443/a", "https://example.com:8443/a"],
	["example.com", "https://example.com"],
	["http://example.com", "http://example.com"],
]) {
	check(`normalizeUrl(${input})`, nu(input) === want, nu(input));
}

let out = await h.call("web_fetch", { url: `${BASE}/article`, render: "fast" });
check(
	"web_fetch fast: html -> markdown (heading, link)",
	/^#+ Smoke Heading/m.test(out) && out.includes(`[the form page](${BASE}/form)`) && out.includes("Via: fast"),
	out,
);

out = await h.call("web_fetch", { url: `${BASE}/spa`, render: "browser" });
check("web_fetch render=browser runs page scripts", /Rendered By Script/.test(out) && /Via: browser/.test(out), out);

out = await h.call("web_fetch", { url: `127.0.0.1:${server.address().port}/article`, render: "fast" });
check("web_fetch host:port without scheme", out.includes("Smoke Heading"), out);

out = await h.call("browser", { action: "open", url: `${BASE}/form` });
const refOf = (re) => Number([...out.matchAll(/\[(\d+) ([^\]]*)\]/g)].find((m) => re.test(m[2]))?.[1] ?? -1);
const box = refOf(/textbox/);
check("browser open: snapshot lists textbox and button", box > 0 && refOf(/button "Send"/) > 0, out);
out = await h.call("browser", { action: "type", ref: box, text: "Ada" });
check("browser type", !out.startsWith("ERROR"), out);
out = await h.call("browser", { action: "snapshot" });
out = await h.call("browser", { action: "click", ref: refOf(/button "Send"/) });
check("browser click submits the form", /Hello Ada/.test(out) && out.includes("/result?name=Ada"), out);
out = await h.call("browser", { action: "click", ref: box });
check("browser stale ref is rejected", /not found/.test(out), out);

// Images from web_fetch are saved, never inline (even for a vision model).
const textOf = (c) => c.map((p) => p.text ?? `[${p.type}]`).join("\n");
for (const render of ["fast", "browser"]) {
	const c = await h.call("web_fetch", { url: `${BASE}/pic.png`, render }, true);
	const file = /saved to (\S+?);/.exec(textOf(c))?.[1];
	check(
		`web_fetch ${render}: PNG saved to a file, not inline`,
		c.every((p) => p.type === "text") && /^Image image\/png, .*3x2, saved to \/tmp\/pibox-web\/.*\.png; use read/.test(textOf(c)) &&
			!!file && existsSync(file),
		textOf(c),
	);
}

// Full-page screenshot: whole page on disk, only the top 2000px inline.
const { imageSize } = await createJiti(import.meta.url, { alias }).import(path.join(path.dirname(EXT), "image.ts"));
await h.call("browser", { action: "open", url: `${BASE}/long` });
let c = await h.call("browser", { action: "screenshot", full: true }, true);
let img = c.find((p) => p.type === "image");
let dims = img && imageSize(Buffer.from(img.data, "base64"));
const fullFile = /saved to (\S+?\.jpg)/.exec(textOf(c))?.[1];
const fullDims = fullFile && existsSync(fullFile) && imageSize(readFileSync(fullFile));
check(
	"browser screenshot full: inline top 1280x2000, full page on disk",
	dims?.width === 1280 && dims?.height === 2000 && fullDims?.height === 6000 &&
		/Full page 1280x6000 saved to .*-full\.jpg.*Inline: top 2000px/s.test(textOf(c)),
	`${textOf(c)} inline=${JSON.stringify(dims)} file=${JSON.stringify(fullDims)}`,
);
c = await h.call("browser", { action: "screenshot" }, true);
img = c.find((p) => p.type === "image");
dims = img && imageSize(Buffer.from(img.data, "base64"));
check("browser screenshot: viewport 1280x900 inline", dims?.width === 1280 && dims?.height === 900, textOf(c));
await h.call("browser", { action: "close" });
await h.shutdown();

const saved = process.env.PIBOX_WEB_DIR;
process.env.PIBOX_WEB_DIR = "/nonexistent-pibox-web";
const m = await load();
if (saved === undefined) delete process.env.PIBOX_WEB_DIR;
else process.env.PIBOX_WEB_DIR = saved;
check("missing deps: no tools registered", Object.keys(m.tools).length === 0, Object.keys(m.tools));
const notes = [];
for (const fn of m.handlers.session_start ?? []) await fn({}, { hasUI: true, ui: { notify: (t) => notes.push(t) } });
check("missing deps: one UI warning on session_start", notes.length === 1 && /pibox build/.test(notes[0]), notes);

server.close();
console.log(failed ? `${failed} web smoke check(s) failed` : "all web smoke checks passed");
process.exitCode = failed ? 1 : 0;
// Chromium or sockets left behind would keep node alive: fail instead of hanging.
setTimeout(() => {
	console.log("FAIL: process did not exit after shutdown");
	process.exit(1);
}, 10_000).unref();
