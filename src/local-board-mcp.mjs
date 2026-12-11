import fs from "node:fs";
import path from "node:path";
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import { z } from "zod";
import { resolveAntigravitySenderContext } from "./antigravity-sender-context.mjs";
import { callBackgroundRelay } from "./background-relay-client.mjs";
import { RELAY_UUID } from "./background-relay-config.mjs";
import { exitForVersionRequest } from "./cli-version.mjs";
import { isMainModule } from "./install-paths.mjs";
import { listClaudeSessions } from "./peer-protocol.mjs";
import { withBridgeDiagnostic } from "./recipient-preflight.mjs";

const VERSION = "2.7.4";

export const LOCAL_BOARD_TOOLS = Object.freeze([
  "list_local_agents",
  "reload_local_agents",
  "list_board_sessions",
  "send_board_task",
  "read_board_delivery",
  "list_board_entries",
  "resolve_board_unknown",
  "cancel_board_task",
  "get_board_overview",
  "close_board_group",
]);

const endpointSchema = z.object({
  agentId: z.string().min(1).max(64).describe("Agent that owns this endpoint."),
  sessionId: z.string().min(1).max(256).optional().describe("Exact native session identifier."),
  taskId: z.string().min(1).max(256).optional().describe("Stable Claude Desktop task identifier, when available."),
  cwd: z.string().min(1).describe("Absolute working directory of this endpoint."),
});

