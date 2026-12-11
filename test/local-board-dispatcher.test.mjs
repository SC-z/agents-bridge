import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { LocalAgentRegistry } from "../src/local-agent-registry.mjs";
import { createClaudeDesktopAdapter, createCodexDesktopAdapter, createStdioCliAdapter, detectActionRequiredReply, extractCodexTurnText } from "../src/local-board-adapters.mjs";
import { LocalBoardDispatcher } from "../src/local-board-dispatcher.mjs";
import { defaultStandaloneOrigin, registerLocalBoardTools } from "../src/local-board-mcp.mjs";
import { LocalBoardStore, deterministicCallbackId } from "../src/local-board-store.mjs";

function makeTempDir(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "local-board-disp-"));
  fs.chmodSync(dir, 0o700);
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  return dir;
}

function allowAllScope() {
  return { capture: (cwd) => ({ path: cwd, identity: "test" }) };
}

test("queues when working/stopped, drains FIFO when waiting, and delivers reverse callback to replyTo", async (t) => {
  const dir = makeTempDir(t);
  const store = new LocalBoardStore({ root: path.join(dir, "board") });
  store.initialize();

  let claudeState = "working";
  let claudeCompleted = false;
  const deliveredToClaude = [];
  const deliveredToAntigravity = [];

  const registry = new LocalAgentRegistry({
    configPath: path.join(dir, "agents.json"),
    adapterFactories: {
      "claude-desktop": () => ({
        probeSessionState: async () => ({ state: claudeState }),
        dispatch: async (entry) => {
          deliveredToClaude.push(entry.prompt);
          return { deliveryState: "sent", immediateComplete: false, adapterReceipt: { msgId: "m-1" } };
        },
        observeCompletion: async () => claudeCompleted
          ? { status: "completed", deliveryState: "sent", output: "Claude finished analysis" }
          : { status: "running" },
      }),
      "antigravity-desktop": () => ({
        probeSessionState: async () => ({ state: "waiting" }),
        dispatch: async (entry) => {
          deliveredToAntigravity.push(entry.prompt);
          return { deliveryState: "sent", immediateComplete: false, adapterReceipt: { requestId: entry.requestId } };
        },
        observeCompletion: async () => ({ status: "completed", deliveryState: "sent", output: "[NEED_INPUT] approve?" }),
      }),
      "codex-desktop": () => ({ probeSessionState: async () => ({ state: "stopped" }) }),
      "builtin-cli": () => ({ probeSessionState: async () => ({ state: "waiting" }) }),
    },
  });
  registry.load();

  const dispatcher = new LocalBoardDispatcher({ store, registry, scope: allowAllScope() });

  const req1 = randomUUID();
  store.enqueue({
    requestId: req1,
    target: { agentId: "claude-desktop", sessionId: "claude-1", cwd: dir },
    replyTo: { agentId: "antigravity-desktop", sessionId: "agy-1", cwd: dir },
    prompt: "inspect bug",
  });

  // 1. Target is working -> stays queued without error
  await dispatcher.tick();
  assert.equal(store.getByRequestId(req1).status, "queued");
  assert.equal(deliveredToClaude.length, 0);

  // 2. Target becomes stopped -> still stays queued without error
  claudeState = "stopped";
  await dispatcher.tick();
  assert.equal(store.getByRequestId(req1).status, "queued");

  // 3. Target reopens and is waiting -> dispatches cleanly
  claudeState = "waiting";
  await dispatcher.tick();
  assert.equal(store.getByRequestId(req1).status, "accepted");
  assert.deepEqual(deliveredToClaude, ["inspect bug"]);
  assert.equal(dispatcher.hasHotReloadBlockingWork(), true);

  // 4. Completion observed -> callback enqueued -> flushed back to antigravity-desktop on next tick
  claudeCompleted = true;
  await dispatcher.tick();
  const cbId = deterministicCallbackId(req1, "completed");
  assert.equal(store.getByRequestId(req1).status, "completed");
  assert.ok(store.getByRequestId(cbId));

  await dispatcher.tick();
  assert.equal(store.getByRequestId(cbId).status, "completed");
  assert.equal(deliveredToAntigravity.length, 1);
  assert.match(deliveredToAntigravity[0], /Claude finished analysis/);
  assert.equal(dispatcher.hasActiveWork(), false);
  assert.equal(dispatcher.hasHotReloadBlockingWork(), false);
});

test("paused approval gate sends single needs_attention notice and never clobbers approval prompt", async (t) => {
  const dir = makeTempDir(t);
  const store = new LocalBoardStore({ root: path.join(dir, "board") });
  store.initialize();

  let codexProbe = { state: "paused", pauseCode: "WAITING_ON_APPROVAL", reason: "Approve shell tool" };
  let sentToCodex = 0;
  const notices = [];

  const registry = new LocalAgentRegistry({
    configPath: path.join(dir, "agents.json"),
    adapterFactories: {
      "codex-desktop": () => ({
        probeSessionState: async () => codexProbe,
        dispatch: async () => {
          sentToCodex++;
          return { deliveryState: "sent", immediateComplete: false, adapterReceipt: {} };
        },
        observeCompletion: async () => ({ status: "running" }),
      }),
      "antigravity-desktop": () => ({
        probeSessionState: async () => ({ state: "waiting" }),
        dispatch: async (entry) => {
          notices.push(entry.prompt);
          return { deliveryState: "sent", immediateComplete: true, output: "[ACTION_REQUIRED]" };
        },
      }),
      "claude-desktop": () => ({ probeSessionState: async () => ({ state: "stopped" }) }),
      "builtin-cli": () => ({ probeSessionState: async () => ({ state: "waiting" }) }),
    },
  });
  registry.load();

  const dispatcher = new LocalBoardDispatcher({ store, registry, scope: allowAllScope() });
  const req = randomUUID();
  store.enqueue({
    requestId: req,
    target: { agentId: "codex-desktop", sessionId: "thread-1", cwd: dir },
    replyTo: { agentId: "antigravity-desktop", sessionId: "agy-1", cwd: dir },
    prompt: "next step",
  });

  // Two ticks while paused -> 0 dispatches to codex, 1 deduplicated notice to antigravity
  await dispatcher.tick();
  await dispatcher.tick();
  assert.equal(sentToCodex, 0);
  assert.equal(notices.length, 1);
  assert.match(notices[0], /WAITING_ON_APPROVAL/);
  assert.equal(store.getByRequestId(deterministicCallbackId(req, "needs_attention")).status, "completed");

  // Approval cleared -> drains automatically
  codexProbe = { state: "waiting" };
  await dispatcher.tick();
  assert.equal(sentToCodex, 1);
  assert.equal(store.getByRequestId(req).status, "accepted");
});

