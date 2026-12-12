/**
 * pibox-title: keep the terminal tab/window title useful when you have several
 * pibox sessions open.
 *
 * - Names an unnamed session from your first prompt (no model call). /name or
 *   --name always wins; this only fills in when no name is set.
 * - Title format:  <marker> <topic> · <project>
 *   The topic comes first because tab bars truncate from the right.
 *     ⠋ working   ● finished/idle after a run   (nothing) fresh session
 *
 * Pi sets a plain "π - <name> - <project>" title by itself; this adds the
 * state marker. Delete this file to go back to that.
 */
import path from "node:path";
import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";

const FRAMES = ["⠋", "⠙", "⠹", "⠸", "⠼", "⠴", "⠦", "⠧", "⠇", "⠏"];
const MAX_TOPIC = 28;

function topicFrom(text: string): string {
	const one = text.replace(/\s+/g, " ").trim();
	if (!one || one.startsWith("/")) return "";
	return one.length > MAX_TOPIC ? `${one.slice(0, MAX_TOPIC - 1).trimEnd()}…` : one;
}

export default function (pi: ExtensionAPI) {
	let timer: ReturnType<typeof setInterval> | null = null;
	let frame = 0;
	let marker = "";

	const render = (ctx: ExtensionContext) => {
		const project = path.basename(ctx.cwd);
		const topic = pi.getSessionName();
		const label = topic ? `${topic} · ${project}` : project;
		ctx.ui.setTitle(marker ? `${marker} ${label}` : `π ${label}`);
	};

	const stop = (ctx: ExtensionContext, next: string) => {
		if (timer) clearInterval(timer);
		timer = null;
		marker = next;
		render(ctx);
	};

	pi.on("session_start", async (_e, ctx) => render(ctx));
	pi.on("session_info_changed", async (_e, ctx) => render(ctx));

	pi.on("input", async (event) => {
		if (event.source === "interactive" && !pi.getSessionName()) {
			const topic = topicFrom(event.text);
			if (topic) pi.setSessionName(topic);
		}
		return { action: "continue" };
	});

	pi.on("agent_start", async (_e, ctx) => {
		stop(ctx, FRAMES[0]);
		timer = setInterval(() => {
			marker = FRAMES[++frame % FRAMES.length];
			try {
				render(ctx);
			} catch {
				// ctx went stale (session replaced); stop animating
				if (timer) clearInterval(timer);
				timer = null;
			}
		}, 200);
	});
	pi.on("agent_settled", async (_e, ctx) => stop(ctx, "●"));
	pi.on("session_shutdown", async (_e, ctx) => stop(ctx, ""));
}