export function registerLocalBoardTools(register, { env = process.env, call = callBackgroundRelay, resolveOrigin = null } = {}) {
  const wrap = (name, title, description, inputSchema, readOnly, handler) =>
    register(
      name,
      {
        title,
        description,
        inputSchema,
        annotations: { readOnlyHint: readOnly, destructiveHint: !readOnly, idempotentHint: true, openWorldHint: !readOnly },
      },
      async (args, extra) => {
        try {
          const result = await handler(args, extra);
          const failed = result?.status === "failed" || result?.status === "unknown" || result?.status === "refused";
          const response = {
            ...(failed ? { isError: true } : {}),
            content: [{ type: "text", text: JSON.stringify(result, null, 2) }],
            structuredContent: result,
          };
          return failed
            ? withBridgeDiagnostic(
                response,
                { diagnostic: result.diagnostic, message: `Local board entry ended in status "${result.status}"` },
                { component: "local-board", operation: name, requestId: result.requestId, deliveryState: result.deliveryState },
              )
            : response;
        } catch (error) {
          return withBridgeDiagnostic({ isError: true, content: [] }, error, {
            component: "local-board",
            operation: name,
            requestId: args?.requestId,
            readOnly,
          });
        }
      },
    );

  wrap(
    "list_local_agents",
    "List registered local agents",
    "List all dynamically registered local Desktop and CLI agents from agents.json (zero account binding).",
    {},
    true,
    () => call("agents_list", {}, { env, timeoutMs: 10000 }),
  );

  wrap(
    "reload_local_agents",
    "Reload or resume local agents",
    "Hot-reload agents.json in memory without restarting the daemon, or resume a degraded agentId after subscription/quota recovery.",
    {
      resumeAgentId: z.string().min(1).max(64).optional().describe("Optional agentId to clear degraded state and resume paused queued tasks."),
    },
    false,
    (args) => {
      if (args.resumeAgentId) {
        return call("agents_resume", { agentId: args.resumeAgentId }, { env, timeoutMs: 10000 });
      }
      return call("agents_reload", {}, { env, timeoutMs: 10000 });
    },
  );

  wrap(
    "list_board_sessions",
    "List local sessions and board cursors",
    "Discover live or dormant sessions across registered local agents alongside per-session FIFO queue cursors.",
    {
      cwd: z.string().min(1).optional().describe("Absolute project path; includes registered worktrees of the same repository."),
      limit: z.number().int().min(1).max(1000).optional().describe("Maximum sessions and cursors per list (default 50)."),
      includeStopped: z.boolean().optional().describe("Include stopped sessions. Defaults to true when filtering by cwd."),
      authorizedOnly: z.boolean().optional().describe("Limit discovery to projects allowed by local policy (default true)."),
      agentId: z.string().min(1).max(64).optional().describe("Optional agentId filter."),
    },
    true,
    (args) => call("board_sessions", args, { env, timeoutMs: 15000 }),
  );

  wrap(
    "send_board_task",
    "Queue task on persistent local board",
    "Enqueue work to any local Desktop or CLI agent. Busy or dormant targets queue safely. For completion callbacks pass your own agentId, sessionId and cwd in replyTo when the caller cannot be inferred.",
    {
      agentId: z.string().min(1).max(64).describe("Target logical agentId (e.g. claude-desktop, codex-desktop, or custom CLI agent)."),
      sessionId: z.string().min(1).max(256).optional().describe("Exact target session/thread/conversation ID when addressing a stateful session."),
      taskId: z.string().min(1).max(256).optional().describe("Optional native taskId (e.g. Claude Desktop local_* taskId)."),
      cwd: z.string().min(1).describe("Absolute path to the authorized project directory."),
      prompt: z.string().min(1).max(262144).describe("Authorized task brief or follow-up prompt."),
      requestId: z.string().uuid().describe("Idempotent UUID generated once per independent task."),
      taskGroupId: z.string().uuid().optional().describe("Optional group UUID linking subtasks of the same collaborative job."),
      rootOrigin: endpointSchema.optional().describe("Optional original root coordinator endpoint."),
      replyTo: endpointSchema.optional().describe("Optional callback destination; auto-populated from caller context when omitted."),
      notifyOnFinish: z.boolean().optional().describe("Whether terminal completion/failure/approval notices push back to replyTo (default true)."),
      mode: z.enum(["queue"]).optional().describe("Delivery mode; only FIFO 'queue' is supported."),
    },
    false,
    async (args, extra) => {
      let origin = null;
      if (typeof resolveOrigin === "function") {
        try { origin = await resolveOrigin(extra, args); } catch {}
      }
      let replyTo = args.replyTo ?? origin ?? undefined;
      let callbackWarning = null;
      if (args.replyTo?.sessionId && args.notifyOnFinish !== false) {
        let sessionsRes = null;
        try { sessionsRes = await call("board_sessions", { agentId: args.replyTo.agentId, cwd: args.replyTo.cwd, authorizedOnly: false, limit: 200 }, { env, timeoutMs: 2000 }); } catch {}
        if (Array.isArray(sessionsRes?.sessions)) {
          const live = sessionsRes.sessions.filter(s => s && s.state !== "stopped");
          const exact = live.find(s => s.sessionId === args.replyTo.sessionId);
          const byTask = !exact && args.replyTo.taskId ? live.find(s => s.taskId === args.replyTo.taskId) : null;
          if (exact) {
            if (!args.replyTo.taskId && exact.taskId) replyTo = { ...args.replyTo, taskId: exact.taskId };
          } else if (byTask?.sessionId) {
            replyTo = { ...args.replyTo, sessionId: byTask.sessionId, taskId: byTask.taskId ?? args.replyTo.taskId };
            callbackWarning = `replyTo.sessionId was rotated/inactive; updated to current live session ${byTask.sessionId} via taskId.`;
          } else if (
            origin && origin.agentId === args.replyTo.agentId && origin.sessionId
            && ((origin.taskId && args.replyTo.taskId && origin.taskId === args.replyTo.taskId) || sameRealDir(origin.cwd, args.replyTo.cwd))
          ) {
            replyTo = origin;
            callbackWarning = `Explicit replyTo.sessionId (${args.replyTo.sessionId}) is not live; updated to current caller session ${origin.sessionId}.`;
          } else {
            callbackWarning = `Explicit replyTo.sessionId (${args.replyTo.sessionId}) is not currently active on ${args.replyTo.agentId}; callbacks may stay queued. Call list_board_sessions to confirm your current sessionId (and taskId for Claude Desktop) instead of creating hourly CronCreate timers.`;
          }
        }
      }
      const rootOrigin = args.rootOrigin ?? origin ?? replyTo ?? undefined;
      const res = await call(
        "board_send",
        {
          ...args,
          ...(replyTo ? { replyTo } : {}),
          ...(rootOrigin ? { rootOrigin } : {}),
        },
        { env, timeoutMs: 15000 },
      );
      if (args.notifyOnFinish !== false && !replyTo) {
        callbackWarning = "Caller session could not be auto-detected for replyTo, so notifyOnFinish was disabled. Read this task with read_board_delivery using its requestId. For future tasks, use list_board_sessions and pass replyTo with your own agentId, sessionId and cwd (plus taskId for Claude Desktop).";
      }
      if (callbackWarning && res && typeof res === "object") {
        return { ...res, callbackWarning };
      }
      return res;
    },
  );

  wrap(
    "read_board_delivery",
    "Read local board delivery or task group",
    "Read a board entry by requestId (optionally waiting up to waitSec) or inspect all entries in a taskGroupId.",
    {
      requestId: z.string().uuid().optional().describe("requestId returned by send_board_task."),
      taskGroupId: z.string().uuid().optional().describe("Task group UUID to list every entry of one collaborative job."),
      waitSec: z.number().int().min(0).max(60).optional().describe("Seconds to wait for a terminal status (requestId only, default 0)."),
    },
    true,
    (args) => call("board_read", args, { env, timeoutMs: ((args.waitSec ?? 0) + 10) * 1000 }),
  );

  wrap(
    "list_board_entries",
    "List local board entries",
    "List entries on the persistent local message board filtered by taskGroupId, sessionKey, agentId, or status.",
    {
      taskGroupId: z.string().uuid().optional().describe("Only entries of this task group."),
      sinceSeq: z.number().int().min(0).optional().describe("Return only entries whose sequence number is greater than this cursor."),
      compact: z.boolean().optional().describe("Return receipt identifiers and states without prompts, output or internal hashes."),
      sessionKey: z.string().min(1).optional().describe("Only entries queued for this board session key."),
      agentId: z.string().min(1).max(64).optional().describe("Only entries addressed to this agentId."),
      status: z.string().min(1).optional().describe("Only entries in this status (queued, accepted, completed, paused, ...)."),
      limit: z.number().int().min(1).max(200).optional().describe("Maximum number of newest entries to return (default 50)."),
    },
    true,
    (args) => call("board_list", args, { env, timeoutMs: 10000 }),
  );

  wrap(
    "get_board_overview", "Read local board overview",
    "Read deterministic group summaries, current participant progress and ranked items requiring attention.",
    {
      taskGroupId: z.string().uuid().optional().describe("Only show this task group."),
      includeDone: z.boolean().optional().describe("Include groups explicitly closed by the coordinator (default false)."),
      maxGroups: z.number().int().min(1).max(200).optional().describe("Maximum number of groups to show (default 50)."),
    }, true, args => call("board_overview", args, { env, timeoutMs: 10000 }),
  );
  wrap(
    "close_board_group", "Close local board group",
    "Mark a task group done and stop its stall alerts. Enqueuing another task in the group reopens it.",
    {
      taskGroupId: z.string().uuid().describe("Exact UUID of the task group to close."),
      note: z.string().max(1024).optional().describe("Optional short completion note to retain with the group."),
    }, false, args => call("board_close_group", args, { env, timeoutMs: 10000 }),
  );

  wrap(
    "resolve_board_unknown",
    "Resolve unknown-outcome board entry",
    "Clear a head-of-line unknown-outcome block on a session after you have inspected the destination session yourself (check read_board_delivery first). Only works on an entry whose status is unknown; anything else returns BOARD_STATE_CONFLICT. Records resolution and note on the entry; it does not resend or cancel the task.",
    {
      requestId: z.string().uuid().describe("requestId of the unknown-outcome entry."),
      resolution: z.string().min(1).max(128).optional().describe("Short outcome label recorded on the entry (default \"inspected\")."),
      note: z.string().max(1024).optional().describe("What the manual inspection of the destination found."),
    },
    false,
    (args) => call("board_resolve_unknown", args, { env, timeoutMs: 10000 }),
  );

  wrap(
    "cancel_board_task",
    "Cancel queued or paused board task",
    "Cancel a board entry that has not been dispatched yet (status queued or paused). Any other status returns BOARD_CANCEL_NOT_ALLOWED; this cannot stop work already delivered to the target. The entry ends with status cancelled and sends no completion callback to replyTo.",
    {
      requestId: z.string().uuid().describe("requestId of the queued or paused entry to cancel."),
    },
    false,
    (args) => call("board_cancel", args, { env, timeoutMs: 10000 }),
  );
}

