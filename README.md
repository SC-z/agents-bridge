<p align="center">
  <img src="assets/agent-pets.svg" width="240" height="220" alt="Claude, Codex, and Antigravity connected by curved two-way arrows" />
</p>

<h1 align="center">agents-bridge</h1>

<p align="center">
  <a href="README.md">English</a> · <a href="README.zh-CN.md">简体中文</a>
</p>

<p align="center">
  <a href="LICENSE"><img src="https://img.shields.io/badge/license-MIT-blue.svg" height="20" alt="MIT license" /></a>
  <img src="https://img.shields.io/badge/node-%3E%3D22.13-brightgreen.svg" height="20" alt="Node.js 22.13+" />
</p>

A local, account-free MCP task board (`agents-bridge`) and background relay daemon connecting **Codex Desktop**, **Claude Desktop / Claude Code**, **Antigravity Desktop**, and local CLI agents (`codex`, `claude`, `antigravity`, plus custom `stdio-cli` tools) on a single machine.

Supports macOS, Windows, and Linux. Native Desktop UI handoffs work on macOS and Windows.

---

## Quick Start (One-Command Setup)

### From source checkout

```bash
git clone https://github.com/SC-z/agents-bridge.git
cd agents-bridge
npm install && npm run setup -- --allow-parent /path/to/your-projects
```

### After publishing to npm

```bash
npx -y agents-bridge --allow-parent /path/to/your-projects
```

One setup run automatically:
1. Detects your Node.js `>= 22.13` runtime and ChatGPT/Codex bundled `cua_node` (on macOS).
2. Configures installed Desktop clients (**Codex**, **Claude**, **Antigravity**) idempotently while preserving your existing settings and removing duplicate/legacy bridge entries.
3. Grants outbound project directory access in `~/.config/agents-bridge/projects.json` (when `--allow` or `--allow-parent` is passed).
4. Registers and starts the background relay user service (`com.agents-bridge.relay.*`).

Useful setup flags:

```bash
npm run setup -- --dry-run   # Preview all changes without modifying files
npm run setup -- --check     # Verify client configs, policy, and running daemon
```

Restart Codex / Claude / Antigravity if they were already open so they load the updated MCP servers.

---

## Architecture

```text
[Caller: Codex / Claude / Antigravity]
   └─ agents-bridge (src/local-board-mcp.mjs, stdio MCP)
         │  8 unified tools: list_local_agents, list_board_sessions, send_board_task, ...
         ▼
   background-relay-daemon (src/background-relay-daemon.mjs)
   ├─ LocalBoardStore      ── durable FIFO queue (7-day TTL, hop-limit loop guard)
   ├─ LocalBoardDispatcher ── event-driven dispatch, turn completion & pause detection
   └─ LocalAgentRegistry   ── hot-reloadable agents.json + explicit projects.json scope
         │
         ├─ codex-desktop       ──▶ codex-native-relay (~/.codex/native-relay.sock-desktop-tasks)
         │                          └─ cua_node + mcp-supervisor.mjs + native-relay-companion.mjs
         ├─ claude-desktop      ──▶ Claude Desktop peer sockets (/tmp/cc-socks/*.sock | named pipe)
         ├─ antigravity-desktop ──▶ antigravity-sidecar.mjs
         └─ CLI / custom agents ──▶ codex / claude / antigravity / stdio-cli adapters
```

Why does **Codex Desktop** register both `agents-bridge` and `codex-native-relay`?
- **`agents-bridge`** is the outbound MCP client used by models in Codex, Claude, and Antigravity to list sessions, send tasks, and read results.
- **`codex-native-relay`** is Codex Desktop's inbound native driver. On macOS, only a child process spawned by ChatGPT/Codex Desktop with its bundled signed runtime (`cua_node`) passes code-signature validation on `CODEX_APP_TOOLS_PIPE_PATH`, enabling external callers and callbacks to read/write live Codex Desktop threads.

---

## Key Capabilities

- **Account-free local execution**: No hosted proxy, no cloud relay, no credential binding, and no Computer Use / GUI automation.
- **Persistent FIFO task board (`mode: "queue"`)**: Busy (`working`) or unopened (`stopped`) sessions queue safely with idempotent `requestId` deduplication, a 7-day TTL, `taskGroupId` grouping, and a cycle guard (`MAX_HOPS = 4`).
- **Event-driven push callbacks & human-in-the-loop pauses**:
  - Completed turns automatically push results back to `replyTo` without cron jobs or polling timers.
  - `[NEED_HUMAN]`, `[NEED_INPUT]`, or native approval prompts transition immediately into `paused` and push `permission_required` / `needs_attention` notices back to the caller.
  - Offline or missing targets emit a `target_stopped` notice while queued, and long-stuck `notice` entries trigger a macOS desktop notification alert.
- **Resilient Claude Desktop routing**: Auto-attaches Claude's stable `hostSessionId` (`taskId`) alongside ephemeral `sessionId`, resolves active callers even under shared processes, auto-reroutes across `--resume` / `--fork-session` ID rotations, and validates stale explicit `replyTo` values before enqueueing.
- **Dynamic agent registry & project isolation**: Hot-reload custom `stdio-cli` agents via `agents.json` (with process-group `SIGKILL` timeout cleanup) and restrict outbound execution using `projects.json`.

---

## MCP Tools Reference

