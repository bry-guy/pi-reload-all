import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { test } from "node:test";
import reloadAll, { getTriggerPaths, readTriggerToken, shouldWatchSession, writeTrigger } from "./index.ts";

function makeTempStateHome(): string {
	return fs.mkdtempSync(path.join(os.tmpdir(), "pi-reload-all-test-"));
}

function makeFakePi() {
	const commands = new Map<string, { description: string; handler: (args: string, ctx: any) => Promise<void> }>();
	const handlers = new Map<string, Array<(event: any, ctx: any) => void>>();
	const sent: Array<{ content: string; options: any }> = [];
	const pi = {
		registerCommand(name: string, def: any) {
			commands.set(name, def);
		},
		on(event: string, fn: any) {
			const list = handlers.get(event) ?? [];
			list.push(fn);
			handlers.set(event, list);
		},
		sendUserMessage(content: string, options?: any) {
			sent.push({ content, options });
		},
	};
	return {
		pi,
		commands,
		sent,
		emit(event: string, payload: any, ctx: any) {
			for (const fn of handlers.get(event) ?? []) fn(payload, ctx);
		},
	};
}

function waitFor(predicate: () => boolean, timeoutMs = 1500): Promise<void> {
	return new Promise((resolve, reject) => {
		const started = Date.now();
		const tick = () => {
			if (predicate()) return resolve();
			if (Date.now() - started > timeoutMs) return reject(new Error("Timed out waiting for condition"));
			setTimeout(tick, 20);
		};
		tick();
	});
}

test("getTriggerPaths prefers XDG_STATE_HOME and falls back to ~/.local/state", () => {
	assert.deepEqual(getTriggerPaths({ XDG_STATE_HOME: "/tmp/state" }, "/home/u"), {
		stateDir: "/tmp/state/pi",
		triggerFile: "/tmp/state/pi/reload-all.trigger",
	});
	assert.deepEqual(getTriggerPaths({}, "/home/u"), {
		stateDir: "/home/u/.local/state/pi",
		triggerFile: "/home/u/.local/state/pi/reload-all.trigger",
	});
});

test("shouldWatchSession follows ctx.hasUI", () => {
	assert.equal(shouldWatchSession({ hasUI: true }), true);
	assert.equal(shouldWatchSession({ hasUI: false }), false);
});

test("writeTrigger atomically writes distinct trigger tokens", () => {
	const stateHome = makeTempStateHome();
	try {
		const { stateDir, triggerFile } = getTriggerPaths({ XDG_STATE_HOME: stateHome });
		assert.equal(readTriggerToken(triggerFile), undefined);
		writeTrigger(stateDir, triggerFile);
		const first = readTriggerToken(triggerFile);
		assert.ok(first);
		writeTrigger(stateDir, triggerFile);
		const second = readTriggerToken(triggerFile);
		assert.ok(second);
		assert.notEqual(first, second);
		assert.deepEqual(fs.readdirSync(stateDir), ["reload-all.trigger"]);
	} finally {
		fs.rmSync(stateHome, { recursive: true, force: true });
	}
});

test("idle session dispatches /_reload-self when another session triggers /reload-all", async () => {
	const stateHome = makeTempStateHome();
	const prev = process.env.XDG_STATE_HOME;
	process.env.XDG_STATE_HOME = stateHome;
	const a = makeFakePi();
	const b = makeFakePi();
	try {
		reloadAll(a.pi as any);
		reloadAll(b.pi as any);

		let reloadedA = 0;
		const ctxA = {
			hasUI: true,
			isIdle: () => true,
			hasPendingMessages: () => false,
			ui: { notify: () => {} },
			reload: async () => {
				reloadedA += 1;
			},
		};
		const ctxB = {
			hasUI: true,
			isIdle: () => true,
			hasPendingMessages: () => false,
			ui: { notify: () => {} },
			reload: async () => {},
		};

		a.emit("session_start", {}, ctxA);
		b.emit("session_start", {}, ctxB);

		await a.commands.get("reload-all")!.handler("", ctxA);
		assert.equal(reloadedA, 1);
		assert.equal(a.sent.length, 0);

		await waitFor(() => b.sent.length === 1);
		assert.deepEqual(b.sent[0], { content: "/_reload-self", options: { expandPromptTemplates: true } });
	} finally {
		a.emit("session_shutdown", {}, {});
		b.emit("session_shutdown", {}, {});
		if (prev === undefined) delete process.env.XDG_STATE_HOME;
		else process.env.XDG_STATE_HOME = prev;
		fs.rmSync(stateHome, { recursive: true, force: true });
	}
});

test("busy session queues reload until agent_settled", async () => {
	const stateHome = makeTempStateHome();
	const prev = process.env.XDG_STATE_HOME;
	process.env.XDG_STATE_HOME = stateHome;
	const sub = makeFakePi();
	try {
		reloadAll(sub.pi as any);
		let idle = false;
		const notices: string[] = [];
		const ctx = {
			hasUI: true,
			isIdle: () => idle,
			hasPendingMessages: () => false,
			ui: { notify: (msg: string) => notices.push(msg) },
			reload: async () => {},
		};

		sub.emit("session_start", {}, ctx);
		const { stateDir, triggerFile } = getTriggerPaths({ XDG_STATE_HOME: stateHome });
		writeTrigger(stateDir, triggerFile);

		await waitFor(() => notices.length === 1);
		assert.equal(sub.sent.length, 0);

		idle = true;
		sub.emit("agent_settled", {}, ctx);
		assert.equal(sub.sent.length, 1);
		assert.equal(sub.sent[0].content, "/_reload-self");
	} finally {
		sub.emit("session_shutdown", {}, {});
		if (prev === undefined) delete process.env.XDG_STATE_HOME;
		else process.env.XDG_STATE_HOME = prev;
		fs.rmSync(stateHome, { recursive: true, force: true });
	}
});

test("headless sessions (hasUI: false) do not watch or reload", async () => {
	const stateHome = makeTempStateHome();
	const prev = process.env.XDG_STATE_HOME;
	process.env.XDG_STATE_HOME = stateHome;
	const headless = makeFakePi();
	try {
		reloadAll(headless.pi as any);
		const ctx = {
			hasUI: false,
			isIdle: () => true,
			hasPendingMessages: () => false,
			ui: { notify: () => {} },
			reload: async () => {},
		};
		headless.emit("session_start", {}, ctx);
		const { stateDir, triggerFile } = getTriggerPaths({ XDG_STATE_HOME: stateHome });
		writeTrigger(stateDir, triggerFile);
		await new Promise((r) => setTimeout(r, 150));
		assert.equal(headless.sent.length, 0);
	} finally {
		headless.emit("session_shutdown", {}, {});
		if (prev === undefined) delete process.env.XDG_STATE_HOME;
		else process.env.XDG_STATE_HOME = prev;
		fs.rmSync(stateHome, { recursive: true, force: true });
	}
});
