<p align="center">
  <img src="assets/agent-pets.svg" width="240" height="220" alt="Claude、Codex 与 Antigravity 通过双向弧线连接" />
</p>

<h1 align="center">agents-bridge</h1>

<p align="center">
  <a href="README.md">English</a> · <a href="README.zh-CN.md">简体中文</a>
</p>

<p align="center">
  <a href="LICENSE"><img src="https://img.shields.io/badge/license-MIT-blue.svg" height="20" alt="MIT license" /></a>
  <img src="https://img.shields.io/badge/node-%3E%3D22.13-brightgreen.svg" height="20" alt="Node.js 22.13+" />
</p>

本地化、无账号绑定的跨 Agent MCP 任务板（`agents-bridge`）与后台守护进程，在同一台机器上打通 **Codex Desktop**、**Claude Desktop / Claude Code**、**Antigravity Desktop** 以及本地 CLI Agent（`codex`、`claude`、`antigravity` 与自定义 `stdio-cli`）。

支持 macOS、Windows 和 Linux；其中桌面端原生界面直投支持 macOS 和 Windows。

---

## 快速开始（一条命令自动配置）

### 源码克隆使用

```bash
git clone https://github.com/SC-z/agents-bridge.git
cd agents-bridge
npm install && npm run setup -- --allow-parent /path/to/your-projects
```

### 发布到 npm 后使用

```bash
npx -y agents-bridge --allow-parent /path/to/your-projects
```

一条安装命令会自动完成以下全部工作：
1. 自动探测本机 Node.js `>= 22.13` 稳定路径，以及 macOS 下 ChatGPT/Codex 内置 `cua_node`。
2. 幂等写入已安装桌面端（**Codex**、**Claude**、**Antigravity**）的 MCP 与 Sidecar 配置，保留你原有的其他配置，并自动清理重复/旧版残留项。
3. 在 `~/.config/agents-bridge/projects.json` 中写入 `--allow` / `--allow-parent` 指定的项目目录授权。
4. 注册并启动用户级后台守护服务（`com.agents-bridge.relay.*`）。

常用检查与预览参数：

```bash
npm run setup -- --dry-run   # 仅预览变更，不修改任何文件
npm run setup -- --check     # 体检三端配置、项目授权与守护进程状态
```

如果 Codex / Claude / Antigravity 已经打开，配置完成后重启一次对应应用即可生效。

---

## 整体架构

```text
[发起方：Codex / Claude / Antigravity]
   └─ agents-bridge (src/local-board-mcp.mjs，stdio MCP)
         │  8 个统一工具：list_local_agents、list_board_sessions、send_board_task 等
         ▼
   background-relay-daemon (src/background-relay-daemon.mjs)
   ├─ LocalBoardStore      ── 持久化 FIFO 任务队列（7 天 TTL、跳数防环）
   ├─ LocalBoardDispatcher ── 事件驱动派发、回合完成识别与人工介入暂停检测
   └─ LocalAgentRegistry   ── 支持热重载的 agents.json 与显式 projects.json 作用域隔离
         │
         ├─ codex-desktop       ──▶ codex-native-relay (~/.codex/native-relay.sock-desktop-tasks)
         │                          └─ cua_node + mcp-supervisor.mjs + native-relay-companion.mjs
         ├─ claude-desktop      ──▶ Claude Desktop peer socket (/tmp/cc-socks/*.sock | 命名管道)
         ├─ antigravity-desktop ──▶ antigravity-sidecar.mjs
         └─ CLI / 自定义 Agent  ──▶ codex / claude / antigravity / stdio-cli 适配器
```

为什么 **Codex Desktop** 需要同时注册 `agents-bridge` 和 `codex-native-relay`？
- **`agents-bridge`**：提供给 Codex、Claude、Antigravity 内大模型调用的主动调度入口（列出端/会话、派发任务、查询结果）。
- **`codex-native-relay`**：Codex Desktop 的原生被控驱动。在 macOS 上，只有由 ChatGPT / Codex Desktop 使用内置签名运行时（`cua_node`）拉起的子进程，才能通过 `CODEX_APP_TOOLS_PIPE_PATH` 的签名校验，使外部端和结果回调能够读写运行中的 Codex Desktop 线程。

---

## 核心特性

- **零账号绑定、纯本地执行**：无云端中继、无账号绑定，不使用 Computer Use / GUI 模拟操作。
- **持久化 FIFO 任务板（`mode: "queue"`）**：目标正在运行（`working`）或尚未打开（`stopped`）时自动安全排队；基于 `requestId` 幂等去重，支持 7 天 TTL、`taskGroupId` 关联与防循环跳数上限（`MAX_HOPS = 4`）。
- **事件驱动秒级回传与人工卡点检测**：
  - 任务完成后自动将结果推送回 `replyTo`，无需建立 `cron` 或定时轮询。
  - 遇到 `[NEED_HUMAN]`、`[NEED_INPUT]` 或原生审批暂停时立即转为 `paused`，并推送 `permission_required` / `needs_attention` 高优先级通知。
  - 目标会话离线时发送 `target_stopped` 通知；若高优先级 `notice` 长期滞留（macOS），会触发桌面系统通知兜底提醒。
