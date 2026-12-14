import { BOARD_TERMINAL_STATUSES, deterministicCallbackId } from "./local-board-store.mjs";

const ACTIONS = {
  dropped_callback: "Read the source delivery and check the return entry before sending anything.",
  idle_accepted_stall: "Inspect the target conversation and the original delivery receipt.",
  stuck_callback_or_notice: "Reopen the target session to receive the queued result.",
  unresolved_unknown_block: "Inspect the destination, then use resolve_board_unknown on the blocking receipt.",
  group_all_idle_stalled: "Inspect the queued or paused work and supply the required decision or reopen the target.",
};

export class LocalBoardMonitor {
  constructor({ store, probe, observe, recover, onAlert, onStuckNotice, idleAcceptedGraceMs = 30000,
    stuckAlertMs = 30000, unknownAlertMs = 60000, groupStallMs = 120000, alertCooldownMs = 600000, maxAlertsPerStall = 3 }) {
    Object.assign(this, { store, probe, observe, recover, onAlert, onStuckNotice, idleAcceptedGraceMs, stuckAlertMs, unknownAlertMs,
      groupStallMs, alertCooldownMs, maxAlertsPerStall });
    this.history = new Map();
    this.findings = [];
  }

  sweep() {
    this.pending ??= this.#audit().finally(() => { this.pending = null; });
    return this.pending;
  }

  async #audit() {
    const { store } = this;
    const now = store.nowMs();
    const findings = [];
    const seen = new Set();
    const probes = new Map();
    const probeEntry = entry => {
      // Stateless CLI jobs share an admission queue but have independent execution states.
      const key = entry.adapterReceipt?.workerRequestId ?? entry.sessionKey;
      if (!probes.has(key)) {
        probes.set(key, Promise.resolve().then(() => this.probe?.(entry.target, entry.adapterReceipt)).catch(() => null));
      }
      return probes.get(key);
    };
    const byGroup = Map.groupBy(store.entries.values(), entry => entry.taskGroupId);
    for (const [groupId, entries] of byGroup) {
      if (store.groups.get(groupId)?.status === "done") continue;
      const newestSeq = entries.at(-1).seq;
      const report = async (kind, entry, since, summary, probe, details = {}) => {
        if (store.groups.get(groupId)?.status === "done") return;
        const key = [groupId, kind, entry.seq].join("/");
        seen.add(key);
        const item = { severity: kind === "dropped_callback" ? "fyi" : "stuck", kind, taskGroupId: groupId, seq: entry.seq,
          requestId: entry.requestId, since, summary, actionHint: ACTIONS[kind], ...details };
        findings.push(item);
        let state = this.history.get(key);
        if (!state || state.newestSeq !== newestSeq) {
          state = { newestSeq, count: 0, last: -Infinity };
          this.history.set(key, state);
        }
        if (state.count >= this.maxAlertsPerStall || now - state.last < this.alertCooldownMs) return;
        state.count++;
        state.last = now;
        this.onAlert?.(item);
        if (kind === "stuck_callback_or_notice") {
          try { await this.onStuckNotice?.(entry, probe, item); } catch { /* The finding remains visible in the overview. */ }
        }
      };
      for (const entry of entries) {
        if (BOARD_TERMINAL_STATUSES.has(entry.status) && entry.notifyOnFinish && entry.replyTo && !entry.callbackDispatched
            && entry.status !== "cancelled" && !(entry.status === "expired" && entry.noticesSent?.includes("permission_required") && entry.deliveryState === "sent")
            && !store.requestIndex.has(deterministicCallbackId(entry.requestId, entry.status))) {
          const payload = { status: entry.status, output: entry.output, diagnostic: entry.diagnostic };
          const since = entry.updatedAt;
          let summary;
          try {
            if (this.recover) this.recover(entry, payload);
            else store.enqueueCallback(entry, payload);
            summary = "Missing callback recovered";
          } catch { summary = "Missing callback could not yet be queued"; }
          await report("dropped_callback", entry, since, summary);
        }
        if (entry.status === "accepted") {
          const progress = store.progress.get(entry.seq)?.lastActivityAt;
          const since = progress > entry.updatedAt ? progress : entry.updatedAt;
          if (now - Date.parse(since) < this.idleAcceptedGraceMs) continue;
          const probe = await probeEntry(entry);
          if (entry.status === "accepted" && ["waiting", "stopped"].includes(probe?.state)) {
            await this.observe?.(entry);
            if (entry.status === "accepted" && now - Date.parse(store.progress.get(entry.seq)?.lastActivityAt ?? since) >= this.idleAcceptedGraceMs) {
              await report("idle_accepted_stall", entry, since, "Accepted delivery has no recent progress on an idle target");
            }
          }
        }
        if (entry.status === "queued" && ["notice", "callback"].includes(entry.kind) && now - Date.parse(entry.createdAt) >= this.stuckAlertMs) {
          const probe = await probeEntry(entry);
          if (entry.status === "queued" && probe?.state === "stopped") await report("stuck_callback_or_notice", entry, entry.createdAt, "Return delivery is waiting for a stopped session", probe);
        }
        const blocker = store.entries.get(store.sessions.get(entry.sessionKey)?.blockedByUnknownSeq);
        if (blocker && (entry.seq === blocker.seq || (entry.status === "queued" && entry.taskGroupId !== blocker.taskGroupId))) {
          const since = entry.createdAt > blocker.updatedAt ? entry.createdAt : blocker.updatedAt;
          if (now - Date.parse(since) >= this.unknownAlertMs) {
            await report("unresolved_unknown_block", entry, since, "Session queue is blocked by uncertain delivery #" + blocker.seq,
              null, { blockedByUnknownSeq: blocker.seq, blockingRequestId: blocker.requestId });
          }
        }
      }
      const unresolved = entries.find(e => e.kind === "task" && ["paused", "queued"].includes(e.status));
      if (!unresolved || entries.some(e => e.status === "dispatching")) continue;
      const since = entries.reduce((latest, entry) => Math.max(latest, Date.parse(entry.updatedAt), Date.parse(store.progress.get(entry.seq)?.lastActivityAt) || 0), 0);
      if (now - since < this.groupStallMs) continue;
      let working = false;
      for (const entry of entries.filter(e => !BOARD_TERMINAL_STATUSES.has(e.status))) {
        if ((await probeEntry(entry))?.state === "working") { working = true; break; }
      }
      if (!working && ["paused", "queued"].includes(unresolved.status) && !entries.some(e => e.status === "dispatching")) {
        await report("group_all_idle_stalled", unresolved, new Date(since).toISOString(), "Group has unresolved work and no working target");
      }
    }
    for (const key of this.history.keys()) if (!seen.has(key)) this.history.delete(key);
    this.findings = findings;
    return findings;
  }
}
