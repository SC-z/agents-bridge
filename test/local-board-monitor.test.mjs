import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { createAntigravityDesktopAdapter, createBuiltinCliAdapter, createCodexDesktopAdapter } from "../src/local-board-adapters.mjs";
import { LocalBoardDispatcher } from "../src/local-board-dispatcher.mjs";
import { LocalBoardMonitor } from "../src/local-board-monitor.mjs";
import { LocalBoardNarrator } from "../src/local-board-narrator.mjs";
import { LocalBoardStore } from "../src/local-board-store.mjs";

function fixture(t) {
  let time = 1_000_000;
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "board-monitor-"));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const options = { root: path.join(dir, "board"), nowMs: () => time, now: () => new Date(time).toISOString() };
  const store = new LocalBoardStore(options);
  store.initialize();
  const target = sessionId => ({ agentId: "codex-desktop", sessionId, cwd: dir });
  const send = (session, extra = {}) => store.enqueue({ requestId: randomUUID(), target: target(session), prompt: "Review this task", ...extra }).entry;
  return { dir, options, store, target, send, advance: ms => { time += ms; } };
}

test("legacy entries rebuild group goals; close is durable and a distinct task reopens the group", t => {
  const { store, options, send, target } = fixture(t);
  const first = send("one", { prompt: "Review\n  this task" });
  const args = { requestId: first.requestId, prompt: first.prompt, target: target("one") };
  const old = JSON.parse(fs.readFileSync(store.stateFile));
  delete old.groups;
  fs.writeFileSync(store.stateFile, JSON.stringify(old));
  store.initialize();
  assert.equal(store.listGroups()[0].goal, "Review this task");
  const closed = store.closeGroup(first.taskGroupId, { note: "reviewed" });
  const restarted = new LocalBoardStore(options);
  restarted.initialize();
  assert.deepEqual(restarted.listGroups(), [closed]);
  restarted.enqueue(args);
  assert.equal(restarted.listGroups()[0].status, "done");
  const second = restarted.enqueue({ ...args, requestId: randomUUID(), taskGroupId: first.taskGroupId }).entry;
  assert.equal(restarted.listGroups()[0].status, "open");
  assert.equal(restarted.listGroups()[0].closedAt, null);
  const compact = restarted.listEntries({ sinceSeq: first.seq, compact: true });
  assert.deepEqual(compact.map(e => e.seq), [second.seq]);
  for (const key of ["prompt", "output", "digest", "adapterReceipt"]) assert.ok(!(key in compact[0]));
  restarted.beginDispatch(second.seq);
  restarted.markAccepted(second.seq);
  const receipt = path.join(store.entriesDir, second.seq + ".json");
  const before = fs.readFileSync(receipt, "utf8");
  restarted.updateProgress(second.seq, { summary: "checking tests" });
  assert.equal(fs.readFileSync(receipt, "utf8"), before);
  restarted.initialize();
  assert.equal(restarted.progress.size, 0);
});

