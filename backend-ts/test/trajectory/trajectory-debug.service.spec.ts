/// <reference types="jest" />

import { afterAll, beforeAll, describe, expect, it } from "@jest/globals";
import * as fs from "fs";
import * as os from "os";
import * as path from "path";
import { JsonlBackend } from "../../src/common/persistence/jsonl-backend";
import { JsonlMessageService } from "../../src/common/persistence/jsonl-message.service";
import { TrajectoryService } from "../../src/modules/trajectory/trajectory.service";
import { TrajectoryDebugService } from "../../src/modules/trajectory/trajectory-debug.service";

let tmpDir: string;
let service: TrajectoryDebugService;

beforeAll(() => {
  tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "trajectory-debug-test-"));
  process.env.SESSION_DATA_DIR = tmpDir;
  service = new TrajectoryDebugService(new TrajectoryService(new JsonlMessageService(new JsonlBackend()) as any));
});

afterAll(() => {
  fs.rmSync(tmpDir, { recursive: true, force: true });
  delete process.env.SESSION_DATA_DIR;
});

function message(id: string, role: "user" | "assistant" | "tool", content: any[]) {
  return {
    id,
    role,
    kind: role === "user" ? "user" : "model",
    source: role === "assistant"
      ? { kind: "model", provider: "cloud", model: "planner" }
      : role === "tool"
        ? { kind: "tool", toolCallId: `call-${id}` }
        : { kind: "user" },
    metadata: {},
    content,
  } as any;
}

async function seed(
  sessionId: string,
  options: { model?: string; durationMs?: number; tool?: string; toolArguments?: string; debug?: boolean } = {},
) {
  const backend = new JsonlBackend();
  if (await backend.hasSession(sessionId)) await backend.deleteSession(sessionId);
  await backend.createSession(sessionId, { title: "debug" });
  const store = new JsonlMessageService(backend);
  await store.appendEnvelope(sessionId, {
    reason: "initial",
    system: "Authorization: Bearer top-secret-token",
    model: options.model || "qwen-a",
    provider: "ollama",
  });
  const { turnId } = await store.beginTurn(sessionId);
  await store.appendMessages(sessionId, [
    message("u1", "user", [{ type: "text", text: "读取 C:\\Users\\Alice\\private.txt，api_key=sk-abcdefghijk" }]),
  ]);
  await store.appendStepStart(sessionId, {
    turnId,
    step: 1,
    source: "main_turn",
    model: options.model || "qwen-a",
    provider: "ollama",
    requestId: "a1",
    route: {
      stage: "executor",
      cycle: 1,
      intent: "complex_code",
      executorStep: 1,
      ...(options.debug === false
        ? {}
        : {
            debug: {
              schemaVersion: 1,
              systemPrompt: "use C:\\Users\\Alice\\private.txt and token=top-secret-token",
              tools: [{ name: "read_file", description: "read", parameters: { type: "object", properties: {} } }],
              plan: { goal: "read file", allowedTools: ["read_file"] },
              hashes: { prompt: options.model === "qwen-b" ? "prompt-b" : "prompt-a", tools: "tools-a" },
            },
          }),
    },
  });
  await store.appendMessages(sessionId, [
    message("a1", "assistant", [{
      type: "tool-call",
      toolCallId: "call-a1",
      name: options.tool || "read_file",
      arguments: options.toolArguments ?? JSON.stringify({ path: "C:\\Users\\Alice\\private.txt", content: "private-body" }),
    }]),
    message("t1", "tool", [{ type: "tool-result", toolCallId: "call-a1", name: "read_file", content: "private-body" }]),
  ]);
  await store.appendStepEnd(sessionId, {
    requestId: "a1",
    attemptIndex: 0,
    durationMs: options.durationMs || 1000,
    finishReason: "tool-calls",
    assistantMessageId: "a1",
  });
  await store.finalizeTurn(sessionId, turnId, options.durationMs || 1000, { finishReason: "tool-calls" });
  return { sessionId, turnId };
}