test("quota_exhausted degrades agent cleanly, preserves queued work, and hot-remove orphans replyTo cleanly", async (t) => {
  const dir = makeTempDir(t);
  const configPath = path.join(dir, "agents.json");
  fs.writeFileSync(configPath, JSON.stringify({
    schemaVersion: 1,
    includeBuiltins: true,
    agents: {
      "sub-cli": { adapterType: "stdio-cli", executable: process.execPath },
    },
  }), { mode: 0o600 });

  const store = new LocalBoardStore({ root: path.join(dir, "board") });
  store.initialize();

  let failQuota = true;
  const registry = new LocalAgentRegistry({
    configPath,
    adapterFactories: {
      "stdio-cli": () => ({
        probeSessionState: async () => ({ state: "waiting" }),
        dispatch: async () => {
          if (failQuota) {
            const err = new Error("You exceeded your current quota");
            err.code = "STDIO_CLI_FAILED";
            err.deliveryState = "not_sent";
            throw err;
          }
          return { deliveryState: "sent", immediateComplete: true, output: "recovered output" };
        },
      }),
      "codex-desktop": () => ({ probeSessionState: async () => ({ state: "stopped" }) }),
      "claude-desktop": () => ({ probeSessionState: async () => ({ state: "stopped" }) }),
      "antigravity-desktop": () => ({ probeSessionState: async () => ({ state: "waiting" }) }),
      "builtin-cli": () => ({ probeSessionState: async () => ({ state: "waiting" }) }),
    },
  });
  registry.load();

  const dispatcher = new LocalBoardDispatcher({ store, registry, scope: allowAllScope() });
  const req1 = randomUUID();
  const req2 = randomUUID();
  store.enqueue({
    requestId: req1,
    target: { agentId: "sub-cli", cwd: dir },
    replyTo: { agentId: "antigravity-desktop", sessionId: "agy-1", cwd: dir },
    prompt: "first",
  });
  store.enqueue({
    requestId: req2,
    target: { agentId: "sub-cli", cwd: dir },
    replyTo: { agentId: "antigravity-desktop", sessionId: "agy-1", cwd: dir },
    prompt: "second",
  });

  await dispatcher.tick();
  assert.equal(registry.get("sub-cli").status, "degraded");
  assert.equal(store.getByRequestId(req1).status, "paused");
  assert.equal(store.getByRequestId(req1).pauseCode, "AGENT_QUOTA_EXHAUSTED");
  assert.equal(store.getByRequestId(req2).status, "paused");

  // Hot-remove antigravity-desktop from config before recovery
  fs.writeFileSync(configPath, JSON.stringify({
    schemaVersion: 1,
    includeBuiltins: false,
    agents: {
      "sub-cli": { adapterType: "stdio-cli", executable: process.execPath },
    },
  }), { mode: 0o600 });
  registry.reloadIfChanged();
  assert.equal(registry.get("antigravity-desktop").status, "deregistered");

  // Clear degraded state & resume -> runs and saves callback under ORPHANED_REPLY_TARGET
  failQuota = false;
  registry.clearDegraded("sub-cli");
  store.resumePausedForAgent("sub-cli");
  await dispatcher.tick();
  assert.equal(store.getByRequestId(req1).status, "completed");
  const cb = store.getByRequestId(deterministicCallbackId(req1, "completed"));
  assert.equal(cb.status, "paused");
  assert.equal(cb.pauseCode, "ORPHANED_REPLY_TARGET");
  assert.match(cb.prompt, /recovered output/);
});

test("extractCodexTurnText skips userMessage/user items and keeps assistant/agent output", () => {
  const text = extractCodexTurnText({
    items: [
      { type: "userMessage", content: [{ type: "text", text: "user prompt should not leak" }] },
      { role: "user", text: "also user text" },
      { type: "commandExecution", text: "echo hi" },
      { type: "agentMessage", text: "Assistant real answer" },
    ],
  });
  assert.equal(text, "Assistant real answer");
  const items = [{ type: "agentMessage", phase: "commentary", text: "working" }];
  assert.equal(extractCodexTurnText({ items }), "working");
  items.push({ type: "agentMessage", text: "legacy answer" });
  assert.equal(extractCodexTurnText({ items }), "legacy answer");
  items.push({ type: "agentMessage", phase: "final_answer", text: "final" });
  assert.equal(extractCodexTurnText({ items }), "final");
});

test("Codex adapter emits CODEX_TURN_NOT_STARTED when idle past grace window and CODEX_TURN_INTERRUPTED with partial output", async (t) => {
  const dir = makeTempDir(t);
  let clock = 1000;
  let mode = "not_started";
  const fakeRelay = {
    requestDesktop: async (op) => {
      if (op === "read_thread") {
        if (mode === "not_started") {
          return {
            result: {
              thread: { id: "thr-1", status: { type: "idle" } },
              turns: [{ id: "old-turn", status: "completed", items: [{ type: "agentMessage", text: "stale output" }] }],
            },
          };
        }
        return {
          result: {
            thread: { id: "thr-1", status: { type: "idle" } },
            turns: [{ id: "new-turn", status: "interrupted", items: [{ type: "agentMessage", text: "Stopped halfway" }] }],
          },
        };
      }
      return { result: { ok: true } };
    },
  };
  const adapter = createCodexDesktopAdapter(
    { agentId: "codex-desktop" },
    { relay: fakeRelay, env: { HOME: dir }, now: () => clock, turnStartGraceMs: 5000 },
  );
  const receipt = await adapter.dispatch({ target: { sessionId: "thr-1", cwd: dir }, prompt: "run task" });
  clock += 1000;
  const waitingObs = await adapter.observeCompletion({
    target: { sessionId: "thr-1", cwd: dir },
    prompt: "run task",
    adapterReceipt: receipt.adapterReceipt,
  });
  assert.equal(waitingObs.status, "running");

  clock += 5000;
  const notStartedObs = await adapter.observeCompletion({
    target: { sessionId: "thr-1", cwd: dir },
    prompt: "run task",
    adapterReceipt: receipt.adapterReceipt,
  });
  assert.equal(notStartedObs.status, "failed");
  assert.equal(notStartedObs.diagnostic.code, "CODEX_TURN_NOT_STARTED");

  mode = "interrupted";
  const interruptedObs = await adapter.observeCompletion({
    target: { sessionId: "thr-1", cwd: dir },
    prompt: "run task",
    adapterReceipt: receipt.adapterReceipt,
  });
  assert.equal(interruptedObs.status, "failed");
  assert.equal(interruptedObs.diagnostic.code, "CODEX_TURN_INTERRUPTED");
  assert.equal(interruptedObs.output, "Stopped halfway");
});