function sameRealDir(left, right) {
  if (typeof left !== "string" || typeof right !== "string" || !left.trim() || !right.trim()) return false;
  try {
    const a = fs.realpathSync.native(left);
    const b = fs.realpathSync.native(right);
    return path.relative(a, b) === "";
  } catch {
    return path.resolve(left) === path.resolve(right);
  }
}

export async function defaultStandaloneOrigin(extra, args, env = process.env, {
  ppid = process.ppid,
  listClaudeSessionsFn = listClaudeSessions,
  callRelay = callBackgroundRelay,
} = {}) {
  const meta = extra?._meta;
  const hasAntigravityMeta = Object.keys(meta ?? {}).some(key => key.startsWith("antigravity.google/"));
  if (hasAntigravityMeta || env.AGENT_BRIDGE_CALLER_AGENT === "antigravity-desktop") {
    let identity = null;
    try {
      identity = await resolveAntigravitySenderContext(meta);
      if (identity?.status === "verified" && identity.id && identity.cwd) {
        return { agentId: "antigravity-desktop", sessionId: identity.id, cwd: identity.cwd };
      }
    } catch {}
    const metaConvId = typeof meta?.["antigravity.google/conversation_id"] === "string"
      ? meta["antigravity.google/conversation_id"].trim()
      : "";
    let fallbackCwd = typeof identity?.cwd === "string" && path.isAbsolute(identity.cwd) ? path.resolve(identity.cwd) : null;
    if (!fallbackCwd && RELAY_UUID.test(metaConvId)) {
      try {
        const res = await callRelay("board_sessions", { agentId: "antigravity-desktop", authorizedOnly: false, limit: 200 }, { env, timeoutMs: 2000 });
        const hit = (res?.sessions ?? []).find(s => s?.sessionId === metaConvId && s?.cwd && path.isAbsolute(s.cwd));
        if (hit) fallbackCwd = path.resolve(hit.cwd);
      } catch {}
    }
    if (!fallbackCwd && typeof args?.cwd === "string" && args.cwd.trim() && path.isAbsolute(args.cwd.trim())) {
      fallbackCwd = path.resolve(args.cwd.trim());
    }
    if (RELAY_UUID.test(metaConvId) && fallbackCwd) {
      return { agentId: "antigravity-desktop", sessionId: metaConvId, cwd: fallbackCwd };
    }
  }
  const claudeOrigin = (s, fallbackCwd) => ({
    agentId: env.AGENT_BRIDGE_CALLER_AGENT || "claude-desktop",
    sessionId: s.sessionId,
    ...(s.hostSessionId ? { taskId: s.hostSessionId } : {}),
    cwd: s.cwd || fallbackCwd,
  });
  if (env.CLAUDE_SESSION_ID && args?.cwd) {
    // args.cwd is the target's project; prefer the caller session's own cwd so the callback can find it.
    let own = null;
    try { own = (await listClaudeSessionsFn({ env }))?.find?.(s => s?.sessionId === env.CLAUDE_SESSION_ID); } catch {}
    return {
      agentId: env.AGENT_BRIDGE_CALLER_AGENT || "claude-desktop",
      sessionId: env.CLAUDE_SESSION_ID,
      ...(own?.hostSessionId ? { taskId: own.hostSessionId } : {}),
      cwd: own?.cwd || args.cwd,
    };
  }
  if (!env.AGENT_BRIDGE_CALLER_AGENT || env.AGENT_BRIDGE_CALLER_AGENT === "claude-desktop") {
    try {
      const sessions = await listClaudeSessionsFn({ env, includeActivity: true });
      const alive = Array.isArray(sessions) ? sessions.filter(s => s?.alive && s?.sessionId) : [];
      const byPpid = alive.find(s => Number.isSafeInteger(ppid) && ppid > 1 && s.pid === ppid);
      if (byPpid && (byPpid.cwd || args?.cwd)) {
        return claudeOrigin(byPpid, args?.cwd);
      }
      if (env.AGENT_BRIDGE_CALLER_AGENT === "claude-desktop") {
        let active = alive.filter(s =>
          typeof s.activity === "string" && s.activity && s.activity !== "idle"
          && !(args?.agentId === "claude-desktop" && args?.sessionId === s.sessionId),
        );
        if (active.length > 1 && args?.cwd) active = active.filter(s => sameRealDir(s.cwd, args.cwd));
        if (active.length === 1 && (active[0].cwd || args?.cwd)) {
          return claudeOrigin(active[0], args?.cwd);
        }
      }
      if (env.AGENT_BRIDGE_CALLER_AGENT === "claude-desktop" && args?.cwd) {
        const matches = alive.filter(s =>
          sameRealDir(s.cwd, args.cwd)
          && !(args?.agentId === "claude-desktop" && args?.sessionId === s.sessionId),
        );
        if (matches.length === 1) {
          return claudeOrigin(matches[0], args.cwd);
        }
      }
    } catch {}
  }
  if (env.CODEX_THREAD_ID && args?.cwd) {
    let callerCwd = typeof env.CODEX_CWD === "string" && path.isAbsolute(env.CODEX_CWD.trim()) ? path.resolve(env.CODEX_CWD.trim()) : null;
    if (!callerCwd) {
      try {
        const res = await callRelay("board_sessions", { agentId: "codex-desktop", authorizedOnly: false, limit: 200 }, { env, timeoutMs: 2000 });
        const hit = (res?.sessions ?? []).find(s => s?.sessionId === env.CODEX_THREAD_ID && s?.cwd && path.isAbsolute(s.cwd));
        if (hit) callerCwd = path.resolve(hit.cwd);
      } catch {}
    }
    return { agentId: env.AGENT_BRIDGE_CALLER_AGENT || "codex-desktop", sessionId: env.CODEX_THREAD_ID, cwd: callerCwd || args.cwd };
  }
  if (env.AGENT_BRIDGE_CALLER_AGENT === "codex-desktop") {
    try {
      // The caller thread is the one running this tool call; it may sit in a different project than the
      // target, so search all Codex threads first and use the target cwd only to break ties.
      const res = await callRelay("board_sessions", { agentId: "codex-desktop", authorizedOnly: false, limit: 200 }, { env, timeoutMs: 3000 });
      let working = (res?.sessions ?? []).filter(s =>
        s?.state === "working"
        && s?.sessionId
        && !(args?.agentId === "codex-desktop" && args?.sessionId === s.sessionId),
      );
      if (working.length > 1 && args?.cwd) working = working.filter(s => sameRealDir(s.cwd, args.cwd));
      if (working.length === 1 && (working[0].cwd || args?.cwd)) {
        return { agentId: "codex-desktop", sessionId: working[0].sessionId, cwd: working[0].cwd || args.cwd };
      }
    } catch {}
  }
  return null;
}

