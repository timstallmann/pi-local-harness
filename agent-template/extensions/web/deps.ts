/**
 * Loads the web tools' npm dependencies from the pibox image.
 *
 * The extension source lives in the agent dir (synced by `pibox update`), but
 * its dependencies and Chromium are baked into the image at /opt/pibox-web
 * (see image/web/ and image/Dockerfile), so nothing is installed into the
 * agent dir on the Mac. PIBOX_WEB_DIR overrides the location (tests).
 */

import { existsSync } from "node:fs";
import { createRequire } from "node:module";
import path from "node:path";

export const WEB_DIR = process.env.PIBOX_WEB_DIR || "/opt/pibox-web";

export interface WebDeps {
	// Typed loosely on purpose: the types live in the image, not next to this file.
	playwright: { chromium: any };
	Readability: any;
	JSDOM: any;
	VirtualConsole: any;
	TurndownService: any;
	gfm: any;
}

let cached: WebDeps | undefined;

export class MissingDepsError extends Error {}

/** Cheap check (no requires) used at extension load. */
export const depsInstalled = () => existsSync(path.join(WEB_DIR, "package.json"));

export function deps(): WebDeps {
	if (cached) return cached;
	const pkg = path.join(WEB_DIR, "package.json");
	if (!depsInstalled()) {
		throw new MissingDepsError(
			`web tools: dependencies not found in ${WEB_DIR}. The pibox image is older than this extension; ` +
				"ask the person to run 'pibox build' on their Mac. Until then, use curl via bash.",
		);
	}
	if (!process.env.PLAYWRIGHT_BROWSERS_PATH) process.env.PLAYWRIGHT_BROWSERS_PATH = path.join(WEB_DIR, "browsers");
	const req = createRequire(pkg);
	const jsdom = req("jsdom");
	cached = {
		playwright: req("playwright-core"),
		Readability: req("@mozilla/readability").Readability,
		JSDOM: jsdom.JSDOM,
		VirtualConsole: jsdom.VirtualConsole,
		TurndownService: req("turndown"),
		gfm: req("turndown-plugin-gfm").gfm,
	};
	return cached;
}
