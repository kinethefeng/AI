/// <reference types="jest" />

import { describe, expect, it, jest } from "@jest/globals";
import type { StreamChunk } from "../../src/common/types/stream-chunk.types";
import type { Message } from "../../src/common/types/conversation.types";
import type { ModelConfig } from "../../src/modules/chat/session-context";
import { AgentEngine } from "../../src/modules/chat/agent-engine.service";
import {
  FINISH_EXECUTION_TOOL,
  SUBMIT_EXECUTION_PLAN_TOOL,
} from "../../src/modules/chat/model-route.protocol";
import { createAllMocks } from "./helpers/mock-factories";

const cloud: ModelConfig = {
  id: "cloud:planner",
  modelName: "cloud-planner",
  name: "Cloud Planner",
  provider: { id: "cloud", type: "custom", apiUrl: "https://example.com" } as any,
  modelType: "text",
  thinkingEfforts: ["medium"],
  config: { features: ["tools"], contextWindow: 128_000, maxOutputTokens: 8_000, temperature: 0.2, topP: 0.9, frequencyPenalty: 0 },
};

const local: ModelConfig = {
  id: "ollama:qwen",
  modelName: "qwen2.5:7b",
  name: "Qwen",
  provider: { id: "ollama", type: "ollama", apiUrl: "http://127.0.0.1:11434" } as any,
  modelType: "text",
  thinkingEfforts: ["none"],
  config: { features: ["tools"], contextWindow: 32_000, maxOutputTokens: 4_000, temperature: 0.1, topP: 0.9, frequencyPenalty: 0 },
};

const readTool = {
  name: "read_file",
  description: "read",
  readOnly: true,
  parameters: { type: "object", properties: { path: { type: "string" } }, required: ["path"] },
  handler: jest.fn(),
};
const dataPrepareTool = {
  name: "py_data_prepare",
  description: "清洗 Word/Excel/CSV 并生成本地文件",
  readOnly: false,
  parameters: {
    type: "object",
    properties: {
      path: { type: "string" },
      share_full: { type: "boolean" },
      cleaning: { type: "object" },
    },
    required: ["path"],
  },
  handler: jest.fn(),
};
const askUserTool = {
  name: "ask_user",
  description: "询问用户",
  readOnly: true,
  parameters: { type: "object", properties: { questions: { type: "array" } }, required: ["questions"] },
  handler: jest.fn(),
};
const writeTool = {
  name: "write_file",
  description: "write",
  readOnly: false,
  parameters: {
    type: "object",
    properties: { path: { type: "string" }, content: { type: "string" } },
    required: ["path", "content"],
  },
  handler: jest.fn(),
};

function toolCallStream(name: string, args: unknown, id: string): AsyncGenerator<StreamChunk> {
  return (async function* () {
    const block = {
      type: "tool-call" as const,
      toolCallId: id,
      name,
      arguments: JSON.stringify(args),
    };
    yield { type: "block_start", index: 0, blockType: "tool-call" };
    yield { type: "tool_call_delta", index: 0, toolCallId: id, name, argumentsDelta: block.arguments };
    yield { type: "block_end", index: 0, block };
    yield {
      type: "usage",
      usage: {
        promptTokens: 120,
        completionTokens: 30,
        totalTokens: 150,
        cachedTokens: { read: 64 },
      },
    };
    yield { type: "finish", finishReason: "tool_calls" };
  })();
}

function textStream(text: string): AsyncGenerator<StreamChunk> {
  return (async function* () {
    yield { type: "block_start", index: 0, blockType: "text" };
    yield { type: "text_delta", index: 0, text };
    yield { type: "block_end", index: 0, block: { type: "text", text } };
    yield {
      type: "usage",
      usage: {
        promptTokens: 120,
        completionTokens: 30,
        totalTokens: 150,
        cachedTokens: { read: 64 },
      },
    };
    yield { type: "finish", finishReason: "stop" };
  })();
}