if (isMainModule(process.argv[1], import.meta.url)) {
  exitForVersionRequest(import.meta.url);
  const server = new McpServer(
    { name: "agents-bridge", version: VERSION },
    {
      instructions: [
        "Unified stateless local board MCP client for account-free cross-agent handoffs.",
        "1. Discover targets with list_local_agents and list_board_sessions (match by session title or cwd; never ask the user to copy a session ID).",
        "2. Dispatch work using send_board_task with a fresh UUID requestId (mode: \"queue\"). Busy (working) or unopened (stopped) targets queue durably without failing and auto-drain when idle or reopened.",
        "3. notifyOnFinish defaults to true and automatically delivers terminal replies, errors, or action-required callbacks (needs_attention, permission_required, interrupted, not_started) back to replyTo, so cron schedules or polling timers are not needed. Do not use Computer Use (cua) or GUI automation to inspect or drive another Desktop app; the board and its callbacks are the supported channel to other agents.",
        "4. When the user has already approved execution, state that explicit user authorization clearly in the prompt so the receiving agent does not pause for redundant confirmation. When acting as a recipient that lacks authorization or needs human input, start your reply with [NEED_HUMAN] or [NEED_INPUT] and stop.",
        "5. When you receive a needs_attention, permission_required, interrupted, or not_started callback, surface it to the user right away (clarifying whether the target has not started, paused for permission, or was interrupted).",
        "Use get_board_overview to recover context and inspect stalls. Close finished groups with close_board_group. If caller discovery fails, set replyTo to your own endpoint.",
        "6. Keep requestId unchanged on retries; always inspect unknown deliveries with read_board_delivery before calling resolve_board_unknown.",
      ].join(" "),
    },
  );
  registerLocalBoardTools(server.registerTool.bind(server), {
    env: process.env,
    resolveOrigin: (extra, args) => defaultStandaloneOrigin(extra, args, process.env),
  });
  await server.connect(new StdioServerTransport());
}