describe("TrajectoryDebugService", () => {
  it("默认导出移除密钥、路径和正文内容", async () => {
    const { sessionId, turnId } = await seed("debug-redact");
    const pkg = await service.exportPackage(sessionId, { turnId });
    const serialized = JSON.stringify(pkg);
    expect(pkg.schemaVersion).toBe(1);
    expect(pkg.kind).toBe("guada-trajectory-debug");
    expect(pkg.redaction).toEqual({ secrets: true, paths: true, content: false });
    expect(serialized).not.toContain("top-secret-token");
    expect(serialized).not.toContain("sk-abcdefghijk");
    expect(serialized).not.toContain("C:\\Users\\Alice");
    expect(serialized).not.toContain("private-body");
    expect(serialized).toContain("[content omitted]");
    expect(serialized).toContain("[redacted-path]");
  });

  it("显式包含正文时仍强制脱敏密钥和路径", async () => {
    const { sessionId } = await seed("debug-content");
    const pkg = await service.exportPackage(sessionId, { includeContent: true });
    const serialized = JSON.stringify(pkg);
    expect(pkg.redaction.content).toBe(true);
    expect(serialized).toContain("private-body");
    expect(serialized).not.toContain("top-secret-token");
    expect(serialized).not.toContain("C:\\Users\\Alice");
  });

  it("工具参数 JSON 字符串解析后递归脱敏转义路径和密钥", async () => {
    const { sessionId } = await seed("debug-json-arguments", {
      tool: "write_file",
      toolArguments: JSON.stringify({
        path: "/home/alice/private.txt",
        payload: { token: "nested-secret-token", text: "private-body" },
      }),
    });
    const pkg = await service.exportPackage(sessionId, { includeContent: true });
    const serialized = JSON.stringify(pkg);
    expect(serialized).not.toContain("/home/alice");
    expect(serialized).not.toContain("nested-secret-token");
    expect(serialized).toContain("private-body");

    const assistant = pkg.trajectory.timeline.find((node) => node.role === "assistant");
    const call = assistant?.content.find((block) => block.type === "tool-call");
    expect(call?.type).toBe("tool-call");
    if (call?.type !== "tool-call") throw new Error("缺少工具调用块");
    const args = JSON.parse(call.arguments) as { path: string; payload: { token: string } };
    expect(args.path).toBe("[redacted-path]");
    expect(args.payload.token).toBe("[redacted]");
  });

  it("旧轨迹缺少路由调试快照时仍可导出", async () => {
    const { sessionId } = await seed("debug-legacy", { debug: false });
    const pkg = await service.exportPackage(sessionId);
    expect(pkg.trajectory.steps).toHaveLength(1);
    expect(pkg.trajectory.steps[0]?.route?.debug).toBeUndefined();
  });

  it("按回合和步骤选择导出范围", async () => {
    const { sessionId, turnId } = await seed("debug-range");
    const pkg = await service.exportPackage(sessionId, { turnId, step: 1, requestId: "a1" });
    expect(pkg.selection).toEqual({ turnId, step: 1, requestId: "a1" });
    expect(pkg.trajectory.steps).toHaveLength(1);
    expect(pkg.trajectory.steps[0]?.requestId).toBe("a1");
  });

  it("对比写工具轨迹不会重放写操作", async () => {
    const target = path.join(tmpDir, "must-not-exist.txt");
    const run = await seed("debug-no-replay", {
      tool: "write_file",
      toolArguments: JSON.stringify({ path: target, content: "must-not-write" }),
    });
    await service.compare(
      { sessionId: run.sessionId, turnId: run.turnId },
      { sessionId: run.sessionId, turnId: run.turnId },
    );
    expect(fs.existsSync(target)).toBe(false);
  });

  it("对比两次运行并给出字段差异，不重放工具", async () => {
    const left = await seed("debug-left", { model: "qwen-a", durationMs: 1000, tool: "read_file" });
    const right = await seed("debug-right", { model: "qwen-b", durationMs: 1600, tool: "search_files" });
    const result = await service.compare(
      { sessionId: left.sessionId, turnId: left.turnId },
      { sessionId: right.sessionId, turnId: right.turnId },
    );
    expect(result.summary.changed).toBe(1);
    expect(result.rows).toHaveLength(1);
    const fields = result.rows[0]?.differences.map((item) => item.field) || [];
    expect(fields).toEqual(expect.arrayContaining(["model", "durationMs", "toolNames", "promptHash"]));
    expect(result.rows[0]?.left?.toolNames).toEqual(["read_file"]);
    expect(result.rows[0]?.right?.toolNames).toEqual(["search_files"]);
  });
});
