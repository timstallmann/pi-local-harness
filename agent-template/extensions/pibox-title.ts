/**
 * pibox-title: keep the terminal tab/window title useful when you have several
 * pibox sessions open.
 *
 * - Names an unnamed session after your first prompt: instantly with the
 *   prompt's first words, then replaced by a 2-5 word topic from a small
 *   model call. /name or --name always wins; if you rename the session
 *   meanwhile, the topic is dropped.
 *   The call uses Claude Haiku when the session model is from Anthropic,
 *   otherwise the session's own model, so a local-model session never sends
 *   its prompt to a hosted provider. Override with PIBOX_TITLE_MODEL=
 *   provider/id (add the name to PIBOX_ENV to pass it into the VM), or
 *   PIBOX_TITLE_MODEL=off to skip the call.
 * - Title format:  <marker> <topic> · <project>
 *   The topic comes first because tab bars truncate from the right.
 *     ⠋ working   ● finished/idle after a run   (nothing) fresh session
 *
 * Pi sets a plain "π - <name> - <project>" title by itself; this adds the
 * state marker. Delete this file to go back to that.
 */
import path from "node:path";
import { uuidv7 } from "@earendil-works/pi-ai";
import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";

const FRAMES = ["⠋", "⠙", "⠹", "⠸", "⠼", "⠴", "⠦", "⠧", "⠇", "⠏"];
const MAX_TOPIC = 28;

function topicFrom(text: string): string {
	const one = text.replace(/\s+/g, " ").trim();
	if (!one || one.startsWith("/")) return "";
	return one.length > MAX_TOPIC ? `${one.slice(0, MAX_TOPIC - 1).trimEnd()}…` : one;
}

async function llmTopic(ctx: ExtensionContext, prompt: string): Promise<string> {
	const pref = process.env.PIBOX_TITLE_MODEL;
	if (pref === "off") return "";
	let model = ctx.model;
	if (pref?.includes("/")) {
		const [prov, ...id] = pref.split("/");
		model = ctx.modelRegistry.find(prov, id.join("/")) ?? model;
	} else if (model?.provider === "anthropic") {
		model = ctx.modelRegistry.find("anthropic", "claude-haiku-5-5") ?? model;
	}
	if (!model || !ctx.modelRegistry.hasConfiguredAuth(model)) return "";
	const ask = [
		"Give a 2-5 word topic for a coding/research session that starts with the request below.",
		"Reply with only the topic: no quotes, no trailing punctuation.",
		"",
		prompt.slice(0, 1500),
	].join("\n");
	const res = await Promise.race([
		ctx.modelRegistry.complete(
			model,
			{ messages: [{ role: "user" as const, content: [{ type: "text" as const, text: ask }], timestamp: Date.now() }] },
			{ cacheRetention: "none", sessionId: uuidv7() },
		),
		new Promise<never>((_, rej) => setTimeout(() => rej(new Error("timeout")), 20000)),
	]);
	const text = res.content
		.filter((c): c is { type: "text"; text: string } => c.type === "text")
		.map((c) => c.text)
		.join(" ");
	return topicFrom(text.split("\n")[0].replace(/^["'`]+|["'`.]+$/g, ""));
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

	pi.on("input", async (event, ctx) => {
		if (event.source === "interactive" && !pi.getSessionName()) {
			const quick = topicFrom(event.text);
			if (quick) {
				pi.setSessionName(quick);
				// Upgrade to an LLM-written topic in the background; failures keep `quick`.
				llmTopic(ctx, event.text)
					.then((topic) => {
						if (topic && pi.getSessionName() === quick) pi.setSessionName(topic);
					})
					.catch(() => {});
			}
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