test("monitor audits all five stalls, correlates recovery, and ranks a persistent overview", async t => {
  const { store, target, send, advance } = fixture(t);
  const source = send("worker", { replyTo: target("coordinator") });
  store.markTerminal(source.seq, { status: "completed", output: "done" });
  const inGroup = { taskGroupId: randomUUID() };
  const accepted = send("idle", inGroup);
  store.beginDispatch(accepted.seq);
  store.markAccepted(accepted.seq);
  const unknown = send("blocked", inGroup);
  store.markTerminal(unknown.seq, { status: "unknown", deliveryState: "unknown" });
  const queued = send("blocked", inGroup);
  const stuck = ["callback", "notice"].map(kind => send("stopped", { ...inGroup, kind }));
  const paused = send("decision", { ...inGroup, pauseCode: "NEED_INPUT" });
  store.markTerminal(send("failed", inGroup).seq, { status: "failed" });
  const observed = [], alerted = [], stopped = [];
  const monitor = new LocalBoardMonitor({ store, probe: target => ({ state: target.sessionId === "stopped" ? "stopped" : "waiting" }),
    observe: entry => observed.push(entry.seq), onAlert: alert => alerted.push(alert), onStuckNotice: entry => stopped.push(entry.seq) });
  advance(120001);
  const findings = await monitor.sweep();
  assert.deepEqual(new Set(findings.map(a => a.kind)), new Set(["dropped_callback", "idle_accepted_stall", "stuck_callback_or_notice", "unresolved_unknown_block", "group_all_idle_stalled"]));
  assert.deepEqual(observed, [accepted.seq]);
  assert.deepEqual(stopped, stuck.map(e => e.seq));
  assert.equal(store.getBySeq(source.seq).callbackDispatched, true);
  for (const item of alerted) {
    assert.equal(store.getBySeq(item.seq).requestId, item.requestId);
    assert.ok(item.since && item.actionHint);
  }
  const narrator = new LocalBoardNarrator(store, monitor);
  narrator.write();
  const snapshot = JSON.parse(fs.readFileSync(narrator.file));
  const stalled = snapshot.groups.find(group => group.taskGroupId === inGroup.taskGroupId);
  assert.equal(stalled.state, "stalled");
  assert.equal(stalled.workstreams.find(w => w.seq === queued.seq).status, "queued");
  assert.equal(snapshot.attention[0].seq, paused.seq);
  assert.deepEqual([...new Set(snapshot.attention.map(a => a.severity))], ["decision", "failure", "unknown", "stuck", "fyi"]);
  store.resolveUnknown(unknown.requestId);
  store.closeGroup(source.taskGroupId, { note: "recovered" });
  store.closeGroup(inGroup.taskGroupId, { note: "inspected" });
  assert.deepEqual(await monitor.sweep(), []);
  assert.equal(narrator.overview().summary.openGroups, 0);
  assert.equal(narrator.overview({ includeDone: true }).groups[0].state, "done");
});

test("an open task reports a queue held by a separately closed group", async t => {
  const { store, send, advance } = fixture(t);
  const blocker = send("same");
  store.markTerminal(blocker.seq, { status: "unknown", deliveryState: "unknown" });
  store.closeGroup(blocker.taskGroupId);
  const waiting = send("same");
  advance(60000);
  const monitor = new LocalBoardMonitor({ store });
  const [alert] = await monitor.sweep();
  assert.equal(alert.taskGroupId, waiting.taskGroupId);
  assert.equal(alert.blockingRequestId, blocker.requestId);
  assert.equal(alert.blockedByUnknownSeq, blocker.seq);
  const narrator = new LocalBoardNarrator(store, monitor);
  assert.equal(narrator.overview().attention[0].seq, waiting.seq);
  store.resolveUnknown(blocker.requestId);
  assert.deepEqual(narrator.overview().attention, []);
});

test("cooldown, alert cap, new sequences and resolution control repeat alerts", async t => {
  const { store, send, advance } = fixture(t);
  const group = send("owner");
  store.markTerminal(group.seq, { status: "completed" });
  const callback = send("offline", { kind: "callback", taskGroupId: group.taskGroupId });
  const calls = [];
  let state = "stopped";
  const monitor = new LocalBoardMonitor({ store, probe: () => ({ state }), onStuckNotice: e => calls.push(e.seq),
    stuckAlertMs: 50, alertCooldownMs: 100, maxAlertsPerStall: 3 });
  await monitor.sweep();
  advance(50);
  await monitor.sweep();
  await monitor.sweep();
  assert.deepEqual(calls, [callback.seq]);
  for (let i = 0; i < 4; i++) { advance(101); await monitor.sweep(); }
  assert.equal(calls.length, 3);
  send("sibling", { taskGroupId: group.taskGroupId });
  await monitor.sweep();
  assert.equal(calls.length, 4);
  state = "waiting";
  await monitor.sweep();
  state = "stopped";
  await monitor.sweep();
  assert.equal(calls.length, 5);
});

test("Antigravity exposes native progress and settles inconclusive observations as known sends", async () => {
  let replyObservation = { status: "pending", progress: { lastStepIndex: 4, lastStepType: 101 } };
  const adapter = createAntigravityDesktopAdapter({}, { callDesktop: async () => ({ status: "accepted", replyObservation }) });
  const entry = { requestId: randomUUID() };
  assert.deepEqual(await adapter.observeCompletion(entry), { status: "running", progress: replyObservation.progress });
  for (const status of ["ambiguous", "unavailable"]) {
    replyObservation = { status, code: "OBSERVATION_TEST" };
    const result = await adapter.observeCompletion(entry);
    assert.equal(result.status, "unknown");
    assert.equal(result.deliveryState, "sent");
    assert.equal(result.diagnostic.code, "OBSERVATION_TEST");
  }
});