function createDataRouteHarness(streams: AsyncGenerator<StreamChunk>[]) {
  const mocks = createAllMocks({ llmGenerator: () => streams.shift()! });
  const ctx: any = mocks.sessionContext;
  let messageId = 0;
  const userMessage: Message = {
    id: "data-user",
    role: "user",
    kind: "user",
    source: { kind: "user" },
    metadata: {},
    content: [
      { type: "text", text: "请清洗这个 Excel 并统计销售额" },
      {
        type: "file",
        attachment: {
          mediaType: "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet",
          bytes: 1024,
          name: "sales.xlsx",
          url: "D:/workspace/session/sales.xlsx",
          refType: "local",
          fileExtension: "xlsx",
        },
      },
    ],
  };
  const history: Message[] = [userMessage];
  ctx.generateMessageId.mockImplementation(() => `m-data-${++messageId}`);
  ctx.getHistory.mockImplementation(async () => [...history]);
  ctx.appendMessages.mockImplementation(async (messages: Message[]) => {
    history.push(...messages);
  });
  ctx.addUserMessage.mockResolvedValue({ messageId: userMessage.id, userMessage });
  ctx.getSettings.mockReturnValue({ sceneMode: "analysis" });
  ctx.getWorkspacePath.mockReturnValue("D:/workspace/session");
  ctx.getSystemText.mockReturnValue("基础系统提示");
  ctx.getPromptAssemblyForRoute = jest.fn(async (stage: string) => ({
    profile: stage === "data-prep"
      ? "local-data-preparer"
      : stage === "executor"
        ? "local-executor"
        : stage === "planner"
          ? "cloud-planner"
          : "cloud-verifier",
    systemText: `stage:${stage}`,
    cacheKey: `${stage}-hash`,
  }));
  ctx.getModelConfig.mockReturnValue(cloud);
  const resolvedPlugins = [{
    enabled: true,
    effective: "test",
    plugin: { id: "test", name: "Test", version: "1", description: "" },
    enabledTools: [dataPrepareTool, askUserTool],
    allTools: [dataPrepareTool, askUserTool],
    enabledToolKits: [],
    workspaceProviders: [],
    attachmentTypes: [],
    uiPages: [],
  }] as any;
  ctx.getResolvedPlugins.mockReturnValue(resolvedPlugins);
  const orchestrator = {
    decide: jest.fn(async (_input: unknown) => ({
      kind: "data",
      reason: "data route",
      runtime: {
        mode: "on",
        plannerModelId: cloud.id,
        executorModelId: local.id,
        maxExecutorSteps: 4,
        planner: cloud,
        executor: local,
      },
      resolvedPlugins,
      sourcePaths: ["D:/workspace/session/sales.xlsx"],
    })),
  };
  const engine = new AgentEngine(
    mocks.toolExecutor as any,
    mocks.llmService as any,
    {
      serial: jest.fn(async (_event: string, _payload: unknown, fallback: () => unknown) => fallback()),
      parallel: jest.fn(async () => []),
    } as any,
    undefined,
    undefined,
    orchestrator as any,
  );
  const fileBlock = userMessage.content.find((block) => block.type === "file");
  if (!fileBlock || fileBlock.type !== "file") throw new Error("missing data attachment fixture");
  const run = () => engine.run(ctx as any, {
    id: userMessage.id,
    content: "请清洗这个 Excel 并统计销售额",
    files: [fileBlock.attachment],
  });
  return { mocks, ctx, orchestrator, engine, run, userMessage };
}

function createComplexRouteHarness(
  streams: AsyncGenerator<StreamChunk>[],
  tools: any[] = [readTool, writeTool],
) {
  const mocks = createAllMocks({ llmGenerator: () => streams.shift()! });
  const ctx: any = mocks.sessionContext;
  let messageId = 0;
  const userMessage: Message = {
    id: "complex-user",
    role: "user",
    kind: "user",
    source: { kind: "user" },
    metadata: {},
    content: [{ type: "text", text: "请重构项目接口并补充测试" }],
  };
  const history: Message[] = [userMessage];
  ctx.generateMessageId.mockImplementation(() => `m-complex-${++messageId}`);
  ctx.getHistory.mockImplementation(async () => [...history]);
  ctx.appendMessages.mockImplementation(async (messages: Message[]) => {
    history.push(...messages);
  });
  ctx.addUserMessage.mockResolvedValue({ messageId: userMessage.id, userMessage });
  ctx.getSettings.mockReturnValue({ sceneMode: "dev" });
  ctx.getWorkspacePath.mockReturnValue("D:/workspace/session");
  ctx.getSystemTextForRoute = jest.fn(async () => "阶段插件提示");
  ctx.getModelConfig.mockReturnValue(cloud);
  ctx.getModelRouting = jest.fn(() => ({
    mode: "on",
    plannerModelId: cloud.id,
    executorModelId: local.id,
    maxExecutorSteps: 4,
    planner: cloud,
    executor: local,
  }));
  ctx.getResolvedPlugins.mockReturnValue([{
    enabled: true,
    effective: "test",
    plugin: { id: "test", name: "Test", version: "1", description: "" },
    enabledTools: tools,
    allTools: tools,
    enabledToolKits: [],
    workspaceProviders: [],
    attachmentTypes: [],
    uiPages: [],
  }] as any);
  const engine = new AgentEngine(
    mocks.toolExecutor as any,
    mocks.llmService as any,
    {
      serial: jest.fn(async (_event: string, _payload: unknown, fallback: () => unknown) => fallback()),
      parallel: jest.fn(async () => []),
    } as any,
  );
  const run = () => engine.run(ctx as any, {
    id: userMessage.id,
    content: "请重构项目接口并补充测试",
  });
  return { mocks, ctx, engine, run, userMessage };
}

