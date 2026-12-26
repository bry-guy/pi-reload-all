import fs from "node:fs";
import path from "node:path";
import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
import { getTriggerPaths, readTriggerToken, shouldWatchSession, writeTrigger } from "./index.ts";

export const RESTART_TRIGGER_BASENAME = "restart-all.trigger";
const SUBAGENTS_SERVICE = Symbol.for("@gotgenes/pi-subagents:service");

/** The marker path, when the `pi` shell function that relaunches pi is this process's parent.
 *  The pid check matters because child processes of a pi session inherit both variables. */
export function relaunchFile(env: NodeJS.ProcessEnv = process.env, ppid: number = process.ppid): string | undefined {
	return env.PI_RESTART_ARGS_FILE && env.PI_RESTART_SHELL_PID === String(ppid) ? env.PI_RESTART_ARGS_FILE : undefined;
}

const VALUE_FLAGS = new Set([
	"--mode", "--provider", "--model", "--api-key", "--system-prompt", "--append-system-prompt", "--name", "-n",
	"--session", "--session-id", "--fork", "--session-dir", "--models", "--tools", "-t", "--exclude-tools", "-xt",
	"--thinking", "--export", "--extension", "-e", "--skill", "--prompt-template", "--theme", "--use-theme", "--tui-mode",
]);
const BOOLEAN_FLAGS = new Set([
	"--continue", "--resume", "--no-session", "--no-tools", "--no-builtin-tools", "--no-extensions", "--no-mcp", "--no-skills",
	"--no-prompt-templates", "--no-themes", "--no-context-files", "--verbose", "--approve", "--no-approve", "--offline",
]);
const PICKS_SESSION = new Set(["--continue", "-c", "--resume", "-r", "--session", "--session-id", "--fork"]);
/** The saved session holds the current value of these, which may have changed since startup. */
const SAVED_IN_SESSION = new Set(["--provider", "--model", "--thinking", "--name", "-n"]);

/** Startup arguments for reopening `sessionFile` (or an empty session). Prompts are dropped so they aren't sent again.
 *  Splits flags from prompts the way pi's parseArgs does, including flags that extensions register. */
export function relaunchArgs(argv: string[], sessionFile?: string): string[] {
	const kept: string[] = [];
	for (let i = 0; i < argv.length; i++) {
		const arg = argv[i];
		if (arg === "--") break;
		if (!arg.startsWith("-")) continue;
		const next = argv[i + 1];
		const plainNext = next !== undefined && !next.startsWith("-") && !next.startsWith("@");
		const isExtensionFlag = arg.startsWith("--") && !arg.includes("=") && !BOOLEAN_FLAGS.has(arg);
		const takesValue = next !== undefined && (VALUE_FLAGS.has(arg) || (isExtensionFlag && plainNext));
		if (takesValue) i++;
		if (PICKS_SESSION.has(arg) || (sessionFile && SAVED_IN_SESSION.has(arg))) continue;
		kept.push(arg, ...(takesValue ? [next] : []));
	}
	return sessionFile ? [...kept, "--session", sessionFile] : kept;
}

const NOT_RELAUNCHABLE =
	"Can't restart: this pi wasn't started by the pi() shell function that reopens it. Run `source ~/.zshrc` in this terminal, then quit and resume once.";

const UNSAVED = "Not restarting this session: it was started with --no-session, so its conversation would be lost.";

/** True for a --no-session conversation, which has nothing on disk to reopen. */
function wouldLoseConversation(ctx: ExtensionContext): boolean {
	return !ctx.sessionManager.getSessionFile() && ctx.sessionManager.getEntries().some((entry) => entry.type === "message");
}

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
		if (wouldLoseConversation(activeCtx)) return activeCtx.ui.notify(UNSAVED, "warning");
		restartWhenFree(activeCtx);
	}

	/** Restart the session the command ran in. */
	function restartSelf(args: string, ctx: ExtensionContext, command: string): void {
		if (!relaunchFile()) return ctx.ui.notify(NOT_RELAUNCHABLE, "error");
		if (wouldLoseConversation(ctx)) return ctx.ui.notify(UNSAVED, "error");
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
		const args = relaunchArgs(process.argv.slice(2), file && fs.existsSync(file) ? file : undefined);
		// Private because the arguments can include --api-key.
		fs.writeFileSync(marker, args.map((arg) => `${arg}\0`).join(""), { mode: 0o600 });
	});
}