test("unconfirmed Antigravity sends still hold the queue if the transcript is unavailable or ambiguous", async t => {
  const { store, send, dir } = fixture(t);
  for (const status of ["unavailable", "ambiguous"]) {
    const target = { agentId: "antigravity-desktop", sessionId: status, cwd: dir };
    const entry = send(status, { target });
    store.beginDispatch(entry.seq);
    store.markAccepted(entry.seq);
    const next = send(status, { target });
    const adapter = createAntigravityDesktopAdapter({}, { callDesktop: async () => ({
      status: "unknown", diagnostic: { code: "ANTIGRAVITY_WORKER_UNAVAILABLE" }, replyObservation: { status },
    }) });
    const result = await adapter.observeCompletion(entry);
    assert.equal(result.deliveryState, "unknown");
    assert.equal(result.diagnostic.code, "ANTIGRAVITY_WORKER_UNAVAILABLE");
    store.markTerminal(entry.seq, result);
    assert.equal(store.nextDrainable(entry.sessionKey), null);
    store.resolveUnknown(entry.requestId);
    assert.equal(store.nextDrainable(entry.sessionKey).seq, next.seq);
    store.cancel(next.requestId);
  }
});

test("a running built-in worker does not stall just because the queue has capacity", async t => {
  const { store, send, dir, advance } = fixture(t);
  const target = { agentId: "codex", cwd: dir };
  const entry = send("worker", { target });
  store.beginDispatch(entry.seq);
  store.markAccepted(entry.seq, { workerRequestId: entry.requestId });
  const job = { status: "running" };
  const backgroundRelay = { accepting: true, jobs: new Map([[entry.requestId, job]]) };
  const adapter = createBuiltinCliAdapter(target, { backgroundRelay });
  const registry = { reloadIfChanged: () => ({}), get: () => ({ status: "active", adapter }) };
  const dispatcher = new LocalBoardDispatcher({ store, registry });
  t.after(() => dispatcher.stop());
  send("other", { taskGroupId: entry.taskGroupId, pauseCode: "AGENT_DISABLED" });
  advance(130000);
  assert.equal((await adapter.probeSessionState(target)).state, "waiting");
  assert.deepEqual(await dispatcher.sweep(), []);
  job.status = "completed";
  await dispatcher.tick();
  assert.equal(store.getBySeq(entry.seq).status, "completed");
});

test("native approval appears in the overview until the accepted turn resumes or ends", async t => {
  const { store, send } = fixture(t);
  const entry = send("approval");
  store.beginDispatch(entry.seq);
  store.markAccepted(entry.seq, { previousTurnId: "old" });
  let state = "waitingOnApproval";
  const adapter = createCodexDesktopAdapter({}, { relay: { requestDesktop: async () => {
    if (state === "unavailable") throw new Error("read failed");
    return { result: { thread: { status: { type: state } }, turns: [{ id: "current", status: "inProgress" }] } };
  } } });
  const registry = { reloadIfChanged: () => ({}), get: () => ({ status: "active", adapter }) };
  const dispatcher = new LocalBoardDispatcher({ store, registry });
  t.after(() => dispatcher.stop());
  const snapshot = () => JSON.parse(fs.readFileSync(dispatcher.narrator.file));
  for (state of ["waitingOnApproval", "unavailable", "active", "waitingOnUserInput", "idle"]) {
    await dispatcher.tick();
    const overview = snapshot();
    const waiting = !["active", "idle"].includes(state);
    assert.equal(overview.groups[0].participants[entry.sessionKey].state, waiting ? "paused" : state === "active" ? "working" : "waiting");
    assert.deepEqual(overview.attention.map(item => item.severity), waiting ? ["decision"] : []);
    assert.equal(store.getBySeq(entry.seq).status, state === "idle" ? "completed" : "accepted");
  }
});