- **抗会话轮换的 Claude Desktop 路由**：自动携带 Claude 稳定的 `hostSessionId`（`taskId`），支持运行态活跃会话消歧，在 `--resume` / `--fork-session` 导致 `sessionId` 变更时按 `taskId` 自动重定位，并在入队前校验/修正过期的显式 `replyTo`。
- **动态 Agent 注册与项目作用域隔离**：支持通过 `agents.json` 热重载自定义 `stdio-cli` Agent（超时时按进程组 `SIGKILL` 清理孤儿孙进程），并通过 `projects.json` 严格限制任务允许访问的项目目录。

---

## MCP 工具一览

### `agents-bridge`（`src/local-board-mcp.mjs`）

| 工具名 | 用途 |
| --- | --- |
| `list_local_agents` | 列出 `agents.json` 中所有内置与自定义 Agent 及其能力、运行状态 |
| `reload_local_agents` | 无需重启守护进程热重载 `agents.json`，或通过 `resumeAgentId` 恢复降级 Agent |
| `list_board_sessions` | 查询各 Agent 当前在线/离线会话（`sessionId`、`taskId`、`title`、`cwd` 等） |
| `send_board_task` | 向目标 Agent/会话投递幂等任务（UUID `requestId`），默认自动回传至 `replyTo` |
| `read_board_delivery` | 按 `requestId` 查询单条任务状态（支持最长 60s `waitSec`），或按 `taskGroupId` 查看整组协作记录 |
| `list_board_entries` | 按 `taskGroupId`、`sessionKey`、`agentId` 或 `status` 过滤任务板记录 |
| `resolve_board_unknown` | 人工核实目标端后，解除会话队头的 `unknown` 阻塞 |
| `cancel_board_task` | 取消尚未派发的 `queued` 或 `paused` 任务 |

### `codex-native-relay`（`src/native-relay-companion.mjs`）

| 工具名 | 用途 |
| --- | --- |
| `native_relay_status` | 查看 Codex Desktop 原生中继 socket 与原生管道连接状态 |

---

## 手工配置参考

运行 `npm run setup` 会自动写入以下配置，一般无需手工编辑（手工使用时请将 `/path/to/agents-bridge` 与 `/path/to/node` 替换为实际路径）：

<details>
<summary>Codex Desktop、Claude Desktop / Code 与 Antigravity 配置文件内容</summary>

#### Codex Desktop（`~/.codex/config.toml`）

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

#### Claude Desktop / Claude Code（`~/.claude.json`）

> 请仅保留在 `~/.claude.json` 中，**不要**在 `claude_desktop_config.json` 重复配置，以确保每个 Claude 会话各自拉起独立 MCP 进程并通过父进程 PID 精确识别发起方会话。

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

#### Antigravity Desktop（`~/.gemini/config/mcp_config.json` 与 Sidecar）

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

以及 `~/.gemini/config/sidecars/agents-bridge/sidecar.json`：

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

## 自定义 Agent 与项目授权

配置文件默认位于 `~/.config/agents-bridge/`（可通过环境变量 `AGENT_RELAY_DIRECTORY` 与 `CODEX_BRIDGE_PROJECT_POLICY` 覆盖路径）：

- **`~/.config/agents-bridge/agent-relay/agents.json`**：开启 `includeBuiltins: true` 时默认提供内置桌面与 CLI Agent，也可热添加自定义 `stdio-cli` Agent：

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

- **`~/.config/agents-bridge/projects.json`**：控制允许派发任务的目标项目目录（`0600` 权限普通文件，禁止存放任何凭据或密钥）：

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

## 开发与测试

```bash
npm test
# 或按文件定向运行测试：
node scripts/run-tests.mjs test/setup.test.mjs test/local-board-dispatcher.test.mjs test/repo-hygiene.test.mjs
```

---

## 安全与隐私设计

- 所有本地进程间通信均通过仅当前用户可访问的 Unix Domain Socket（`0600`/`0700`）或受 DACL 保护的 Windows 命名管道完成（`src/windows-pipe-acl.mjs`）。
- 守护进程通信采用基于 HMAC-SHA256 的质询应答鉴权（`src/background-relay-protocol.mjs`）。
- `agents.json` 明确拒绝包含 `token`、`apiKey`、`secret`、`password` 等凭据字段（`src/local-agent-registry.mjs`）。

---

## 许可证

[MIT](LICENSE)
