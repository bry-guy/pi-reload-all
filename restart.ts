import fs from "node:fs";
import path from "node:path";
import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
import { getTriggerPaths, readTriggerToken, shouldWatchSession, writeTrigger } from "./index.ts";

export const RESTART_TRIGGER_BASENAME = "restart-all.trigger";
const SUBAGENTS_SERVICE = Symbol.for("@gotgenes/pi-subagents:service");

/** The marker path, when the `pi` shell function that relaunches pi is this process's parent.
 *  The pid check matters because child processes of a pi session inherit both variables. */
export function relaunchFile(env: NodeJS.ProcessEnv = process.env, ppid: number = process.ppid): string | undefined {
	return env.PI_RESTART_FILE && env.PI_RESTART_SHELL_PID === String(ppid) ? env.PI_RESTART_FILE : undefined;
}

const NOT_RELAUNCHABLE =
	"Can't restart: this pi wasn't started by the pi() shell function that reopens it. Run `source ~/.zshrc` in this terminal, then quit and resume once.";

function agentsRunning(): boolean {
	const service = (globalThis as Record<symbol, unknown>)[SUBAGENTS_SERVICE] as { hasRunning?: () => boolean } | undefined;
	return service?.hasRunning?.() ?? false;
}

export default function (pi: ExtensionAPI) {
	const { stateDir } = getTriggerPaths();
	const triggerFile = path.join(stateDir, RESTART_TRIGGER_BASENAME);

	let activeCtx: ExtensionContext | undefined;
	let lastSeenToken: string | undefined;
	let queued = false;
	let restarting = false;

	function stopWatcher(): void {
		fs.unwatchFile(triggerFile, checkTrigger);
	}

	function restart(ctx: ExtensionContext): void {
		restarting = true;
		queued = false;
		stopWatcher();
		if (!ctx.isIdle()) ctx.ui.notify("Restart queued: pi will restart when this turn finishes", "info");
		ctx.shutdown();
	}

	/** Restart for another session's /restart-all, or stay queued until the next time the agent settles. */
	function restartWhenFree(ctx: ExtensionContext): void {
		if (restarting) return;
		const waitingOn =
			!ctx.isIdle() || ctx.hasPendingMessages()
				? "this turn finishes"
				: agentsRunning()
					? "background agents finish"
					: ctx.ui.getEditorText().trim()
						? "you send or clear the text in the prompt and the next turn ends (or run /restart)"
						: undefined;
		if (!waitingOn) return restart(ctx);
		if (!queued) ctx.ui.notify(`Restart-all queued until ${waitingOn}`, "info");
		queued = true;
	}

	function checkTrigger(): void {
		if (!activeCtx || restarting) return;
		const token = readTriggerToken(triggerFile);
		if (!token || token === lastSeenToken) return;
		lastSeenToken = token;
		if (!relaunchFile()) return activeCtx.ui.notify(NOT_RELAUNCHABLE, "warning");
		restartWhenFree(activeCtx);
	}

	/** Restart the session the command ran in. */
	function restartSelf(args: string, ctx: ExtensionContext, command: string): void {
		if (!relaunchFile()) return ctx.ui.notify(NOT_RELAUNCHABLE, "error");
		if (agentsRunning() && args.trim() !== "force") {
			return ctx.ui.notify(`Not restarting this session: background agents are running and would be stopped. Use /${command} force to restart anyway.`, "warning");
		}
		restart(ctx);
	}

	pi.registerCommand("restart", {
		description: "Quit pi and reopen this session in the same terminal (force: even if background agents are running)",
		handler: async (args, ctx) => restartSelf(args, ctx, "restart"),
	});

	pi.registerCommand("restart-all", {
		description: "Restart every Pi session on this machine; busy ones restart when they finish",
		handler: async (args, ctx) => {
			try {
				writeTrigger(stateDir, triggerFile);
			} catch (err) {
				return ctx.ui.notify(`Failed to write restart-all trigger: ${err instanceof Error ? err.message : String(err)}`, "error");
			}
			lastSeenToken = readTriggerToken(triggerFile);
			restartSelf(args, ctx, "restart");
		},
	});

	pi.on("session_start", (_event, ctx) => {
		if (!shouldWatchSession(ctx)) return;
		activeCtx = ctx;
		lastSeenToken = readTriggerToken(triggerFile);
		stopWatcher();
		// Polled: fs.watch on macOS drops events while another watcher in the process opens or closes.
		fs.watchFile(triggerFile, { interval: 1000, persistent: false }, checkTrigger);
	});

	pi.on("agent_settled", (_event, ctx) => {
		if (queued) restartWhenFree(ctx);
	});

	pi.on("session_shutdown", (event, ctx) => {
		activeCtx = undefined;
		stopWatcher();
		const marker = relaunchFile();
		if (!restarting || event.reason !== "quit" || !marker) return;
		// pi creates the session file on the first reply, so a new session has a path but no file: reopen pi empty.
		const file = ctx.sessionManager.getSessionFile();
		fs.writeFileSync(marker, file && fs.existsSync(file) ? file : "", "utf8");
	});
}