test("permission/confirmation replies pause entry, emit ACTION REQUIRED callback, and do not auto-requeue", async (t) => {
  const dir = makeTempDir(t);
  const store = new LocalBoardStore({ root: path.join(dir, "board") });
  store.initialize();

  const repliesToOrigin = [];
  const registry = new LocalAgentRegistry({
    configPath: path.join(dir, "agents.json"),
    adapterFactories: {
      "claude-desktop": () => ({
        probeSessionState: async () => ({ state: "waiting" }),
        dispatch: async () => ({ deliveryState: "sent", immediateComplete: false, adapterReceipt: { id: "c-1" } }),
        observeCompletion: async () => ({
          status: "completed",
          deliveryState: "sent",
          output: "尚未启动脚本，是否授权在远程主机执行重启？",
        }),
      }),
      "antigravity-desktop": () => ({
        probeSessionState: async () => ({ state: "waiting" }),
        dispatch: async (entry) => {
          repliesToOrigin.push(entry.prompt);
          return { deliveryState: "sent", immediateComplete: true, output: "" };
        },
      }),
      "codex-desktop": () => ({ probeSessionState: async () => ({ state: "stopped" }) }),
      "builtin-cli": () => ({ probeSessionState: async () => ({ state: "waiting" }) }),
    },
  });
  registry.load();

  assert.equal(detectActionRequiredReply("[NEED_HUMAN] Please approve deploy"), true);
  for (const report of ["All 12 unit tests passed cleanly.", "评审已完成，后续建议需要补充两项单测。", "如需调整阈值请回复。", "已修复 3 个 bug，仍需等待 CI 确认。"]) {
    assert.equal(detectActionRequiredReply(report), false, report);
  }

  const dispatcher = new LocalBoardDispatcher({ store, registry, scope: allowAllScope() });
  const reqId = randomUUID();
  store.enqueue({
    requestId: reqId,
    target: { agentId: "claude-desktop", sessionId: "claude-1", cwd: dir },
    replyTo: { agentId: "antigravity-desktop", sessionId: "agy-1", cwd: dir },
    prompt: "run script",
  });

  await dispatcher.tick(); // dispatch -> accepted
  await dispatcher.tick(); // observe -> markPaused + enqueue permission_required callback
  const pausedEntry = store.getByRequestId(reqId);
  assert.equal(pausedEntry.status, "paused");
  assert.equal(pausedEntry.pauseCode, "PERMISSION_OR_CONFIRMATION_REQUIRED");
  assert.equal(store.resumePausedForAgent("claude-desktop"), 0);

  await dispatcher.tick(); // flush callback to antigravity-desktop
  assert.equal(repliesToOrigin.length, 1);
  assert.match(repliesToOrigin[0], /^\[ACTION REQUIRED · agent-bridge \(permission_required\)/);
  assert.match(repliesToOrigin[0], /是否授权在远程主机执行重启/);
});

test("defaultStandaloneOrigin falls back to antigravity conversation_id meta plus absolute args.cwd", async (t) => {
  const dir = makeTempDir(t);
  const convId = randomUUID();
  const origin = await defaultStandaloneOrigin(
    { _meta: { "antigravity.google/conversation_id": convId } },
    { cwd: dir },
    {},
  );
  assert.deepEqual(origin, {
    agentId: "antigravity-desktop",
    sessionId: convId,
    cwd: path.resolve(dir),
  });
  const missingCwd = await defaultStandaloneOrigin(
    { _meta: { "antigravity.google/conversation_id": convId } },
    {},
    {},
    { listClaudeSessionsFn: () => [] },
  );
  assert.equal(missingCwd, null);
});

test("defaultStandaloneOrigin resolves Claude Desktop caller by ppid or unique cwd", async (t) => {
  const dir = makeTempDir(t);
  const s1 = randomUUID();
  const s2 = randomUUID();
  const ppidOrigin = await defaultStandaloneOrigin(
    {},
    { cwd: dir },
    { AGENT_BRIDGE_CALLER_AGENT: "claude-desktop" },
    {
      ppid: 4242,
      listClaudeSessionsFn: () => [
        { pid: 4242, alive: true, sessionId: s1, cwd: dir },
        { pid: 9999, alive: true, sessionId: s2, cwd: dir },
      ],
    },
  );
  assert.deepEqual(ppidOrigin, { agentId: "claude-desktop", sessionId: s1, cwd: dir });

  const uniqueCwdOrigin = await defaultStandaloneOrigin(
    {},
    { cwd: dir },
    { AGENT_BRIDGE_CALLER_AGENT: "claude-desktop" },
    {
      ppid: 7777,
      listClaudeSessionsFn: () => [{ pid: 9999, alive: true, sessionId: s2, cwd: dir }],
    },
  );
  assert.deepEqual(uniqueCwdOrigin, { agentId: "claude-desktop", sessionId: s2, cwd: dir });

  const ambiguousCwdOrigin = await defaultStandaloneOrigin(
    {},
    { cwd: dir },
    { AGENT_BRIDGE_CALLER_AGENT: "claude-desktop" },
    {
      ppid: 7777,
      listClaudeSessionsFn: () => [
        { pid: 9998, alive: true, sessionId: s1, cwd: dir },
        { pid: 9999, alive: true, sessionId: s2, cwd: dir },
      ],
    },
  );
  assert.equal(ambiguousCwdOrigin, null);
});

test("defaultStandaloneOrigin resolves Codex Desktop caller by unique working thread", async (t) => {
  const dir = makeTempDir(t);
  const thr1 = randomUUID();
  const thr2 = randomUUID();
  const origin = await defaultStandaloneOrigin(
    {},
    { cwd: dir, agentId: "claude-desktop", sessionId: "claude-target" },
    { AGENT_BRIDGE_CALLER_AGENT: "codex-desktop" },
    {
      callRelay: async (op) => {
        assert.equal(op, "board_sessions");
        return {
          sessions: [
            { agentId: "codex-desktop", sessionId: thr1, cwd: dir, state: "waiting" },
            { agentId: "codex-desktop", sessionId: thr2, cwd: dir, state: "working" },
          ],
        };
      },
    },
  );
  assert.deepEqual(origin, { agentId: "codex-desktop", sessionId: thr2, cwd: dir });
});

async function until(predicate, timeout = 3000) {
  const deadline = Date.now() + timeout;
  while (!predicate()) {
    if (Date.now() >= deadline) assert.fail("Timed out waiting for dispatcher state");
    await new Promise((resolve) => setTimeout(resolve, 5));
  }
}

function boardFixture(t, factories, { scope = allowAllScope(), configPath } = {}) {
  const dir = makeTempDir(t);
  const store = new LocalBoardStore({ root: path.join(dir, "board") });
  store.initialize();
  const stopped = () => ({ probeSessionState: async () => ({ state: "stopped" }) });
  const registry = new LocalAgentRegistry({
    configPath: configPath?.(dir) ?? path.join(dir, "agents.json"),
    adapterFactories: { "codex-desktop": stopped, "claude-desktop": stopped, "antigravity-desktop": stopped, "builtin-cli": stopped, "stdio-cli": stopped, ...factories },
  });
  registry.load();
  const dispatcher = new LocalBoardDispatcher({ store, registry, scope, activeTickMs: 60_000 });
  t.after(() => dispatcher.stop());
  return { dir, store, registry, dispatcher };
}

test("a slow target never blocks another session and its callback is delivered while the slow one runs", async (t) => {
  let releaseSlow;
  const slowGate = new Promise((resolve) => { releaseSlow = resolve; });
  const delivered = [];
  const callbacks = [];
  const { dir, store, dispatcher } = boardFixture(t, {
    "codex-desktop": () => ({
      probeSessionState: async () => ({ state: "waiting" }),
      dispatch: async (entry) => {
        if (entry.target.sessionId === "slow") await slowGate;
        delivered.push(entry.target.sessionId);
        return { deliveryState: "sent", immediateComplete: true, output: `done ${entry.target.sessionId}` };
      },
    }),
    "antigravity-desktop": () => ({
      probeSessionState: async () => ({ state: "waiting" }),
      dispatch: async (entry) => { callbacks.push(entry.prompt); return { deliveryState: "sent", immediateComplete: true, output: "" }; },
    }),
  });
  const slowId = randomUUID();
  store.enqueue({ requestId: slowId, target: { agentId: "codex-desktop", sessionId: "slow", cwd: dir }, prompt: "slow job" });
  store.enqueue({ requestId: randomUUID(), target: { agentId: "codex-desktop", sessionId: "fast", cwd: dir },
    replyTo: { agentId: "antigravity-desktop", sessionId: "origin", cwd: dir }, prompt: "fast job" });

  const pass = dispatcher.tick();
  await until(() => callbacks.length === 1);
  assert.deepEqual(delivered, ["fast"]);
  assert.match(callbacks[0], /done fast/);
  assert.equal(store.getByRequestId(slowId).status, "dispatching");
  releaseSlow();
  await pass;
  assert.equal(store.getByRequestId(slowId).status, "completed");
});

test("busy peers requeue, known failures fail without blocking, missing sessionId refuses, and callbacks reach origins outside the project policy", async (t) => {
  const callbacks = [];
  let claudeBusy = true;
  const origin = makeTempDir(t);
  const scope = { capture: (cwd) => { if (cwd === origin) throw new Error("origin project not authorized"); return { path: cwd, identity: "test" }; } };
  const { dir, store, dispatcher } = boardFixture(t, {
    "codex-desktop": (descriptor) => createCodexDesktopAdapter(descriptor, { relay: { requestDesktop: async () => assert.fail("must not reach Codex") } }),
    "claude-desktop": () => ({
      probeSessionState: async () => ({ state: "waiting" }),
      dispatch: async () => {
        if (claudeBusy) throw Object.assign(new Error("earlier message still awaits a reply"), { code: "PEER_REPLY_PENDING", sent: false });
        return { deliveryState: "sent", immediateComplete: true, output: "claude ok" };
      },
    }),
    "stdio-cli": () => ({
      probeSessionState: async () => ({ state: "waiting" }),
      dispatch: async () => { throw Object.assign(new Error("lint failed"), { code: "STDIO_CLI_FAILED", deliveryState: "sent" }); },
    }),
    "antigravity-desktop": () => ({
      probeSessionState: async () => ({ state: "waiting" }),
      dispatch: async (entry) => { callbacks.push(entry.prompt); return { deliveryState: "sent", immediateComplete: true, output: "" }; },
    }),
  }, { scope, configPath: (d) => {
    const file = path.join(d, "agents.json");
    fs.writeFileSync(file, JSON.stringify({ schemaVersion: 1, agents: { lint: { adapterType: "stdio-cli", executable: process.execPath } } }), { mode: 0o600 });
    return file;
  } });
  const replyTo = { agentId: "antigravity-desktop", sessionId: "origin", cwd: origin };
  const claudeId = randomUUID();
  const codexId = randomUUID();
  const lintId = randomUUID();
  store.enqueue({ requestId: claudeId, target: { agentId: "claude-desktop", sessionId: "c1", cwd: dir }, replyTo, prompt: "review" });
  store.enqueue({ requestId: codexId, target: { agentId: "codex-desktop", cwd: dir }, replyTo, prompt: "no thread given" });
  store.enqueue({ requestId: lintId, target: { agentId: "lint", cwd: dir }, replyTo, prompt: "lint" });

  await dispatcher.tick();
  assert.equal(store.getByRequestId(claudeId).status, "queued");
  assert.equal(store.getByRequestId(codexId).status, "refused");
  assert.equal(store.getByRequestId(codexId).diagnostic.code, "SESSION_ID_REQUIRED");
  assert.equal(store.getByRequestId(lintId).status, "failed");
  assert.equal(store.getByRequestId(lintId).deliveryState, "sent");
  assert.equal(store.listSessions().find(s => s.agentId === "lint").blockedByUnknownSeq, null);
  await until(() => callbacks.length === 2);
  assert.ok(callbacks.some(text => /SESSION_ID_REQUIRED/.test(text)));
  assert.ok(callbacks.some(text => /lint failed/.test(text)));

  claudeBusy = false;
  await dispatcher.tick();
  assert.equal(store.getByRequestId(claudeId).status, "completed");
  await until(() => callbacks.length === 3);
});

test("registry changes picked up by any caller still resume paused work, and explicit reload reports them", async (t) => {
  let configFile;
  const write = (enabled) => fs.writeFileSync(configFile, JSON.stringify({ schemaVersion: 1, agents: { worker: { adapterType: "stdio-cli", executable: process.execPath, enabled } } }), { mode: 0o600 });
  const { dir, store, registry, dispatcher } = boardFixture(t, {
    "stdio-cli": () => ({ probeSessionState: async () => ({ state: "stopped" }) }),
  }, { configPath: (d) => { configFile = path.join(d, "agents.json"); write(false); return configFile; } });
  const id = randomUUID();
  store.enqueue({ requestId: id, target: { agentId: "worker", cwd: dir }, prompt: "job" });
  await dispatcher.tick();
  assert.equal(store.getByRequestId(id).pauseCode, "AGENT_DISABLED");

  write(true);
  fs.utimesSync(configFile, new Date(), new Date(Date.now() + 5000));
  dispatcher.syncRegistry(); // what list_local_agents / send_board_task / board_sessions now do
  assert.equal(store.getByRequestId(id).status, "queued");
  assert.deepEqual(registry.reload().enabled, ["worker"]);
});

test("adapter activity signals wake the board immediately instead of waiting for the next poll", async (t) => {
  let notify;
  let done = false;
  const callbacks = [];
  const { dir, store, dispatcher } = boardFixture(t, {
    "claude-desktop": (_descriptor, ctx) => {
      notify = ctx.notify;
      return {
        probeSessionState: async () => ({ state: "waiting" }),
        dispatch: async () => ({ deliveryState: "sent", immediateComplete: false, adapterReceipt: { msgId: "m" } }),
        observeCompletion: async () => (done ? { status: "completed", deliveryState: "sent", output: "reply" } : { status: "running" }),
      };
    },
    "antigravity-desktop": () => ({
      probeSessionState: async () => ({ state: "waiting" }),
      dispatch: async (entry) => { callbacks.push(entry.prompt); return { deliveryState: "sent", immediateComplete: true, output: "" }; },
    }),
  });
  const id = randomUUID();
  store.enqueue({ requestId: id, target: { agentId: "claude-desktop", sessionId: "c", cwd: dir },
    replyTo: { agentId: "antigravity-desktop", sessionId: "o", cwd: dir }, prompt: "job" });
  await dispatcher.tick();
  assert.equal(store.getByRequestId(id).status, "accepted");
  done = true;
  const started = Date.now();
  notify();
  await until(() => callbacks.length === 1, 1000);
  assert.ok(Date.now() - started < 1000);
});

test("action-required detection ignores instructions inside finished reports but catches closing questions", () => {
  assert.equal(detectActionRequiredReply("已完成迁移。\n如需复核，请输入 `npm test` 查看结果。"), false);
  assert.equal(detectActionRequiredReply("检查是否执行了迁移：已执行，全部通过。"), false);
  assert.equal(detectActionRequiredReply("```\n请确认是否授权？\n```\nDone: all tests passed."), false);
  assert.equal(detectActionRequiredReply("脚本已准备好，是否授权在生产环境执行？"), true);
  assert.equal(detectActionRequiredReply("需要您提供数据库密码后才能继续。"), true);
  assert.equal(detectActionRequiredReply(`${"log line\n".repeat(200)}[NEED_INPUT] which branch?`), true);
});

test("Claude adapter reports lost receipts as unknown and refuses ambiguous session targets", async (t) => {
  const dir = makeTempDir(t);
  const session = (id) => ({ alive: true, entrypoint: "claude-desktop", sessionId: id, cwd: dir, socket: `/tmp/${id}.sock` });
  const adapter = createClaudeDesktopAdapter({ agentId: "claude-desktop" }, {
    listSessionsFn: () => [session("a"), session("b")],
    readContextFn: () => null,
    readInboundFn: () => null,
  });
  const lost = await adapter.observeCompletion({ adapterReceipt: { msgId: "m-1" } });
  assert.equal(lost.status, "unknown");
  assert.equal(lost.diagnostic.code, "CLAUDE_RECEIPT_LOST");
  const ambiguous = await adapter.probeSessionState({ cwd: dir });
  assert.equal(ambiguous.refuse, true);
  assert.equal(ambiguous.pauseCode, "CLAUDE_SESSION_AMBIGUOUS");
  assert.equal((await adapter.probeSessionState({ cwd: dir, sessionId: "b" })).state, "waiting");
});

test("stdio CLI that exits without reading stdin does not crash the relay", async (t) => {
  const dir = makeTempDir(t);
  const adapter = createStdioCliAdapter({ agentId: "quick", executable: process.execPath, args: ["-e", "process.exit(0)"], promptMode: "stdin", timeoutMs: 10000 });
  const result = await adapter.dispatch({ target: { cwd: dir }, prompt: "x".repeat(1024 * 1024) }).catch((error) => error);
  assert.ok(result.immediateComplete === true || typeof result.code === "string");
});

test("defaultStandaloneOrigin finds a Codex caller working in a different project than the target", async (t) => {
  const target = makeTempDir(t);
  const callerProject = makeTempDir(t);
  const thr = randomUUID();
  const origin = await defaultStandaloneOrigin(
    {},
    { cwd: target, agentId: "claude-desktop" },
    { AGENT_BRIDGE_CALLER_AGENT: "codex-desktop" },
    { callRelay: async (_op, params) => ({ sessions: [{ agentId: "codex-desktop", sessionId: thr, cwd: callerProject, state: "working" }]
      .filter(s => !params.cwd || s.cwd === params.cwd) }) },
  );
  assert.deepEqual(origin, { agentId: "codex-desktop", sessionId: thr, cwd: callerProject });
});

const sinkAdapter = (prompts) => () => ({
  probeSessionState: async () => ({ state: "waiting" }),
  dispatch: async (entry) => { prompts.push(entry.prompt); return { deliveryState: "sent", immediateComplete: true, output: "" }; },
});

test("a delivered task whose result was lost reports unknown without holding the session queue", async (t) => {
  const delivered = [];
  const { dir, store, dispatcher } = boardFixture(t, {
    "claude-desktop": () => ({
      probeSessionState: async () => ({ state: "waiting" }),
      dispatch: async (entry) => { delivered.push(entry.requestId); return { deliveryState: "sent", immediateComplete: false, adapterReceipt: { msgId: "m" } }; },
      observeCompletion: async () => ({ status: "unknown", deliveryState: "sent", diagnostic: { code: "CLAUDE_RECEIPT_LOST", reason: "relay restarted" } }),
    }),
  });
  const first = randomUUID();
  const second = randomUUID();
  store.enqueue({ requestId: first, target: { agentId: "claude-desktop", sessionId: "c", cwd: dir }, prompt: "one" });
  await dispatcher.tick();
  assert.equal(store.getByRequestId(first).status, "unknown");
  assert.equal(store.listSessions()[0].blockedByUnknownSeq, null);
  store.enqueue({ requestId: second, target: { agentId: "claude-desktop", sessionId: "c", cwd: dir }, prompt: "two" });
  await dispatcher.tick();
  assert.deepEqual(delivered, [first, second]);
});

test("a conversation that was just handed a task is not sent the next one until it finishes or settles", async (t) => {
  const sends = [];
  let done = false;
  let clock = 1_000_000;
  const dir = makeTempDir(t);
  const store = new LocalBoardStore({ root: path.join(dir, "board"), nowMs: () => clock });
  store.initialize();
  const registry = new LocalAgentRegistry({ configPath: path.join(dir, "agents.json"), adapterFactories: {
    "codex-desktop": () => ({
      probeSessionState: async () => ({ state: "waiting" }), // the new turn has not shown up yet
      dispatch: async (entry) => { sends.push(entry.prompt); return { deliveryState: "sent", immediateComplete: false, adapterReceipt: {} }; },
      observeCompletion: async () => (done ? { status: "completed", deliveryState: "sent", output: "ok" } : { status: "running" }),
    }),
  } });
  registry.load();
  const dispatcher = new LocalBoardDispatcher({ store, registry, scope: allowAllScope(), activeTickMs: 60_000, sessionSettleMs: 30_000 });
  t.after(() => dispatcher.stop());
  for (const prompt of ["first", "second", "third"]) store.enqueue({ requestId: randomUUID(), target: { agentId: "codex-desktop", sessionId: "t", cwd: dir }, prompt });
  await dispatcher.tick();
  await dispatcher.tick();
  assert.deepEqual(sends, ["first"]);
  clock += 31_000; // still running after the settle window: the probe's answer decides again
  await dispatcher.tick();
  assert.deepEqual(sends, ["first", "second"]);
  done = true;
  await dispatcher.tick(); // both finish; the next task goes out right away
  await until(() => sends.length === 3);
});

test("unsent transport failures requeue a bounded number of times instead of failing the task", async (t) => {
  let refuse = 1;
  const callbacks = [];
  const { dir, store, dispatcher } = boardFixture(t, {
    "codex-desktop": () => ({
      probeSessionState: async () => ({ state: "waiting" }),
      dispatch: async () => {
        if (refuse-- > 0) throw Object.assign(new Error("connect ECONNREFUSED"), { code: "ECONNREFUSED", sent: false });
        return { deliveryState: "sent", immediateComplete: true, output: "ok" };
      },
    }),
    "antigravity-desktop": sinkAdapter(callbacks),
  });
  const replyTo = { agentId: "antigravity-desktop", sessionId: "o", cwd: dir };
  const id = randomUUID();
  store.enqueue({ requestId: id, target: { agentId: "codex-desktop", sessionId: "t", cwd: dir }, replyTo, prompt: "x" });
  await dispatcher.tick();
  assert.equal(store.getByRequestId(id).status, "queued");
  await dispatcher.tick();
  assert.equal(store.getByRequestId(id).status, "completed");

  refuse = Infinity;
  const stuck = randomUUID();
  store.enqueue({ requestId: stuck, target: { agentId: "codex-desktop", sessionId: "t2", cwd: dir }, replyTo, prompt: "y" });
  for (let i = 0; i < 25 && store.getByRequestId(stuck).status === "queued"; i++) await dispatcher.tick();
  assert.equal(store.getByRequestId(stuck).status, "failed");
  assert.equal(store.getByRequestId(stuck).attempts, 21);
});

test("a delivered task that pauses is reported as permission_required and its later expiry is not re-announced", async (t) => {
  let clock = Date.now();
  const callbacks = [];
  const dir = makeTempDir(t);
  const store = new LocalBoardStore({ root: path.join(dir, "board"), nowMs: () => clock });
  store.initialize();
  const registry = new LocalAgentRegistry({ configPath: path.join(dir, "agents.json"), adapterFactories: {
    "codex-desktop": () => ({
      probeSessionState: async () => ({ state: "waiting" }),
      dispatch: async () => ({ deliveryState: "sent", immediateComplete: false, adapterReceipt: {} }),
      observeCompletion: async () => ({ status: "paused", turnEnded: true, pauseCode: "WAITING_ON_APPROVAL", reason: "approve the migration?" }),
    }),
    "antigravity-desktop": sinkAdapter(callbacks),
  } });
  registry.load();
  const dispatcher = new LocalBoardDispatcher({ store, registry, scope: allowAllScope(), activeTickMs: 60_000 });
  t.after(() => dispatcher.stop());
  const id = randomUUID();
  store.enqueue({ requestId: id, target: { agentId: "codex-desktop", sessionId: "t", cwd: dir }, replyTo: { agentId: "antigravity-desktop", sessionId: "o", cwd: dir }, prompt: "migrate" });
  await dispatcher.tick();
  await until(() => callbacks.length === 1);
  assert.match(callbacks[0], /permission_required/);
  assert.doesNotMatch(callbacks[0], /has NOT run/);
  clock += 8 * 24 * 60 * 60 * 1000;
  await dispatcher.tick();
  await dispatcher.tick();
  assert.equal(store.getByRequestId(id).status, "expired");
  assert.equal(callbacks.length, 1);
});

test("action-required detection still catches input requests and questions that open a long reply", () => {
  assert.equal(detectActionRequiredReply("请输入你的 GitHub token 以继续。"), true);
  assert.equal(detectActionRequiredReply("请输入数据库密码后我再继续执行迁移。"), true);
  assert.equal(detectActionRequiredReply(`需要您确认以下方案后再执行：\n${"1. 备份并校验每一张表\n".repeat(80)}`), true);
  assert.equal(detectActionRequiredReply(`全部完成。\n${"日志行\n".repeat(300)}如需复核，请输入 \`npm test\` 查看结果。`), false);
});

test("dispatcher observes all accepted entries beyond 256 per tick", async (t) => {
  const dir = makeTempDir(t);
  const store = new LocalBoardStore({ root: path.join(dir, "board"), maxEntries: 600 });
  store.initialize();
  const observed = [];
  const registry = new LocalAgentRegistry({
    configPath: path.join(dir, "agents.json"),
    adapterFactories: {
      "codex-desktop": () => ({
        probeSessionState: async () => ({ state: "waiting" }),
        observeCompletion: async (entry) => {
          observed.push(entry.seq);
          return { status: "completed", deliveryState: "sent", output: "ok" };
        },
      }),
    },
  });
  registry.load();
  const dispatcher = new LocalBoardDispatcher({ store, registry, scope: allowAllScope(), activeTickMs: 60_000 });
  t.after(() => dispatcher.stop());
  for (let i = 0; i < 260; i++) {
    const { entry } = store.enqueue({
      requestId: randomUUID(),
      target: { agentId: "codex-desktop", sessionId: `t-${i}`, cwd: dir },
      prompt: `p-${i}`,
      notifyOnFinish: false,
    });
    store.beginDispatch(entry.seq);
    store.markAccepted(entry.seq, {});
  }
  await dispatcher.tick();
  assert.equal(observed.length, 260);
});

test("stdio-cli timeout kills descendant processes in the process group", { skip: process.platform === "win32" }, async (t) => {
  const dir = makeTempDir(t);
  const pidFile = path.join(dir, "grandchild.pid");
  const scriptFile = path.join(dir, "spawn-grandchild.mjs");
  fs.writeFileSync(scriptFile, `
    import { spawn } from "node:child_process";
    import fs from "node:fs";
    const gc = spawn(process.execPath, ["-e", "setInterval(() => {}, 10000)"], { stdio: "ignore" });
    fs.writeFileSync(${JSON.stringify(pidFile)}, String(gc.pid));
    setInterval(() => {}, 10000);
  `);
  const { registry, store, dispatcher } = boardFixture(t, { "stdio-cli": (desc) => createStdioCliAdapter(desc) }, {
    configPath: (d) => {
      const cfg = path.join(d, "agents.json");
      fs.writeFileSync(cfg, JSON.stringify({
        schemaVersion: 1,
        agents: {
          runner: {
            adapterType: "stdio-cli",
            executable: process.execPath,
            args: [scriptFile],
            promptMode: "arg",
            timeoutMs: 250,
          },
        },
      }), { mode: 0o600 });
      return cfg;
    },
  });
  registry.reload();
  const id = randomUUID();
  store.enqueue({ requestId: id, target: { agentId: "runner", cwd: dir }, prompt: "run", notifyOnFinish: false });
  await dispatcher.tick();
  await until(() => ["unknown", "failed"].includes(store.getByRequestId(id).status), 3000);
  await new Promise(r => setTimeout(r, 100));
  const grandchildPid = Number(fs.readFileSync(pidFile, "utf8"));
  assert.throws(() => process.kill(grandchildPid, 0), { code: "ESRCH" });
});

test("stopped/missing target session emits a single target_stopped notice while remaining queued", async (t) => {
  const notices = [];
  const { dir, store, dispatcher } = boardFixture(t, {
    "antigravity-desktop": () => ({
      probeSessionState: async () => ({ state: "stopped", code: "ANTIGRAVITY_RECIPIENT_MISSING", reason: "Session closed" }),
      dispatch: async (entry) => { notices.push(entry.prompt); return { deliveryState: "sent", immediateComplete: true, output: "" }; },
    }),
    "codex-desktop": () => ({
      probeSessionState: async () => ({ state: "waiting" }),
      dispatch: async (entry) => { notices.push(entry.prompt); return { deliveryState: "sent", immediateComplete: true, output: "" }; },
    }),
  });
  const reqId = randomUUID();
  store.enqueue({
    requestId: reqId,
    target: { agentId: "antigravity-desktop", sessionId: "closed-conv", cwd: dir },
    replyTo: { agentId: "codex-desktop", sessionId: "origin-thread", cwd: dir },
    prompt: "hello",
  });
  await dispatcher.tick();
  await dispatcher.tick();
  await dispatcher.tick();
  assert.equal(store.getByRequestId(reqId).status, "queued");
  await until(() => notices.length === 1);
  assert.equal(notices.length, 1);
  assert.match(notices[0], /target_stopped/);
  assert.match(notices[0], /closed\/stopped or missing/);
});

test("defaultStandaloneOrigin prefers caller own cwd from board_sessions over target args.cwd for Antigravity and CODEX_THREAD_ID", async (t) => {
  const dir = makeTempDir(t);
  const callerDir = path.join(dir, "caller-proj");
  const targetDir = path.join(dir, "target-proj");
  fs.mkdirSync(callerDir);
  fs.mkdirSync(targetDir);
  const agyConv = randomUUID();
  const agyOrigin = await defaultStandaloneOrigin(
    { _meta: { "antigravity.google/conversation_id": agyConv } },
    { cwd: targetDir },
    {},
    {
      listClaudeSessionsFn: () => [],
      callRelay: async (_op, params) => {
        assert.equal(params.authorizedOnly, false);
        return { sessions: [{ agentId: "antigravity-desktop", sessionId: agyConv, cwd: callerDir }] };
      },
    },
  );
  assert.deepEqual(agyOrigin, { agentId: "antigravity-desktop", sessionId: agyConv, cwd: path.resolve(callerDir) });

  const codexOrigin = await defaultStandaloneOrigin(
    {},
    { cwd: targetDir },
    { CODEX_THREAD_ID: "codex-caller-1" },
    {
      listClaudeSessionsFn: () => [],
      callRelay: async (_op, params) => {
        assert.equal(params.authorizedOnly, false);
        return { sessions: [{ agentId: "codex-desktop", sessionId: "codex-caller-1", cwd: callerDir }] };
      },
    },
  );
  assert.deepEqual(codexOrigin, { agentId: "codex-desktop", sessionId: "codex-caller-1", cwd: path.resolve(callerDir) });
});

test("defaultStandaloneOrigin attaches taskId from hostSessionId and picks unique active Claude session", async (t) => {
  const dir = makeTempDir(t);
  const s1 = randomUUID();
  const s2 = randomUUID();
  const origin = await defaultStandaloneOrigin(
    {},
    { cwd: dir },
    { AGENT_BRIDGE_CALLER_AGENT: "claude-desktop" },
    {
      ppid: 7777,
      listClaudeSessionsFn: () => [
        { pid: 1001, alive: true, sessionId: s1, hostSessionId: "local_task_1", cwd: dir, activity: "idle" },
        { pid: 1002, alive: true, sessionId: s2, hostSessionId: "local_task_2", cwd: dir, activity: "running" },
      ],
    },
  );
  assert.deepEqual(origin, { agentId: "claude-desktop", sessionId: s2, taskId: "local_task_2", cwd: dir });
});

test("createClaudeDesktopAdapter routes to live session matching taskId after sessionId rotation", async (t) => {
  const dir = makeTempDir(t);
  const oldSession = randomUUID();
  const newSession = randomUUID();
  const sent = [];
  const adapter = createClaudeDesktopAdapter(
    { agentId: "claude-desktop" },
    {
      listSessionsFn: () => [{
        pid: 4321,
        alive: true,
        entrypoint: "claude-desktop",
        cwd: dir,
        sessionId: newSession,
        hostSessionId: "local_demo_task",
        socket: "/tmp/mock-4321.sock",
      }],
      readContextFn: () => ({ status: "matched", taskId: "local_demo_task", cwd: dir, title: "review" }),
      readTasksFn: () => [],
      readInboundFn: () => null,
      peerFactory: () => ({
        started: true,
        unconfirmedReplies: new Map(),
        start: async () => {},
        stop: () => {},
        sendAndWait: async (socket, prompt) => { sent.push({ socket, prompt }); return { msgId: "m-1" }; },
      }),
    },
  );
  const target = { agentId: "claude-desktop", sessionId: oldSession, taskId: "local_demo_task", cwd: dir };
  const probe = await adapter.probeSessionState(target);
  assert.equal(probe.state, "waiting");
  await adapter.dispatch({ target, prompt: "notice payload" }, { probe });
  assert.deepEqual(sent, [{ socket: "/tmp/mock-4321.sock", prompt: "notice payload" }]);
});

test("send_board_task validates explicit replyTo, auto-upgrades stale sessionId, enriches taskId, and warns when unresolvable", async (t) => {
  const dir = makeTempDir(t);
  const staleId = randomUUID();
  const liveId = randomUUID();
  const unresolvableId = randomUUID();
  const sentPayloads = [];
  const tools = new Map();

  const seenBoardSessionCalls = [];
  registerLocalBoardTools((name, _def, handler) => tools.set(name, handler), {
    env: {},
    resolveOrigin: async () => ({ agentId: "claude-desktop", sessionId: liveId, taskId: "local_live_task", cwd: dir }),
    call: async (method, args) => {
      if (method === "board_sessions") {
        seenBoardSessionCalls.push(args);
        return {
          sessions: [
            { agentId: "claude-desktop", sessionId: liveId, taskId: "local_live_task", cwd: dir, state: "waiting" },
            { agentId: "claude-desktop", sessionId: staleId, taskId: "local_other", cwd: dir, state: "stopped" },
          ],
        };
      }
      if (method === "board_send") {
        sentPayloads.push(args);
        return { seq: sentPayloads.length, requestId: args.requestId, status: "queued" };
      }
      throw new Error(`unexpected method ${method}`);
    },
  });

  const send = tools.get("send_board_task");
  // 1. Live replyTo without taskId -> enriched with taskId, no warning
  const res1 = await send({
    agentId: "codex-desktop", sessionId: "codex-1", cwd: dir, prompt: "hi", requestId: randomUUID(),
    replyTo: { agentId: "claude-desktop", sessionId: liveId, cwd: dir },
  });
  assert.equal(res1.structuredContent.callbackWarning, undefined);
  assert.equal(sentPayloads[0].replyTo.taskId, "local_live_task");

  // 2. Stale replyTo matching caller origin cwd/agentId -> auto-upgraded + warning
  const res2 = await send({
    agentId: "codex-desktop", sessionId: "codex-1", cwd: dir, prompt: "hi2", requestId: randomUUID(),
    replyTo: { agentId: "claude-desktop", sessionId: staleId, cwd: dir },
  });
  assert.match(res2.structuredContent.callbackWarning, /updated to current caller session/);
  assert.equal(sentPayloads[1].replyTo.sessionId, liveId);
  assert.equal(sentPayloads[1].replyTo.taskId, "local_live_task");

  // 3. Stale replyTo for an agent/project with no matching live origin -> warns clearly
  const res3 = await send({
    agentId: "codex-desktop", sessionId: "codex-1", cwd: dir, prompt: "hi3", requestId: randomUUID(),
    replyTo: { agentId: "codex-desktop", sessionId: unresolvableId, cwd: dir },
  });
  assert.match(res3.structuredContent.callbackWarning, /not currently active/);
  assert.equal(sentPayloads[2].replyTo.sessionId, unresolvableId);
  assert.ok(seenBoardSessionCalls.every(args => args.authorizedOnly === false));
});

test("LocalBoardDispatcher triggers onStuckNotice once when a notice stays queued on a stopped target", async (t) => {
  let nowMs = 100000;
  const alerted = [];
  const dir = makeTempDir(t);
  const store = new LocalBoardStore({ root: path.join(dir, "board"), nowMs: () => nowMs, now: () => new Date(nowMs).toISOString() });
  store.initialize();
  const registry = new LocalAgentRegistry({
    configPath: path.join(dir, "agents.json"),
    adapterFactories: {
      "claude-desktop": () => ({
        probeSessionState: async () => ({ state: "stopped", code: "CLAUDE_SESSION_NOT_OPEN" }),
        dispatch: async () => ({ deliveryState: "sent", immediateComplete: true, output: "" }),
      }),
    },
  });
  registry.reload();
  const dispatcher = new LocalBoardDispatcher({
    store, registry, scope: allowAllScope(), stoppedNoticeAfterMs: 60000, stuckNoticeAfterMs: 30000,
    onStuckNotice: (entry) => alerted.push(entry.seq),
  });
  const reqId = randomUUID();
  const { entry } = store.enqueue({
    requestId: reqId, kind: "notice",
    target: { agentId: "claude-desktop", sessionId: randomUUID(), cwd: dir },
    replyTo: null, notifyOnFinish: false, prompt: "[ACTION REQUIRED]",
  });
  await dispatcher.tick();
  assert.equal(alerted.length, 0);
  nowMs += 31000;
  await dispatcher.tick();
  await dispatcher.tick();
  assert.deepEqual(alerted, [entry.seq]);
});

test("archived Codex threads refuse delivery and failed turns expose their native reason", async () => {
  const result = { thread: { status: { type: "archived" } }, turns: [] };
  const adapter = createCodexDesktopAdapter({}, { relay: { requestDesktop: async () => ({ result }) } });
  const target = { sessionId: "thread" };
  assert.deepEqual(await adapter.probeSessionState(target), { state: "paused", refuse: true,
    pauseCode: "CODEX_THREAD_ARCHIVED", reason: "Codex Desktop thread is archived" });
  result.thread = { archived: true };
  assert.equal((await adapter.probeSessionState(target)).refuse, true);
  result.thread = { status: "idle" };
  result.turns = [{ id: "new", status: "failed", error: { message: "native reason" } }];
  assert.equal((await adapter.observeCompletion({ target })).diagnostic.reason, "native reason");
});
