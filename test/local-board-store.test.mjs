import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { LocalBoardStore, deterministicCallbackId, sessionKeyFor } from "../src/local-board-store.mjs";

function makeTempDir(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "local-board-store-"));
  fs.chmodSync(dir, 0o700);
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  return dir;
}

test("FIFO ordering, requestId idempotency, conflict rejection, and lastDeliveredSeq", (t) => {
  const dir = makeTempDir(t);
  const store = new LocalBoardStore({ root: path.join(dir, "board") });
  store.initialize();

  const target = { agentId: "claude-desktop", sessionId: "sess-1", cwd: dir };
  const replyTo = { agentId: "antigravity-desktop", sessionId: "conv-1", cwd: dir };
  const req1 = randomUUID();
  const req2 = randomUUID();

  const first = store.enqueue({ requestId: req1, target, replyTo, prompt: "first task" });
  assert.equal(first.duplicate, false);
  assert.equal(first.entry.seq, 1);
  assert.equal(first.entry.status, "queued");
  assert.equal(first.entry.taskGroupId, req1);

  const dup = store.enqueue({ requestId: req1, target, replyTo, prompt: "first task" });
  assert.equal(dup.duplicate, true);
  assert.equal(dup.entry.seq, 1);

  assert.throws(
    () => store.enqueue({ requestId: req1, target, replyTo, prompt: "tampered prompt" }),
    (err) => err.code === "BOARD_REQUEST_CONFLICT" && err.deliveryState === "not_sent",
  );

  store.enqueue({ requestId: req2, target, replyTo, taskGroupId: req1, prompt: "second task" });
  const key = sessionKeyFor(target);
  assert.equal(store.nextDrainable(key).requestId, req1);

  store.beginDispatch(1);
  store.markAccepted(1, { msgId: "msg-1" });
  assert.equal(store.nextDrainable(key).requestId, req2);

  const sessions = store.listSessions();
  assert.equal(sessions.length, 1);
  assert.equal(sessions[0].lastDeliveredSeq, 1);
  assert.equal(sessions[0].lastEnqueuedSeq, 2);
});

test("crash while dispatching recovers to unknown and blocks head-of-line until resolved", (t) => {
  const dir = makeTempDir(t);
  const boardRoot = path.join(dir, "board");
  const target = { agentId: "codex-desktop", sessionId: "thread-1", cwd: dir };
  const key = sessionKeyFor(target);

  const store1 = new LocalBoardStore({ root: boardRoot });
  store1.initialize();
  const req1 = randomUUID();
  const req2 = randomUUID();
  store1.enqueue({ requestId: req1, target, prompt: "in-flight task" });
  store1.enqueue({ requestId: req2, target, prompt: "following task" });
  store1.beginDispatch(1);

  // Simulate daemon crash and restart
  const store2 = new LocalBoardStore({ root: boardRoot });
  store2.initialize();
  const recovered = store2.getByRequestId(req1);
  assert.equal(recovered.status, "unknown");
  assert.equal(recovered.deliveryState, "unknown");
  assert.equal(recovered.diagnostic.code, "BOARD_DISPATCH_INTERRUPTED");
  assert.equal(store2.nextDrainable(key), null);

  // Resolve unknown -> head-of-line unblocks for req2
  store2.resolveUnknown(req1, { resolution: "verified_done", note: "Checked desktop thread manually" });
  assert.equal(store2.nextDrainable(key).requestId, req2);
});