describe("AgentEngine 双模型 Loop 集成", () => {
  it("按 Planner→Executor→Verifier 切换模型并保持工具配对", async () => {
    const streams = [
      toolCallStream(SUBMIT_EXECUTION_PLAN_TOOL, {
        goal: "修复接口并补测试",
        steps: ["修改接口", "补充测试"],
        allowedTools: ["write_file"],
        successCriteria: ["测试通过"],
        constraints: ["不访问远程"],
        expectedArtifacts: ["接口源码", "测试"],
      }, "plan-call"),
      textStream(JSON.stringify({
        name: "write_file",
        arguments: { path: "src/api.ts", content: "export const ok = true;" },
      })),
      toolCallStream(FINISH_EXECUTION_TOOL, {
        status: "completed",
        summary: "接口已修改",
        evidence: ["src/api.ts"],
        unfinished: [],
      }, "finish-call"),
      textStream(JSON.stringify({ pass: true, reason: "接口修改和测试补充已完成。" })),
    ];
    const mocks = createAllMocks({ llmGenerator: () => streams.shift()! });
    const ctx: any = mocks.sessionContext;
    let messageId = 0;
    const userMessage: Message = {
      id: "user-1",
      role: "user",
      kind: "user",
      source: { kind: "user" },
      metadata: {},
      content: [{ type: "text", text: "请重构项目接口并补充测试" }],
    };

    ctx.generateMessageId.mockImplementation(() => `m-route-${++messageId}`);
    ctx.getHistory.mockResolvedValue([userMessage]);
    ctx.addUserMessage.mockResolvedValue({ messageId: "user-1", userMessage });
    ctx.getSettings.mockReturnValue({ sceneMode: "dev" });
    ctx.getSystemText.mockReturnValue("基础系统提示");
    ctx.getSystemTextForRoute = jest.fn(async () => "阶段插件提示");
    ctx.getModelConfig.mockReturnValue(cloud);
    ctx.getModelRouting = jest.fn(() => ({
      mode: "on",
      plannerModelId: cloud.id,
      executorModelId: local.id,
      maxExecutorSteps: 4,
      planner: cloud,
      executor: local,
    }));
    ctx.getResolvedPlugins.mockReturnValue([
      {
        enabled: true,
        effective: "test",
        plugin: { id: "test", name: "Test", version: "1", description: "" },
        enabledTools: [readTool, writeTool],
        allTools: [readTool, writeTool],
        enabledToolKits: [],
        workspaceProviders: [],
        attachmentTypes: [],
        uiPages: [],
      },
    ] as any);
    mocks.toolExecutor.executeBatch.mockImplementation(async (requests: any[]) =>
      requests.map((request) => ({
        toolCallId: request.id,
        name: request.name,
        content: "written",
        isError: false,
      })),
    );

    const engine = new AgentEngine(
      mocks.toolExecutor as any,
      mocks.llmService as any,
      {
        serial: jest.fn(async (_event: string, _payload: unknown, fallback: () => unknown) => fallback()),
        parallel: jest.fn(async () => []),
      } as any,
    );

    const result = await engine.run(ctx as any, {
      id: "user-1",
      content: "请重构项目接口并补充测试",
    });

    expect(result.finishReason).toBe("stop");
    const calls = (mocks.llmService.completions as any).mock.calls.map(
      (call: any[]) => call[0],
    ) as any[];
    expect(calls.map((call) => call.model)).toEqual([
      "cloud-planner",
      "qwen2.5:7b",
      "qwen2.5:7b",
      "cloud-planner",
    ]);
    expect(calls.map((call) => call.purpose)).toEqual([
      "model-route:planner",
      "model-route:executor",
      "model-route:executor",
      "model-route:verifier",
    ]);
    expect(calls[3].tools).toEqual([]);
    expect(calls[3].toolChoice).toBeUndefined();
    expect(calls[3].messages).toHaveLength(1);
    expect(JSON.stringify(calls[3].messages)).toContain("最终生成结果：completed: 接口已修改");
    expect(mocks.toolExecutor.executeBatch).toHaveBeenCalledTimes(1);
    expect((mocks.toolExecutor.executeBatch as jest.Mock).mock.calls[0][0]).toEqual([
      expect.objectContaining({ name: "write_file", id: expect.any(String) }),
    ]);

    const routeEvents = mocks.publishedEvents.filter((event) => event.type === "model_route");
    expect(routeEvents.map((event) => event.stage)).toEqual(
      expect.arrayContaining(["planner", "executor", "verifier"]),
    );
    const observed = routeEvents.find((event) => event.requestObservation);
    expect(observed?.requestObservation).toMatchObject({
      profile: expect.stringMatching(/^(cloud-planner|local-executor|cloud-verifier)$/),
      promptHash: expect.stringMatching(/^[a-f0-9]{64}$/),
      cacheKey: expect.stringMatching(/^[a-f0-9]{64}$/),
      toolSchemaHash: expect.stringMatching(/^[a-f0-9]{64}$/),
      toolCount: expect.any(Number),
      durationMs: expect.any(Number),
      usage: {
        promptTokens: 120,
        completionTokens: 30,
        totalTokens: 150,
        cachedTokens: { read: 64 },
      },
    });
    const statsEvent = mocks.publishedEvents.find((event) => event.type === "context_stats");
    expect(statsEvent?.contextStats.requestObservation).toMatchObject({
      cacheKey: expect.stringMatching(/^[a-f0-9]{64}$/),
      usage: { cachedTokens: { read: 64 } },
    });
    const turnEnd = mocks.publishedEvents.find((event) => event.type === "turn_end");
    expect(turnEnd).toMatchObject({
      finishReason: "stop",
      routeSummary: expect.objectContaining({
        active: true,
        done: true,
        stage: "verifier",
        cycle: 1,
      }),
    });
    expect(ctx.finalizeTurn).toHaveBeenCalledWith(
      expect.any(String),
      expect.any(Number),
      expect.objectContaining({
        routeSummary: expect.objectContaining({
          active: true,
          done: true,
          stage: "verifier",
        }),
      }),
    );

    const stepStarts = (ctx.appendStepStart as any).mock.calls.map(
      (call: any[]) => call[0],
    ) as any[];
    expect(stepStarts.map((data) => data.route?.stage)).toEqual([
      "planner",
      "executor",
      "executor",
      "verifier",
    ]);
    expect(stepStarts.map((data) => data.model)).toEqual([
      "cloud-planner",
      "qwen2.5:7b",
      "qwen2.5:7b",
      "cloud-planner",
    ]);

    const persisted = (ctx.appendMessages as jest.Mock).mock.calls.flatMap(([messages]) => messages) as Message[];
    const toolCalls = persisted.flatMap((message) =>
      message.content.filter((block) => block.type === "tool-call"),
    );
    const toolResults = persisted.flatMap((message) =>
      message.content.filter((block) => block.type === "tool-result"),
    );
    expect(toolCalls.map((block) => block.toolCallId).sort()).toEqual(
      toolResults.map((block) => block.toolCallId).sort(),
    );
    expect(toolResults.map((block) => block.name)).toEqual(
      expect.arrayContaining([SUBMIT_EXECUTION_PLAN_TOOL, "write_file", FINISH_EXECUTION_TOOL]),
    );
  });

  it("Planner 第二次工具报错后不再请求第三次，且云端重试不带堆栈", async () => {
    const streams = [
      toolCallStream("read_file", { path: "first.ts" }, "planner-error-1"),
      toolCallStream("read_file", { path: "second.ts" }, "planner-error-2"),
      toolCallStream("read_file", { path: "third.ts" }, "planner-error-3"),
    ];
    const { mocks, ctx, run } = createComplexRouteHarness(streams);
    const firstStack = [
      "Traceback (most recent call last):",
      '  File "reader.py", line 42, in main',
      "    raise RuntimeError",
      "RuntimeError: permission denied",
    ].join("\n");
    mocks.toolExecutor.executeBatch.mockImplementation(async (requests: any[]) =>
      requests.map((request) => ({
        toolCallId: request.id,
        name: request.name,
        content: request.id === "planner-error-1"
          ? firstStack
          : "RuntimeError: second failure",
        isError: true,
      })),
    );

    const result = await run();
    const calls = (mocks.llmService.completions as any).mock.calls.map((call: any[]) => call[0]) as any[];
    expect(result.finishReason).toBe("stop");
    expect(calls).toHaveLength(2);
    expect(calls.every((call) => call.purpose === "model-route:planner")).toBe(true);
    expect(calls.every((call) => call.model === "cloud-planner")).toBe(true);
    expect(mocks.toolExecutor.executeBatch).toHaveBeenCalledTimes(2);

    const firstRetryWire = JSON.stringify(calls[1].messages);
    expect(firstRetryWire).toContain("[工具执行失败: RuntimeError: permission denied]");
    expect(firstRetryWire).not.toContain("Traceback");
    expect(firstRetryWire).not.toContain("reader.py");

    const persisted = (ctx.appendMessages as jest.Mock).mock.calls.flatMap(([messages]) => messages) as Message[];
    const persistedErrors = persisted.flatMap((message) => message.content)
      .filter((block) => block.type === "tool-result" && block.isError);
    expect(persistedErrors).toHaveLength(2);
    expect(persistedErrors[0]).toMatchObject({ content: firstStack });

    const failureEvent = mocks.publishedEvents.find((event) =>
      (event as any).type === "assistant/message" &&
      JSON.stringify((event as any).content).includes("2 次上限"),
    );
    expect(failureEvent).toMatchObject({
      metadata: { origin: "cloud_planner", finishReason: "stop" },
    });
    expect(mocks.publishedEvents.find((event) => event.type === "turn_end")).toMatchObject({
      finishReason: "stop",
      routeSummary: expect.objectContaining({
        done: true,
        stage: "planner",
        stopReason: "planner_tool_error_budget",
        plannerToolErrors: 2,
      }),
    });
  });

  it("Executor 文件缺失后直接失败收口，不再调用 finish 或 Verifier", async () => {
    const pyFileReadTool = { ...readTool, name: "py_file_read" };
    const streams = [
      toolCallStream(SUBMIT_EXECUTION_PLAN_TOOL, {
        goal: "读取接口文件",
        steps: ["读取 missing.ts 确认内容"],
        allowedTools: ["py_file_read"],
        successCriteria: ["获得文件内容"],
        constraints: ["文件不存在时立即停止"],
        expectedArtifacts: ["读取结果"],
      }, "missing-plan"),
      toolCallStream("py_file_read", { path: "missing.ts" }, "missing-read"),
    ];
    const { mocks, ctx, run } = createComplexRouteHarness(streams, [pyFileReadTool]);
    const fullError = [
      "Traceback (most recent call last):",
      '  File "file_read.py", line 20, in main',
      "    raise FileNotFoundError",
      "FileNotFoundError: 文件不存在: D:/workspace/session/missing.ts",
    ].join("\n");
    mocks.toolExecutor.executeBatch.mockResolvedValue([{
      toolCallId: "missing-read",
      name: "py_file_read",
      content: fullError,
      isError: true,
    }] as any);

    const result = await run();
    const calls = (mocks.llmService.completions as any).mock.calls.map((call: any[]) => call[0]) as any[];
    expect(result.finishReason).toBe("stop");
    expect(calls.map((call) => call.purpose)).toEqual([
      "model-route:planner",
      "model-route:executor",
    ]);
    expect(mocks.toolExecutor.executeBatch).toHaveBeenCalledTimes(1);

    const failureEvent = mocks.publishedEvents.find((event) =>
      (event as any).type === "assistant/message" &&
      (event as any).content?.[0]?.text === "[工具执行失败: 文件不在工作区]",
    );
    expect(failureEvent).toMatchObject({
      metadata: { origin: "local_executor", finishReason: "stop" },
    });
    expect(mocks.publishedEvents.find((event) => event.type === "turn_end")).toMatchObject({
      finishReason: "stop",
      routeSummary: expect.objectContaining({
        done: true,
        stage: "executor",
        stopReason: "file_not_found",
        result: expect.objectContaining({
          status: "failed",
          summary: "[工具执行失败: 文件不在工作区]",
        }),
      }),
    });

    const persisted = (ctx.appendMessages as jest.Mock).mock.calls.flatMap(([messages]) => messages) as Message[];
    expect(persisted.some((message) => message.content.some((block) =>
      block.type === "tool-result" && block.content === fullError,
    ))).toBe(true);
  });

  it("data-prep 文件缺失只调用本地模型并直接返回失败", async () => {
    const streams = [
      toolCallStream("py_data_prepare", { path: "D:/workspace/session/sales.xlsx" }, "missing-data"),
    ];
    const { mocks, run } = createDataRouteHarness(streams);
    mocks.toolExecutor.executeBatch.mockResolvedValue([{
      toolCallId: "missing-data",
      name: "py_data_prepare",
      content: "FileNotFoundError: 文件不存在: D:/workspace/session/sales.xlsx",
      isError: true,
    }] as any);

    const result = await run();
    const calls = (mocks.llmService.completions as any).mock.calls.map((call: any[]) => call[0]) as any[];
    expect(result.finishReason).toBe("stop");
    expect(calls).toHaveLength(1);
    expect(calls[0].purpose).toBe("model-route:data-prep");
    expect(mocks.toolExecutor.executeBatch).toHaveBeenCalledTimes(1);
    expect(mocks.publishedEvents.find((event) => event.type === "turn_end")).toMatchObject({
      routeSummary: expect.objectContaining({
        done: true,
        stage: "data-prep",
        stopReason: "file_not_found",
        dataPrep: expect.objectContaining({ status: "failed", reason: "file_not_found" }),
      }),
    });
  });

  it("data-prep 本地清洗→云端 Planner→本地 Executor→云端 Verifier 全链路", async () => {
    const streams = [
      textStream(JSON.stringify({
        name: "py_data_prepare",
        arguments: { path: "D:/workspace/session/sales.xlsx", share_full: false },
      })),
      toolCallStream(FINISH_EXECUTION_TOOL, {
        status: "completed",
        summary: "清洗完成",
        evidence: ["sales_cleaned.xlsx"],
        unfinished: [],
      }, "data-finish"),
      toolCallStream(SUBMIT_EXECUTION_PLAN_TOOL, {
        goal: "汇总清洗后的销售数据",
        steps: ["汇总清洗结果"],
        allowedTools: [],
        successCriteria: ["给出统计结论"],
        constraints: ["不读取原始文件"],
        expectedArtifacts: ["分析报告"],
      }, "data-plan"),
      toolCallStream(FINISH_EXECUTION_TOOL, {
        status: "completed",
        summary: "已汇总清洗特征",
        evidence: ["cloudContent"],
        unfinished: [],
      }, "executor-finish"),
      textStream(JSON.stringify({ pass: true, reason: "销售统计已完成。" })),
    ];
    const { mocks, ctx, orchestrator, run } = createDataRouteHarness(streams);
    mocks.toolExecutor.executeBatch.mockImplementation(async (requests: any[]) =>
      requests.map((request) => ({
        toolCallId: request.id,
        name: request.name,
        content: "LOCAL_FULL_NEEDLE 产物 D:/workspace/session/sales_cleaned.xlsx",
        cloudContent: JSON.stringify({ mode: "summary", sample: ["CLOUD_SAMPLE"] }),
        meta: {
          card: "data-prepare",
          cloudShare: "summary",
          source: { name: "sales.xlsx", rowsAfter: 10 },
          artifacts: [{ path: "workspace/sales_cleaned.xlsx", name: "sales_cleaned.xlsx" }],
        },
        isError: false,
      })),
    );

    const result = await run();
    expect(result.finishReason).toBe("stop");
    expect(orchestrator.decide).toHaveBeenCalledWith(expect.objectContaining({
      allowDirect: false,
      files: expect.arrayContaining([expect.objectContaining({ name: "sales.xlsx" })]),
    }));
    const calls = (mocks.llmService.completions as any).mock.calls.map((call: any[]) => call[0]) as any[];
    expect(calls.map((call) => call.purpose)).toEqual([
      "model-route:data-prep",
      "model-route:data-prep",
      "model-route:planner",
      "model-route:executor",
      "model-route:verifier",
    ]);
    expect(calls.map((call) => call.model)).toEqual([
      "qwen2.5:7b",
      "qwen2.5:7b",
      "cloud-planner",
      "qwen2.5:7b",
      "cloud-planner",
    ]);
    expect(calls[0].tools.map((tool: any) => tool.name)).toEqual([
      "py_data_prepare",
      "ask_user",
      FINISH_EXECUTION_TOOL,
    ]);
    expect(calls[0].system).toBe("stage:data-prep");
    const plannerWire = JSON.stringify(calls[2].messages);
    expect(plannerWire).toContain("CLOUD_SAMPLE");
    expect(plannerWire).not.toContain("LOCAL_FULL_NEEDLE");
    expect(plannerWire).not.toContain("D:/workspace/session/sales.xlsx");
    expect(plannerWire).not.toContain("sales_cleaned.xlsx");
    expect(plannerWire).not.toContain("路由交接");
    expect(calls[4].tools).toEqual([]);
    expect(calls[4].toolChoice).toBeUndefined();
    expect(calls[4].messages).toHaveLength(1);
    const verifierWire = JSON.stringify(calls[4].messages);
    expect(verifierWire).toContain("用户诉求：请清洗这个 Excel 并统计销售额");
    expect(verifierWire).toContain("最终生成结果：completed: 已汇总清洗特征");
    expect(verifierWire).not.toContain("CLOUD_SAMPLE");
    expect(verifierWire).not.toContain("LOCAL_FULL_NEEDLE");
    expect(mocks.toolExecutor.executeBatch).toHaveBeenCalledTimes(1);

    const toolEvent = mocks.publishedEvents.find((event) => event.type === "tool_calls_response");
    expect(toolEvent).toMatchObject({
      toolCallsResponse: [expect.objectContaining({
        name: "py_data_prepare",
        meta: expect.objectContaining({
          card: "data-prepare",
          cloudShare: "summary",
          artifacts: expect.any(Array),
        }),
      })],
    });
    const stepStarts = (ctx.appendStepStart as any).mock.calls.map((call: any[]) => call[0]);
    expect(stepStarts.map((step: any) => step.route?.stage)).toEqual([
      "data-prep",
      "data-prep",
      "planner",
      "executor",
      "verifier",
    ]);
    expect(stepStarts[0].route.debug).toMatchObject({
      toolCount: 3,
      hashes: { prompt: expect.any(String), tools: expect.any(String) },
      dataPrep: { status: "pending" },
    });
    expect(stepStarts[2].route.debug.dataPrep).toMatchObject({
      status: "completed",
      cloudShare: "summary",
      artifacts: [expect.objectContaining({ path: "workspace/sales_cleaned.xlsx" })],
    });
    expect(mocks.publishedEvents.find((event) => event.type === "turn_end")).toMatchObject({
      finishReason: "stop",
      routeSummary: expect.objectContaining({
        done: true,
        stage: "verifier",
        dataPrepSteps: 1,
        dataPrep: expect.objectContaining({ status: "completed", cloudShare: "summary" }),
      }),
    });
  });

  it("data-prep 清洗失败只调用本地模型并明确收口", async () => {
    const streams = [
      toolCallStream("py_data_prepare", { path: "D:/workspace/session/sales.xlsx" }, "data-fail"),
      toolCallStream(FINISH_EXECUTION_TOOL, {
        status: "failed",
        summary: "文件格式不受支持",
        evidence: [],
        unfinished: [],
      }, "data-fail-finish"),
    ];
    const { mocks, run } = createDataRouteHarness(streams);
    mocks.toolExecutor.executeBatch.mockResolvedValue([{
      toolCallId: "data-fail",
      name: "py_data_prepare",
      content: "不支持 .doc/.xls",
      isError: true,
    }] as any);

    const result = await run();
    const calls = (mocks.llmService.completions as any).mock.calls.map((call: any[]) => call[0]) as any[];
    expect(result.finishReason).toBe("stop");
    expect(calls.map((call) => call.model)).toEqual(["qwen2.5:7b", "qwen2.5:7b"]);
    expect(calls.every((call) => call.purpose === "model-route:data-prep")).toBe(true);
    expect(mocks.publishedEvents.find((event) => event.type === "turn_end")).toMatchObject({
      routeSummary: expect.objectContaining({
        stage: "data-prep",
        done: true,
        stopReason: "data_prepare_failed",
        dataPrep: expect.objectContaining({ status: "failed" }),
      }),
    });
  });

  it("data-prep 工具异常不进入云端，并只落一条可见失败说明", async () => {
    const streams = [
      toolCallStream("py_data_prepare", { path: "D:/workspace/session/sales.xlsx" }, "data-exception"),
    ];
    const { mocks, run } = createDataRouteHarness(streams);
    mocks.toolExecutor.executeBatch.mockRejectedValue(new Error("disk failed"));

    const result = await run();
    const calls = (mocks.llmService.completions as any).mock.calls.map((call: any[]) => call[0]) as any[];
    expect(result.finishReason).toBe("stop");
    expect(calls).toHaveLength(1);
    expect(calls[0].purpose).toBe("model-route:data-prep");
    const failureMessages = mocks.publishedEvents.filter((event) =>
      (event as any).type === "assistant/message" &&
      JSON.stringify((event as any).content).includes("本地数据准备已停止：data_prep_tool_exception"),
    );
    expect(failureMessages).toHaveLength(1);
    expect(failureMessages[0]).toMatchObject({
      metadata: { origin: "local_data_preparer", finishReason: "stop" },
    });
    expect(mocks.publishedEvents.find((event) => event.type === "turn_end")).toMatchObject({
      routeSummary: expect.objectContaining({
        stage: "data-prep",
        done: true,
        stopReason: "data_prep_tool_exception",
      }),
    });
  });

  it("auto 未命中复杂意图时使用轻量单模型请求且不发布双模型阶段", async () => {
    const mocks = createAllMocks({ llmGenerator: () => textStream("腾讯QQ 已成功启动。") });
    const ctx: any = mocks.sessionContext;
    const history: Message[] = Array.from({ length: 7 }, (_, index) => ({
      id: `u-${index + 1}`,
      role: "user",
      kind: "user",
      source: { kind: "user" },
      metadata: {},
      content: [{ type: "text", text: `turn-${index + 1}` }],
    }));
    const currentUser = history[history.length - 1];

    ctx.getHistory.mockResolvedValue(history);
    ctx.addUserMessage.mockResolvedValue({ messageId: currentUser.id, userMessage: currentUser });
    ctx.getSettings.mockReturnValue({ sceneMode: "daily" });
    ctx.getSystemText.mockReturnValue("很长的完整系统提示");
    ctx.getModelConfig.mockReturnValue(cloud);
    ctx.getModelRouting = jest.fn(() => ({
      mode: "auto",
      plannerModelId: cloud.id,
      executorModelId: local.id,
      maxExecutorSteps: 4,
      planner: cloud,
      executor: local,
    }));
    ctx.getResolvedPlugins.mockReturnValue([]);

    const engine = new AgentEngine(
      mocks.toolExecutor as any,
      mocks.llmService as any,
      {
        serial: jest.fn(async (_event: string, _payload: unknown, fallback: () => unknown) => fallback()),
        parallel: jest.fn(async () => []),
      } as any,
    );

    const result = await engine.run(ctx as any, {
      id: currentUser.id,
      content: "腾讯QQ",
    });

    expect(result.finishReason).toBe("stop");
    const calls = (mocks.llmService.completions as any).mock.calls.map((call: any[]) => call[0]) as any[];
    expect(calls).toHaveLength(1);
    expect(calls[0].system).toBe("很长的完整系统提示");
    const sent = JSON.stringify(calls[0].messages);
    expect(sent).toContain("turn-5");
    expect(sent).toContain("turn-7");
    expect(sent).not.toContain("turn-1");
    expect(sent).not.toContain("turn-4");
    expect(mocks.publishedEvents.filter((event) => event.type === "model_route")).toHaveLength(0);
    expect(mocks.publishedEvents.find((event) => event.type === "turn_start")?.routeSummary).toBeUndefined();
    expect(mocks.publishedEvents.find((event) => event.type === "turn_end")?.routeSummary).toBeUndefined();
  });

  it("未配置双模型时简单任务同样只发送最近 3 轮", async () => {
    const mocks = createAllMocks({ llmGenerator: () => textStream("你好，我在。") });
    const ctx: any = mocks.sessionContext;
    const history: Message[] = Array.from({ length: 6 }, (_, index) => ({
      id: `u-${index + 1}`,
      role: "user",
      kind: "user",
      source: { kind: "user" },
      metadata: {},
      content: [{ type: "text", text: `simple-turn-${index + 1}` }],
    }));
    const currentUser = history[history.length - 1];

    ctx.getHistory.mockResolvedValue(history);
    ctx.addUserMessage.mockResolvedValue({ messageId: currentUser.id, userMessage: currentUser });
    ctx.getSystemText.mockReturnValue("system");
    ctx.getModelConfig.mockReturnValue(cloud);
    ctx.getResolvedPlugins.mockReturnValue([]);

    const engine = new AgentEngine(
      mocks.toolExecutor as any,
      mocks.llmService as any,
      {
        serial: jest.fn(async (_event: string, _payload: unknown, fallback: () => unknown) => fallback()),
        parallel: jest.fn(async () => []),
      } as any,
    );

    await engine.run(ctx as any, { id: currentUser.id, content: "你好" });

    const calls = (mocks.llmService.completions as any).mock.calls.map((call: any[]) => call[0]) as any[];
    expect(calls).toHaveLength(1);
    const sent = JSON.stringify(calls[0].messages);
    expect(sent).toContain("simple-turn-4");
    expect(sent).toContain("simple-turn-6");
    expect(sent).not.toContain("simple-turn-3");
  });

  it("简单工具任务只调用本地 Executor，finish 后直接展示摘要", async () => {
    const streams = [
      toolCallStream("read_file", { path: "src/app.ts" }, "local-read"),
      toolCallStream(FINISH_EXECUTION_TOOL, {
        status: "completed",
        summary: "已读取 src/app.ts",
        evidence: ["src/app.ts"],
        unfinished: [],
      }, "local-finish"),
    ];
    const mocks = createAllMocks({ llmGenerator: () => streams.shift()! });
    const ctx: any = mocks.sessionContext;
    const userMessage: Message = {
      id: "local-user",
      role: "user",
      kind: "user",
      source: { kind: "user" },
      metadata: {},
      content: [{ type: "text", text: "读取 src/app.ts" }],
    };
    ctx.getHistory.mockResolvedValue([userMessage]);
    ctx.addUserMessage.mockResolvedValue({ messageId: userMessage.id, userMessage });
    ctx.getSettings.mockReturnValue({ sceneMode: "dev" });
    ctx.getModelConfig.mockReturnValue(cloud);
    ctx.getPromptAssemblyForRoute = jest.fn(async () => ({
      profile: "local-executor",
      systemText: "你是工具执行器。",
      cacheKey: "local-prompt-hash",
    }));
    ctx.getResolvedPlugins.mockReturnValue([{
      enabled: true,
      effective: "test",
      plugin: { id: "test", name: "Test", version: "1", description: "" },
      enabledTools: [readTool],
      allTools: [readTool],
      enabledToolKits: [],
      workspaceProviders: [],
      attachmentTypes: [],
      uiPages: [],
    }] as any);
    mocks.toolExecutor.executeBatch.mockImplementation(async (requests: any[]) =>
      requests.map((request) => ({
        toolCallId: request.id,
        name: request.name,
        content: "file content",
        isError: false,
      })),
    );
    const orchestrator = {
      decide: jest.fn(async (_input: unknown) => ({
        kind: "local",
        reason: "simple local",
        runtime: {
          mode: "on",
          executorModelId: local.id,
          maxExecutorSteps: 3,
          executor: local,
        },
        resolvedPlugins: ctx.getResolvedPlugins(),
      })),
    };
    const engine = new AgentEngine(
      mocks.toolExecutor as any,
      mocks.llmService as any,
      {
        serial: jest.fn(async (_event: string, _payload: unknown, fallback: () => unknown) => fallback()),
        parallel: jest.fn(async () => []),
      } as any,
      undefined,
      undefined,
      orchestrator as any,
    );

    const result = await engine.run(ctx as any, { id: userMessage.id, content: "读取 src/app.ts" });

    expect(result.finishReason).toBe("stop");
    expect(orchestrator.decide).toHaveBeenCalledWith(expect.objectContaining({ allowDirect: false }));
    const calls = (mocks.llmService.completions as any).mock.calls.map((call: any[]) => call[0]) as any[];
    expect(calls.map((call) => call.model)).toEqual(["qwen2.5:7b", "qwen2.5:7b"]);
    expect(calls.every((call) => call.system === "你是工具执行器。")).toBe(true);
    expect(calls[0].tools.map((tool: any) => tool.name)).toEqual(["read_file", FINISH_EXECUTION_TOOL]);
    expect(mocks.toolExecutor.executeBatch).toHaveBeenCalledTimes(1);

    const persisted = (ctx.appendMessages as jest.Mock).mock.calls.flatMap(([messages]) => messages) as Message[];
    expect(persisted.some((message) =>
      message.role === "assistant" &&
      message.content.some((block) => block.type === "text" && block.text === "已读取 src/app.ts"),
    )).toBe(true);
    const finalEvent = mocks.publishedEvents.find((event) => (event as any).type === "assistant/message");
    expect(finalEvent).toMatchObject({
      turnId: "turn-test-001",
      content: [{ type: "text", text: "已读取 src/app.ts" }],
      metadata: { origin: "local_executor", finishReason: "stop" },
    });
    const turnEnd = mocks.publishedEvents.find((event) => event.type === "turn_end");
    expect(turnEnd).toMatchObject({
      finishReason: "stop",
      routeSummary: expect.objectContaining({
        active: true,
        done: true,
        stage: "executor",
        stopReason: "local_completed",
      }),
    });
  });

  it("本地模型不可用时明确收口且不调用任何云端模型", async () => {
    const mocks = createAllMocks({
      llmGenerator: () => {
        throw new Error("LLM must not be called");
      },
    });
    const ctx: any = mocks.sessionContext;
    const userMessage: Message = {
      id: "unavailable-user",
      role: "user",
      kind: "user",
      source: { kind: "user" },
      metadata: {},
      content: [{ type: "text", text: "读取 src/app.ts" }],
    };
    ctx.getHistory.mockResolvedValue([userMessage]);
    ctx.addUserMessage.mockResolvedValue({ messageId: userMessage.id, userMessage });
    ctx.getModelConfig.mockReturnValue(cloud);
    const orchestrator = {
      decide: jest.fn(async (_input: unknown) => ({
        kind: "unavailable",
        reason: "未配置本地工具模型，不会静默改调云端。",
      })),
    };
    const engine = new AgentEngine(
      mocks.toolExecutor as any,
      mocks.llmService as any,
      {
        serial: jest.fn(async (_event: string, _payload: unknown, fallback: () => unknown) => fallback()),
        parallel: jest.fn(async () => []),
      } as any,
      undefined,
      undefined,
      orchestrator as any,
    );

    const result = await engine.run(ctx as any, { id: userMessage.id, content: "读取 src/app.ts" });

    expect(result.finishReason).toBe("local_model_unavailable");
    expect(mocks.llmService.completions).not.toHaveBeenCalled();
    expect(mocks.toolExecutor.executeBatch).not.toHaveBeenCalled();
    const persisted = (ctx.appendMessages as jest.Mock).mock.calls.flatMap(([messages]) => messages) as Message[];
    expect(persisted.some((message) =>
      message.role === "assistant" &&
      message.content.some((block) => block.type === "text" && block.text.includes("不会静默改调云端")),
    )).toBe(true);
  });
});
