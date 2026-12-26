import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, test } from "node:test";
import { getTriggerPaths, writeTrigger } from "./index.ts";
import restart, { relaunchFile, RESTART_TRIGGER_BASENAME } from "./restart.ts";

const SERVICE = Symbol.for("@gotgenes/pi-subagents:service");
let dir: string;
let marker: string;
let savedEnv: NodeJS.ProcessEnv;
let sessions: Array<ReturnType<typeof session>>;

beforeEach(() => {
	dir = fs.mkdtempSync(path.join(os.tmpdir(), "pi-restart-test-"));
	marker = path.join(dir, "marker");
	savedEnv = { ...process.env };
	process.env.XDG_STATE_HOME = dir;
	process.env.PI_RESTART_FILE = marker;
	process.env.PI_RESTART_SHELL_PID = String(process.ppid);
	sessions = [];
});

afterEach(() => {
	for (const s of sessions) s.emit("session_shutdown", { reason: "reload" });
	Reflect.deleteProperty(globalThis, SERVICE);
	process.env = savedEnv;
	fs.rmSync(dir, { recursive: true, force: true });
});

function session(file: string | undefined = undefined) {
	const commands = new Map<string, (args: string, ctx: any) => Promise<void>>();
	const handlers = new Map<string, (event: any, ctx: any) => void>();
	const state = { idle: true, draft: "", shutdowns: 0, notices: [] as string[] };
	const ctx = {
		hasUI: true,
		isIdle: () => state.idle,
		hasPendingMessages: () => false,
		ui: { notify: (m: string) => state.notices.push(m), getEditorText: () => state.draft },
		sessionManager: { getSessionFile: () => file },
		shutdown: () => { state.shutdowns += 1; },
	};
	restart({
		registerCommand: (name: string, def: any) => commands.set(name, def.handler),
		on: (name: string, fn: any) => handlers.set(name, fn),
	} as any);
	const s = {
		state,
		emit: (name: string, event: any = {}) => handlers.get(name)?.(event, ctx),
		run: (name: string, args = "") => commands.get(name)!(args, ctx),
	};
	sessions.push(s);
	s.emit("session_start");
	return s;
}

const trigger = () => {
	const { stateDir } = getTriggerPaths();
	writeTrigger(stateDir, path.join(stateDir, RESTART_TRIGGER_BASENAME));
};

async function until(check: () => boolean) {
	for (let i = 0; i < 200 && !check(); i++) await new Promise((r) => setTimeout(r, 20));
	assert.ok(check(), "timed out");
}

test("relaunchFile needs the shell function to be the direct parent", () => {
	const env = { PI_RESTART_FILE: "/m", PI_RESTART_SHELL_PID: "7" };
	assert.equal(relaunchFile(env, 7), "/m");
	assert.equal(relaunchFile(env, 8), undefined);
	assert.equal(relaunchFile({}, 7), undefined);
});

test("/restart leaves the session file for the shell only when pi quits", async () => {
	const file = path.join(dir, "s.jsonl");
	fs.writeFileSync(file, "{}");
	const s = session(file);
	await s.run("restart");
	assert.equal(s.state.shutdowns, 1);
	s.emit("session_shutdown", { reason: "new" });
	assert.equal(fs.existsSync(marker), false);
	s.emit("session_shutdown", { reason: "quit" });
	assert.equal(fs.readFileSync(marker, "utf8"), file);
});

test("a session with no file yet reopens empty, and a plain quit leaves no marker", async () => {
	const plain = session();
	plain.emit("session_shutdown", { reason: "quit" });
	assert.equal(fs.existsSync(marker), false);
	const unsaved = session(path.join(dir, "missing.jsonl"));
	await unsaved.run("restart");
	unsaved.emit("session_shutdown", { reason: "quit" });
	assert.equal(fs.readFileSync(marker, "utf8"), "");
});

test("without the shell function, nothing quits", async () => {
	delete process.env.PI_RESTART_FILE;
	const s = session();
	const other = session();
	await s.run("restart");
	await s.run("restart-all");
	await until(() => other.state.notices.length === 1);
	assert.equal(s.state.shutdowns + other.state.shutdowns, 0);
	assert.match(s.state.notices[0], /Can't restart/);
});

test("/restart refuses while background agents run, unless forced", async () => {
	Reflect.set(globalThis, SERVICE, { hasRunning: () => true });
	const s = session();
	await s.run("restart");
	assert.equal(s.state.shutdowns, 0);
	await s.run("restart", "force");
	assert.equal(s.state.shutdowns, 1);
});

test("/restart-all restarts idle sessions and queues busy, agent-running and mid-draft ones", async () => {
	const [self, idle, busy, draft] = [session(), session(), session(), session()];
	busy.state.idle = false;
	draft.state.draft = "half a thought";
	await self.run("restart-all");
	assert.equal(self.state.shutdowns, 1);
	await until(() => idle.state.shutdowns === 1 && busy.state.notices.length === 1 && draft.state.notices.length === 1);
	assert.equal(busy.state.shutdowns + draft.state.shutdowns, 0);

	busy.state.idle = true;
	Reflect.set(globalThis, SERVICE, { hasRunning: () => true });
	busy.emit("agent_settled");
	assert.equal(busy.state.shutdowns, 0);
	Reflect.deleteProperty(globalThis, SERVICE);
	busy.emit("agent_settled");
	assert.equal(busy.state.shutdowns, 1);
	draft.state.draft = "";
	draft.emit("agent_settled");
	assert.equal(draft.state.shutdowns, 1);
});

test("a session that starts after a trigger does not restart again", async () => {
	trigger();
	const s = session();
	await new Promise((r) => setTimeout(r, 1300));
	assert.equal(s.state.shutdowns, 0);
});