test("callbacks are deterministic, hop-bounded, and preserve orphaned targets", (t) => {
  const dir = makeTempDir(t);
  const store = new LocalBoardStore({ root: path.join(dir, "board") });
  store.initialize();

  const req = randomUUID();
  const { entry } = store.enqueue({
    requestId: req,
    target: { agentId: "claude-desktop", sessionId: "s-target", cwd: dir },
    replyTo: { agentId: "antigravity-desktop", sessionId: "s-origin", cwd: dir },
    prompt: "analyze logs",
  });
  store.beginDispatch(entry.seq);
  const completed = store.markTerminal(entry.seq, { status: "completed", deliveryState: "sent", output: "Found root cause" });

  const cb1 = store.enqueueCallback(completed, { status: "completed", output: "Found root cause", orphaned: true });
  const cb2 = store.enqueueCallback(completed, { status: "completed", output: "Found root cause", orphaned: true });
  assert.equal(cb1.requestId, deterministicCallbackId(req, "completed"));
  assert.equal(cb1.requestId, cb2.requestId);
  assert.equal(cb1.notifyOnFinish, false);
  assert.equal(cb1.hopCount, 0);
  assert.equal(cb1.status, "paused");
  assert.equal(cb1.pauseCode, "ORPHANED_REPLY_TARGET");
  assert.match(cb1.prompt, /Found root cause/);
  const long = store.enqueueCallback(completed, { status: "paused", noticeKind: "permission_required",
    output: "start" + "x".repeat(9000) + "tail conclusion" });
  assert.match(long.prompt, /startx{5495}\n\[truncated; use read_board_delivery/);
  assert.ok(long.prompt.endsWith("tail conclusion"));

  // Deduplicated notice callback
  const n1 = store.enqueueCallback(completed, { status: "paused", noticeKind: "needs_attention", diagnostic: { code: "WAITING_ON_APPROVAL", reason: "Approve tool" } });
  const n2 = store.enqueueCallback(completed, { status: "paused", noticeKind: "needs_attention", diagnostic: { code: "WAITING_ON_APPROVAL", reason: "Approve tool" } });
  assert.ok(n1);
  assert.equal(n2, null);

  // Hop limit enforcement
  assert.throws(
    () => store.enqueue({ requestId: randomUUID(), target: { agentId: "claude-desktop", sessionId: "s-target", cwd: dir }, prompt: "loop", hopCount: 5 }),
    (err) => err.code === "BOARD_HOP_LIMIT_EXCEEDED",
  );
});

test("pauseQueuedForAgent, resumePausedForAgent, cancel, and sweepExpired", (t) => {
  const dir = makeTempDir(t);
  let clockMs = 1_000_000;
  const store = new LocalBoardStore({
    root: path.join(dir, "board"),
    nowMs: () => clockMs,
    now: () => new Date(clockMs).toISOString(),
    defaultTtlMs: 10_000,
    dispatchLeaseMs: 5_000,
  });
  store.initialize();

  const reqA = randomUUID();
  const reqB = randomUUID();
  const reqC = randomUUID();
  store.enqueue({ requestId: reqA, target: { agentId: "gemini-cli", cwd: dir }, prompt: "A" });
  store.enqueue({ requestId: reqB, target: { agentId: "gemini-cli", cwd: dir }, prompt: "B" });
  store.enqueue({ requestId: reqC, target: { agentId: "codex-desktop", sessionId: "t-1", cwd: dir }, prompt: "C" });

  assert.equal(store.pauseQueuedForAgent("gemini-cli", "AGENT_DEREGISTERED", "Removed"), 2);
  assert.equal(store.getByRequestId(reqA).status, "paused");
  assert.equal(store.cancel(reqB).status, "cancelled");
  assert.equal(store.resumePausedForAgent("gemini-cli"), 1);
  assert.equal(store.getByRequestId(reqA).status, "queued");

  // Dispatch C and advance past lease timeout
  store.beginDispatch(3);
  clockMs += 6_000;
  const sweep1 = store.sweepExpired();
  assert.equal(sweep1.timedOutDispatches.length, 1);
  assert.equal(sweep1.timedOutDispatches[0].status, "unknown");

  // Advance past TTL for A
  clockMs += 6_000;
  const sweep2 = store.sweepExpired();
  assert.equal(sweep2.expiredCount, 1);
  assert.equal(store.getByRequestId(reqA).status, "expired");
});

test("full board prunes finished entries, finished outcomes are immutable, and restart survives a corrupt entry", (t) => {
  const dir = makeTempDir(t);
  const root = path.join(dir, "board");
  const store = new LocalBoardStore({ root, maxEntries: 10 });
  store.initialize();
  const target = { agentId: "codex-desktop", sessionId: "t", cwd: dir };
  for (let i = 0; i < 10; i++) {
    const { entry } = store.enqueue({ requestId: randomUUID(), target, prompt: `p${i}` });
    store.beginDispatch(entry.seq);
    store.markTerminal(entry.seq, { status: "completed", deliveryState: "sent", output: "ok" });
  }
  assert.throws(() => store.markTerminal(1, { status: "unknown" }), (err) => err.code === "BOARD_STATE_CONFLICT");
  assert.equal(store.getBySeq(1).status, "completed");

  // Previously the 2049th entry failed forever with BOARD_STORAGE_LIMIT.
  const { entry: eleventh } = store.enqueue({ requestId: randomUUID(), target, prompt: "p10" });
  assert.equal(eleventh.seq, 11);
  assert.ok(store.entries.size <= 10);
  assert.equal(store.getBySeq(1), null);
  const state = JSON.parse(fs.readFileSync(path.join(root, "state.json"), "utf8"));
  assert.equal(state.requestIndex, undefined);

  fs.writeFileSync(path.join(root, "entries", "11.json"), "{not json");
  const restarted = new LocalBoardStore({ root, maxEntries: 10 });
  restarted.initialize();
  assert.deepEqual(restarted.quarantined, ["11.json"]);
  assert.ok(fs.existsSync(path.join(root, "entries", "11.json.corrupt")));
  assert.equal(restarted.nextSeq, 12);
  assert.equal(restarted.listSessions()[0].lastAckedSeq, 10);
});

test("unreferenced open groups stay bounded across pruning and restart", t => {
  const dir = makeTempDir(t);
  const options = { root: path.join(dir, "board"), maxEntries: 10 };
  const store = new LocalBoardStore(options);
  store.initialize();
  const target = { agentId: "codex", cwd: dir };
  const queued = store.enqueue({ requestId: randomUUID(), target, prompt: "still pending" }).entry;
  for (let i = 0; i < 25; i++) {
    const { entry } = store.enqueue({ requestId: randomUUID(), target, prompt: String(i) });
    store.markTerminal(entry.seq, { status: "completed" });
  }
  assert.ok(store.groups.size <= 11);
  assert.ok(store.groups.has(queued.taskGroupId));
  const state = JSON.parse(fs.readFileSync(store.stateFile));
  for (let i = 0; i < 20; i++) {
    const taskGroupId = randomUUID();
    state.groups[taskGroupId] = { taskGroupId, status: "open", goal: "old", updatedAt: "2020-01-01T00:00:00.000Z" };
  }
  fs.writeFileSync(store.stateFile, JSON.stringify(state));
  const restarted = new LocalBoardStore(options);
  restarted.initialize();
  assert.deepEqual(restarted.listGroups(), store.listGroups());
  for (const entry of restarted.entries.values()) assert.ok(restarted.groups.has(entry.taskGroupId));
});

test("a full metadata file cannot leave a runnable receipt after a rejected enqueue", t => {
  const dir = makeTempDir(t);
  const root = path.join(dir, "board");
  const store = new LocalBoardStore({ root });
  store.initialize();
  const target = { agentId: "codex", cwd: dir };
  const first = store.enqueue({ requestId: randomUUID(), target, prompt: "first" }).entry;
  const state = JSON.parse(fs.readFileSync(store.stateFile));
  // Simulate a board near the relay's 4 MiB limit without creating thousands of files.
  const padding = 4 * 1024 * 1024 - Buffer.byteLength(JSON.stringify(state, null, 2)) - 256;
  state.sessions[first.sessionKey].cwd += "x".repeat(padding);
  fs.writeFileSync(store.stateFile, JSON.stringify(state));
  store.initialize();
  const requestId = randomUUID();
  assert.throws(() => store.enqueue({ requestId, target, prompt: "中".repeat(160) }), { code: "WORKER_STORAGE_LIMIT" });
  assert.equal(store.getByRequestId(requestId), null);
  assert.equal(store.nextSeq, 2);
  assert.deepEqual(fs.readdirSync(store.entriesDir), ["1.json"]);
  store.initialize();
  assert.equal(store.getByRequestId(requestId), null);
  assert.equal(store.nextSeq, 2);
});

test("expired, paused and never-observed entries owe callbacks; in-flight dispatches are not lease-swept", (t) => {
  const dir = makeTempDir(t);
  let clockMs = 1_000_000;
  const store = new LocalBoardStore({ root: path.join(dir, "board"), nowMs: () => clockMs, now: () => new Date(clockMs).toISOString(), defaultTtlMs: 10_000, dispatchLeaseMs: 1_000 });
  store.initialize();
  const replyTo = { agentId: "antigravity-desktop", sessionId: "origin", cwd: dir };
  const add = (sessionId) => store.enqueue({ requestId: randomUUID(), target: { agentId: "codex-desktop", sessionId, cwd: dir }, replyTo, prompt: sessionId }).entry;
  const asked = add("asks-permission");
  const queued = add("never-ready");
  const silent = add("never-observed");
  const running = add("long-dispatch");

  store.beginDispatch(asked.seq);
  store.markAccepted(asked.seq);
  store.markPaused(asked.seq, { output: "[NEED_HUMAN] approve?" });
  assert.equal(store.listSessions().find(s => s.sessionKey === asked.sessionKey).sessionState, "paused");
  assert.equal(store.getBySeq(asked.seq).deliveryState, "sent");
  assert.deepEqual([...store.pendingNotifications()].map(item => item.payload.noticeKind), ["permission_required"]);

  store.beginDispatch(silent.seq);
  store.markAccepted(silent.seq);
  store.beginDispatch(running.seq);
  clockMs += 11_000;
  const swept = store.sweepExpired(new Set([running.seq]));
  assert.equal(swept.expiredCount, 2);
  assert.equal(store.getBySeq(running.seq).status, "dispatching");
  assert.equal(store.getBySeq(queued.seq).diagnostic.code, "BOARD_TTL_EXPIRED");
  assert.equal(store.getBySeq(asked.seq).diagnostic.code, "BOARD_PAUSE_EXPIRED");
  assert.equal(store.getBySeq(asked.seq).deliveryState, "sent");
  assert.equal(store.getBySeq(silent.seq).status, "unknown");
  assert.equal(store.getBySeq(silent.seq).diagnostic.code, "BOARD_OBSERVATION_EXPIRED");

  const owed = [...store.pendingNotifications()];
  assert.deepEqual(owed.map(item => item.payload.status).sort(), ["expired", "expired", "unknown"]);
  for (const { entry, payload } of owed) store.enqueueCallback(entry.seq, payload);
  assert.equal([...store.pendingNotifications()].length, 0);
  assert.match(store.getByRequestId(deterministicCallbackId(queued.requestId, "expired")).prompt, /NOT delivered/);
});

test("a torn state.json is rebuilt from entries instead of stopping the relay", (t) => {
  const dir = makeTempDir(t);
  const root = path.join(dir, "board");
  const store = new LocalBoardStore({ root });
  store.initialize();
  const id = randomUUID();
  store.enqueue({ requestId: id, target: { agentId: "codex-desktop", sessionId: "t", cwd: dir }, prompt: "x" });
  fs.writeFileSync(path.join(root, "state.json"), "{\"schemaVer", { mode: 0o600 });
  const reopened = new LocalBoardStore({ root });
  reopened.initialize();
  assert.equal(reopened.getByRequestId(id).status, "queued");
  assert.equal(reopened.nextSeq, 2);
  assert.deepEqual(reopened.quarantined, ["state.json"]);
  assert.ok(fs.existsSync(path.join(root, "state.json.corrupt")));
  fs.writeFileSync(path.join(root, "state.json"), JSON.stringify({ schemaVersion: 9, nextSeq: 1 }), { mode: 0o600 });
  assert.throws(() => new LocalBoardStore({ root }).initialize(), { code: "BOARD_STATE_INVALID" });
});

test("only unknowns with uncertain delivery hold the session, before and after restart", (t) => {
  const dir = makeTempDir(t);
  const root = path.join(dir, "board");
  const store = new LocalBoardStore({ root });
  store.initialize();
  const add = (sessionId) => store.enqueue({ requestId: randomUUID(), target: { agentId: "codex-desktop", sessionId, cwd: dir }, prompt: sessionId }).entry;
  const lost = add("result-lost");
  const uncertain = add("delivery-uncertain");
  store.beginDispatch(lost.seq);
  store.markAccepted(lost.seq);
  store.markTerminal(lost.seq, { status: "unknown", deliveryState: "sent", diagnostic: { code: "CLAUDE_RECEIPT_LOST" } });
  store.beginDispatch(uncertain.seq);
  store.markTerminal(uncertain.seq, { status: "unknown", deliveryState: "unknown" });
  const blocked = (s) => s.listSessions().find(x => x.sessionKey === lost.sessionKey).blockedByUnknownSeq;
  const held = (s) => s.listSessions().find(x => x.sessionKey === uncertain.sessionKey).blockedByUnknownSeq;
  assert.equal(blocked(store), null);
  assert.equal(held(store), uncertain.seq);
  const reopened = new LocalBoardStore({ root });
  reopened.initialize();
  assert.equal(blocked(reopened), null);
  assert.equal(held(reopened), uncertain.seq);
});

test("task chains sharing a taskGroupId increment hopCount and reject unbounded agent ping-pong", (t) => {
  const dir = makeTempDir(t);
  const root = path.join(dir, "board");
  const store = new LocalBoardStore({ root });
  store.initialize();
  const groupId = randomUUID();
  let last;
  for (let i = 0; i <= 4; i++) {
    last = store.enqueue({
      replyTo: { agentId: "codex-desktop", sessionId: String(i % 2), cwd: dir },
      requestId: randomUUID(),
      taskGroupId: groupId,
      target: { agentId: "codex-desktop", sessionId: String((i + 1) % 2), cwd: dir },
      prompt: `hop ${i}`,
    }).entry;
    assert.equal(last.hopCount, i);
  }
  store.markTerminal(last.seq, { status: "completed" });
  const [{ entry, payload }] = [...store.pendingNotifications()];
  assert.equal(store.enqueueCallback(entry, payload).hopCount, 4);
  assert.throws(() => store.enqueue({
    replyTo: last.target,
    requestId: randomUUID(),
    taskGroupId: groupId,
    target: { agentId: "codex-desktop", sessionId: "t-5", cwd: dir },
    prompt: "hop 5",
  }), { code: "BOARD_HOP_LIMIT_EXCEEDED" });
});

test("newer entry schemaVersion > 1 files are preserved untouched instead of quarantined as corrupt on downgrade", (t) => {
  const dir = makeTempDir(t);
  const root = path.join(dir, "board");
  const store = new LocalBoardStore({ root });
  store.initialize();
  const futureFile = path.join(root, "entries", "99.json");
  const futurePayload = JSON.stringify({
    schemaVersion: 2,
    seq: 99,
    requestId: randomUUID(),
    sessionKey: "local:local:codex-desktop:t",
    target: { agentId: "codex-desktop", sessionId: "t", cwd: dir },
    status: "queued",
  });
  fs.writeFileSync(futureFile, futurePayload, { mode: 0o600 });
  const reopened = new LocalBoardStore({ root });
  reopened.initialize();
  assert.ok(fs.existsSync(futureFile));
  assert.equal(fs.existsSync(`${futureFile}.corrupt`), false);
  assert.deepEqual(reopened.skippedFutureEntries, ["99.json"]);
  assert.ok(reopened.nextSeq >= 100);
});

test("hub dispatches share a task budget but callbacks never increase delegation depth", t => {
  const dir = makeTempDir(t);
  const store = new LocalBoardStore({ root: path.join(dir, "board") });
  store.initialize();
  const taskGroupId = randomUUID();
  const replyTo = { agentId: "codex-desktop", sessionId: "coordinator", cwd: dir };
  const send = i => store.enqueue({ requestId: randomUUID(), taskGroupId, replyTo, prompt: String(i),
    target: { agentId: "claude-desktop", sessionId: String(i % 2), cwd: dir } }).entry;
  const finish = entry => {
    assert.equal(entry.hopCount, 0);
    store.markTerminal(entry.seq, { status: "completed" });
    assert.equal(store.enqueueCallback(entry, { status: "completed" }).hopCount, 0);
    assert.equal(store.getBySeq(entry.seq).callbackDispatched, true);
  };
  [send(0), send(1)].forEach(finish);
  for (let i = 2; i < 32; i++) finish(send(i));
  assert.throws(() => send(32), { code: "BOARD_GROUP_TASK_LIMIT_EXCEEDED" });
});
