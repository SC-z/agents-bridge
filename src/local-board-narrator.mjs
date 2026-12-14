import path from "node:path";
import { writeRelayJson } from "./background-relay-config.mjs";
import { sessionKeyFor } from "./local-board-store.mjs";

const RANK = ["decision", "failure", "unknown", "stuck", "fyi"];
const active = new Set(["queued", "dispatching", "accepted"]);

function awaitingApproval(entry, store) {
  const session = store.sessions.get(entry.sessionKey);
  return entry.status === "accepted" && session?.sessionState === "paused" && session.pauseCode === "WAITING_ON_APPROVAL";
}

function entryAttention(entry) {
  if (entry.status === "paused") return ["decision", entry.pauseReason || "Delivery is paused", "Inspect this delivery and supply the required decision."];
  if (["failed", "refused", "expired"].includes(entry.status)) return ["failure", entry.diagnostic?.reason || "Delivery " + entry.status, "Read the delivery diagnostic and inspect the target."];
  if (entry.status === "unknown" && !entry.resolution) return ["unknown", entry.diagnostic?.reason || "Delivery outcome is unknown", "Inspect the destination before resolving this receipt."];
  return null;
}

function currentFinding(item, store) {
  const entry = store.entries.get(item.seq);
  if (!entry || store.groups.get(item.taskGroupId)?.status === "done") return false;
  switch (item.kind) {
    case "idle_accepted_stall": return entry.status === "accepted" && !awaitingApproval(entry, store)
      && (store.progress.get(entry.seq)?.lastActivityAt ?? entry.updatedAt) <= item.since;
    case "stuck_callback_or_notice": return entry.status === "queued";
    case "unresolved_unknown_block": return store.sessions.get(entry.sessionKey)?.blockedByUnknownSeq === item.blockedByUnknownSeq && ["queued", "unknown"].includes(entry.status);
    case "group_all_idle_stalled": return ["queued", "paused"].includes(entry.status);
    default: return true;
  }
}

export class LocalBoardNarrator {
  constructor(store, monitor) {
    this.store = store;
    this.monitor = monitor;
    this.file = path.join(store.root, "overview.json");
  }

  overview({ taskGroupId, includeDone = false, maxGroups = Infinity } = {}) {
    const { store } = this;
    const grouped = Map.groupBy(store.entries.values(), entry => entry.taskGroupId);
    const attention = this.monitor.findings.filter(item => currentFinding(item, store));
    const groupAlerts = Map.groupBy(attention, item => item.taskGroupId);
    const groups = [];
    for (const group of store.groups.values()) {
      if ((taskGroupId && group.taskGroupId !== taskGroupId) || (!includeDone && group.status === "done")) continue;
      const entries = grouped.get(group.taskGroupId) ?? [];
      const counts = {};
      const participants = {};
      const workstreams = [];
      const issues = groupAlerts.get(group.taskGroupId) ?? [];
      const busy = new Set();
      for (const receipt of entries) {
        // Native approvals pause the live turn. Keep the durable receipt accepted for observation.
        const entry = awaitingApproval(receipt, store)
          ? { ...receipt, status: "paused", pauseReason: "Waiting for approval or input in the target session", updatedAt: store.sessions.get(receipt.sessionKey).updatedAt }
          : receipt;
        counts[entry.status] = (counts[entry.status] ?? 0) + 1;
        if (entry.kind === "task") workstreams.push({ seq: entry.seq, requestId: entry.requestId, agentId: entry.target.agentId,
          status: entry.status, summary: entry.prompt.slice(0, 120).replace(/\s+/g, " ") });
        if (entry.replyTo) {
          const key = sessionKeyFor(entry.replyTo);
          participants[key] ??= { agentId: entry.replyTo.agentId, sessionId: entry.replyTo.sessionId ?? null, state: "waiting",
            now: "Awaiting result", lastSeq: entry.seq, lastActivityAt: entry.createdAt };
        }
        const key = entry.sessionKey;
        const progress = entry.status === "accepted" ? store.progress.get(entry.seq) : null;
        const inFlight = receipt.status === "dispatching" || receipt.status === "accepted";
        if (inFlight) busy.add(key);
        if (inFlight || !busy.has(key)) {
          const state = entry.status === "paused" ? "paused" : inFlight ? "working" : store.sessions.get(key)?.sessionState ?? "waiting";
          const now = (entry.status === "paused" && entry.pauseReason) || progress?.summary || progress?.phase
            || (progress?.lastStepIndex != null ? "Step " + progress.lastStepIndex + " (" + progress.lastStepType + ")" : entry.kind + " " + entry.status);
          participants[key] = { agentId: entry.target.agentId, sessionId: entry.target.sessionId ?? null, state, now,
            lastSeq: entry.seq, lastActivityAt: progress?.lastActivityAt ?? entry.updatedAt };
        }
        const issue = group.status === "open" && entryAttention(entry);
        if (issue) issues.push({ severity: issue[0], kind: entry.status, taskGroupId: group.taskGroupId, seq: entry.seq, requestId: entry.requestId,
          since: entry.updatedAt, summary: issue[1].slice(0, 240), actionHint: issue[2] });
      }
      groupAlerts.set(group.taskGroupId, issues);
      const state = group.status === "done" ? "done" : issues.some(a => a.kind === "group_all_idle_stalled") ? "stalled"
        : issues.some(a => a.severity !== "fyi") ? "attention" : "active";
      groups.push({ ...group, state, asOfSeq: entries.at(-1)?.seq ?? 0, counts, participants, workstreams });
    }
    groups.sort((a, b) => b.asOfSeq - a.asOfSeq || a.taskGroupId.localeCompare(b.taskGroupId));
    const selected = groups.slice(0, maxGroups);
    const ranked = selected.flatMap(group => groupAlerts.get(group.taskGroupId)).sort((a, b) => RANK.indexOf(a.severity) - RANK.indexOf(b.severity) || a.seq - b.seq);
    const open = selected.filter(group => group.status === "open");
    return { schemaVersion: 1, asOfSeq: store.nextSeq - 1, updatedAt: store.now(), summary: { openGroups: open.length,
      activeTasks: open.reduce((n, group) => n + group.workstreams.filter(task => active.has(task.status)).length, 0), attentionCount: ranked.length },
      attention: ranked, groups: selected };
  }

  write() {
    const snapshot = this.overview({ includeDone: true });
    try {
      writeRelayJson(this.file, snapshot, { durable: false });
    } catch (error) {
      if (error.code !== "WORKER_STORAGE_LIMIT") throw error;
      // Keep the CLI current even when the expanded participation and alert data exceed the file limit.
      writeRelayJson(this.file, { ...snapshot, truncated: true, attention: snapshot.attention.slice(0, 10),
        groups: snapshot.groups.filter(group => group.status === "open").slice(0, 10) }, { durable: false });
    }
  }
}
