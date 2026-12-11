import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { after, describe, it } from "node:test";
import { fileURLToPath } from "node:url";

import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";
import { LOCAL_BOARD_TOOLS } from "../src/local-board-mcp.mjs";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const NATIVE_RELAY_TOOLS = ["native_relay_status"];

/**
 * Both servers are launched by Desktop apps, so listing their tools has to work on a machine with no Codex Desktop,
 * no relay daemon and no relay thread. A throwaway HOME keeps the check away from the developer's own state.
 */
const sandboxHome = fs.mkdtempSync(path.join(os.tmpdir(), "bridge-tools-"));
after(() => fs.rmSync(sandboxHome, { recursive: true, force: true }));

async function inspectServer(entry, env = {}) {
  const transport = new StdioClientTransport({
    command: process.execPath,
    args: [path.join(root, "src", entry)],
    env: { PATH: process.env.PATH ?? "", HOME: sandboxHome, USERPROFILE: sandboxHome, CODEX_HOME: path.join(sandboxHome, ".codex"), ...env },
    stderr: "ignore",
  });
  const client = new Client({ name: "tool-contract", version: "1.0.0" });
  await client.connect(transport);
  try {
    const { tools } = await client.listTools();
    return { tools, instructions: client.getInstructions() ?? "" };
  } finally {
    await client.close();
  }
}

// An MCP client decides whether a call needs a human in the loop from the annotation hints.
function assertAnnotated(tool) {
  const hints = tool.annotations;
  assert.ok(hints, `${tool.name} declares no annotations`);
  assert.equal(typeof hints.readOnlyHint, "boolean", `${tool.name} has no readOnlyHint`);
  assert.equal(typeof hints.openWorldHint, "boolean", `${tool.name} has no openWorldHint`);
  if (hints.readOnlyHint) return;
  assert.equal(typeof hints.destructiveHint, "boolean", `${tool.name} writes but declares no destructiveHint`);
  assert.equal(typeof hints.idempotentHint, "boolean", `${tool.name} writes but declares no idempotentHint`);
}

function assertDescribed(tool) {
  assert.ok(typeof tool.title === "string" && tool.title.length > 0, `${tool.name} has no human-readable title`);
  assert.ok(typeof tool.description === "string" && tool.description.length > 30, `${tool.name} has a stub description`);
  assert.equal(tool.inputSchema?.type, "object", `${tool.name} declares no object input schema`);
  for (const [param, schema] of Object.entries(tool.inputSchema.properties ?? {})) {
    assert.ok(schema.description, `${tool.name}.${param} has no description`);
  }
}

describe("native relay companion tool contract", async () => {
  const { tools } = await inspectServer("native-relay-companion.mjs");

  it("exposes exactly the documented tools (the SSH remote_codex connector is gone)", () => {
    assert.deepEqual(tools.map((t) => t.name).sort(), [...NATIVE_RELAY_TOOLS].sort());
  });

  for (const name of NATIVE_RELAY_TOOLS) {
    it(`${name} is annotated and described`, () => {
      const tool = tools.find((t) => t.name === name);
      assertDescribed(tool);
      assertAnnotated(tool);
    });
  }
});

describe("local board tool contract", async () => {
  const { tools, instructions } = await inspectServer("local-board-mcp.mjs", { AGENT_BRIDGE_CALLER_AGENT: "codex-desktop" });

  it("exposes exactly the documented tools", () => {
    assert.deepEqual(tools.map((t) => t.name).sort(), [...LOCAL_BOARD_TOOLS].sort());
  });

  for (const name of LOCAL_BOARD_TOOLS) {
    it(`${name} is annotated and described`, () => {
      const tool = tools.find((t) => t.name === name);
      assertDescribed(tool);
      assertAnnotated(tool);
    });
  }

  it("marks only the inspection tools read-only", () => {
    const readOnly = tools.filter((t) => t.annotations.readOnlyHint).map((t) => t.name).sort();
    assert.deepEqual(readOnly, ["get_board_overview", "list_board_entries", "list_board_sessions", "list_local_agents", "read_board_delivery"]);
  });

  it("requires a UUID requestId, an absolute-path cwd and a prompt to queue a task", () => {
    const send = tools.find((t) => t.name === "send_board_task");
    assert.deepEqual([...send.inputSchema.required].sort(), ["agentId", "cwd", "prompt", "requestId"]);
    assert.equal(send.inputSchema.properties.requestId.format, "uuid");
  });

  it("tells agents not to poll and not to drive other apps through GUI automation", () => {
    assert.match(instructions, /cron schedules or polling timers are not needed/);
    assert.match(instructions, /Do not use Computer Use/);
  });
});