test("running observer progress reaches a participant and the read-only terminal status", async t => {
  const { dir, store, send, advance } = fixture(t);
  const entry = send("active");
  store.beginDispatch(entry.seq);
  store.markAccepted(entry.seq);
  const adapter = { probeSessionState: () => ({ state: "waiting" }), observeCompletion: () => ({
    status: "running", progress: { phase: "tests", summary: "Running integration tests", lastActivityAt: store.now() },
  }) };
  const registry = { reloadIfChanged: () => ({}), get: () => ({ status: "active", adapter }) };
  const dispatcher = new LocalBoardDispatcher({ store, registry });
  t.after(() => dispatcher.stop());
  advance(40000);
  await dispatcher.tick();
  const alerts = await dispatcher.sweep();
  assert.ok(!alerts.some(a => a.kind === "idle_accepted_stall"));
  const snapshot = JSON.parse(fs.readFileSync(dispatcher.narrator.file));
  const member = snapshot.groups[0].participants[entry.sessionKey];
  assert.equal(member.now, "Running integration tests");
  assert.equal(member.lastActivityAt, store.now());
  const cli = fileURLToPath(new URL("../scripts/setup.mjs", import.meta.url));
  const status = execFileSync(process.execPath, [cli, "status"], { env: { ...process.env, AGENT_RELAY_DIRECTORY: dir }, encoding: "utf8" });
  assert.match(status, /1 open groups.*1 active tasks/);
  assert.match(status, /Running integration tests/);
});

test("an oversized overview replaces the old CLI snapshot with current counts and a bounded preview", t => {
  const { dir, store, send, advance } = fixture(t);
  const first = send("worker", { prompt: "任".repeat(160) });
  const narrator = new LocalBoardNarrator(store, new LocalBoardMonitor({ store }));
  narrator.write();
  advance(10000);
  // Populate only the projection inputs to avoid thousands of fsyncs.
  const group = store.groups.get(first.taskGroupId);
  for (let seq = 1; seq <= store.maxEntries; seq++) {
    const taskGroupId = seq === 1 ? first.taskGroupId : randomUUID();
    store.groups.set(taskGroupId, { ...group, taskGroupId });
    store.entries.set(seq, { ...first, seq, taskGroupId, requestId: taskGroupId, status: "failed",
      diagnostic: { reason: "错".repeat(240) } });
  }
  store.nextSeq = store.maxEntries + 1;
  narrator.write();
  const snapshot = JSON.parse(fs.readFileSync(narrator.file));
  assert.equal(snapshot.truncated, true);
  assert.equal(snapshot.updatedAt, store.now());
  assert.equal(snapshot.summary.attentionCount, store.maxEntries);
  assert.equal(snapshot.groups.length, 10);
  assert.equal(snapshot.attention.length, 10);
  const cli = fileURLToPath(new URL("../scripts/setup.mjs", import.meta.url));
  const status = execFileSync(process.execPath, [cli, "status"], { env: { ...process.env, AGENT_RELAY_DIRECTORY: dir }, encoding: "utf8" });
  assert.match(status, /2048 open groups.*2048 attention/);
  assert.match(status, /get_board_overview/);
});

test("pruning removes closed groups once all of their entries are pruned", t => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "board-prune-"));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const store = new LocalBoardStore({ root: path.join(dir, "board"), maxEntries: 10 });
  store.initialize();
  const target = { agentId: "codex-desktop", sessionId: "worker", cwd: dir };
  const doneEntry = store.enqueue({ requestId: randomUUID(), target, prompt: "done group" }).entry;
  store.markTerminal(doneEntry.seq, { status: "completed", output: "ok" });
  store.closeGroup(doneEntry.taskGroupId, { note: "all done" });
  const openEntry = store.enqueue({ requestId: randomUUID(), target, prompt: "open group" }).entry;
  store.markTerminal(openEntry.seq, { status: "completed", output: "ok" });
  for (let i = 0; i < 10; i++) {
    const filler = store.enqueue({ requestId: randomUUID(), target, prompt: `filler ${i}` }).entry;
    store.markTerminal(filler.seq, { status: "completed", output: "ok" });
  }
  assert.equal(store.groups.has(doneEntry.taskGroupId), false);
  assert.equal(store.groups.has(openEntry.taskGroupId), true);
});