### `agents-bridge` (`src/local-board-mcp.mjs`)

| Tool | Purpose |
| --- | --- |
| `list_local_agents` | List all built-in and custom agents in `agents.json` with capabilities and health state |
| `reload_local_agents` | Hot-reload `agents.json`, or resume a degraded agent with `resumeAgentId` |
| `list_board_sessions` | Discover live/stopped sessions (`sessionId`, `taskId`, `title`, `cwd`, state) |
| `send_board_task` | Enqueue an idempotent task (`requestId` UUID) to a target session/agent with auto-callback `replyTo` |
| `read_board_delivery` | Inspect an entry by `requestId` (optional `waitSec` up to 60s) or an entire `taskGroupId` |
| `list_board_entries` | Filter recent board entries by `taskGroupId`, `sessionKey`, `agentId`, or `status` |
| `resolve_board_unknown` | Clear a head-of-line `unknown` block on a session after manual inspection |
| `cancel_board_task` | Cancel a `queued` or `paused` board entry before dispatch |

### `codex-native-relay` (`src/native-relay-companion.mjs`)

| Tool | Purpose |
| --- | --- |
| `native_relay_status` | Diagnostic status of the Codex Desktop native relay sockets and pipe connection |

---

## Manual Configuration (Reference)

`npm run setup` writes the configurations below automatically. Use this only if you need to inspect or customize them manually (replace `/path/to/agents-bridge` and `/path/to/node` with your actual paths).

<details>
<summary>Codex Desktop, Claude Desktop / Code, and Antigravity config files</summary>

#### Codex Desktop (`~/.codex/config.toml`)

```toml
[mcp_servers.codex-native-relay]
command = "/Applications/ChatGPT.app/Contents/Resources/cua_node/bin/node"
args = ["/path/to/agents-bridge/src/mcp-supervisor.mjs", "native-relay-companion.mjs"]
env_vars = ["CODEX_APP_TOOLS_PIPE_PATH"]

[mcp_servers.agents-bridge]
command = "/path/to/node"
args = ["/path/to/agents-bridge/src/local-board-mcp.mjs"]

[mcp_servers.agents-bridge.env]
AGENT_BRIDGE_CALLER_AGENT = "codex-desktop"
```

#### Claude Desktop / Claude Code (`~/.claude.json`)

> Keep `agents-bridge` only in `~/.claude.json` (do **not** duplicate it in `claude_desktop_config.json`), so each Claude session spawns its own MCP child and parent PID auto-detection works reliably.

```json
{
  "mcpServers": {
    "agents-bridge": {
      "type": "stdio",
      "command": "/path/to/node",
      "args": ["/path/to/agents-bridge/src/local-board-mcp.mjs"],
      "env": {
        "AGENT_BRIDGE_CALLER_AGENT": "claude-desktop"
      }
    }
  }
}
```

#### Antigravity Desktop (`~/.gemini/config/mcp_config.json` & Sidecar)

```json
{
  "mcpServers": {
    "agents-bridge": {
      "command": "/path/to/node",
      "args": ["/path/to/agents-bridge/src/local-board-mcp.mjs"],
      "env": {
        "AGENT_BRIDGE_CALLER_AGENT": "antigravity-desktop"
      }
    }
  }
}
```

And `~/.gemini/config/sidecars/agents-bridge/sidecar.json`:

```json
{
  "command": "/path/to/node",
  "args": ["/path/to/agents-bridge/src/antigravity-sidecar.mjs"],
  "restart_policy": "on-failure",
  "display_name": "Agents Bridge Antigravity Sidecar"
}
```

</details>

---

## Custom Agents & Project Scope

Configuration files live under `~/.config/agents-bridge/` (override relay root via `AGENT_RELAY_DIRECTORY` and policy path via `CODEX_BRIDGE_PROJECT_POLICY`):

- **`~/.config/agents-bridge/agent-relay/agents.json`** — Built-in agents are enabled when `includeBuiltins` is `true`. Add custom `stdio-cli` agents without restarting the daemon:

```json
{
  "schemaVersion": 1,
  "includeBuiltins": true,
  "agents": {
    "my-cli": {
      "enabled": true,
      "adapterType": "stdio-cli",
      "executable": "/usr/local/bin/my-agent-cli",
      "args": ["run"],
      "promptMode": "stdin",
      "timeoutMs": 180000
    }
  }
}
```

- **`~/.config/agents-bridge/projects.json`** — Authorizes outbound task target directories (`0600` regular file, never storing credentials):

```json
{
  "version": 1,
  "grants": [
    { "kind": "parent", "path": "/path/to/your-projects" }
  ],
  "denies": []
}
```

---

## Development & Testing

```bash
npm test
# or run specific test files:
node scripts/run-tests.mjs test/setup.test.mjs test/local-board-dispatcher.test.mjs test/repo-hygiene.test.mjs
```

---

## Security & Privacy

- All IPC uses local user-owned Unix domain sockets (`0600` / `0700` directories) or Windows user-scoped named pipes protected by DACLs (`src/windows-pipe-acl.mjs`).
- Relay protocol frames use HMAC-SHA256 challenge-response authentication (`src/background-relay-protocol.mjs`).
- Credential fields (`token`, `apiKey`, `secret`, `password`, etc.) are explicitly rejected in `agents.json` (`src/local-agent-registry.mjs`).

---

## License

[MIT](LICENSE)
