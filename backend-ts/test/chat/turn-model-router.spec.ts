/// <reference types="jest" />

import { describe, expect, it, jest } from "@jest/globals";
import type { Message, ToolCallBlock } from "../../src/common/types/conversation.types";
import type { ModelConfig } from "../../src/modules/chat/session-context";
import { TurnModelRouter } from "../../src/modules/chat/turn-model-router";
import { isRealUserMessage } from "../../src/modules/chat/model-route-intent.util";
import { QWEN_EXECUTOR_GUARD } from "../../src/modules/llm-core/model-preset-library";
import {
  FINISH_EXECUTION_TOOL,
  SUBMIT_EXECUTION_PLAN_TOOL,
} from "../../src/modules/chat/model-route.protocol";

const cloud: ModelConfig = {
  id: "cloud:planner",
  modelName: "cloud-planner",
  name: "Cloud Planner",
  provider: { id: "cloud", type: "custom", apiUrl: "https://example.com" } as any,
  modelType: "text",
  thinkingEfforts: ["medium"],
  config: { features: ["tools"], temperature: 0.2, topP: 0.9, frequencyPenalty: 0 },
};

const local: ModelConfig = {
  id: "ollama:qwen",
  modelName: "qwen2.5:7b",
  name: "Qwen",
  provider: { id: "ollama", type: "ollama", apiUrl: "http://127.0.0.1:11434" } as any,
  modelType: "text",
  thinkingEfforts: ["none"],
  config: { features: ["tools"], temperature: 0.1, topP: 0.9, frequencyPenalty: 0 },
};

const readTool = {
  name: "read_file",
  description: "read",
  readOnly: true,
  parameters: { type: "object", properties: { path: { type: "string" } }, required: ["path"] },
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
const dataPrepareTool = {
  name: "py_data_prepare",
  description: "清洗 Word/Excel/CSV 并生成本地文件",
  readOnly: false,
  parameters: {
    type: "object",
    properties: {
      path: { type: "string" },
      sheet: { type: "string" },
      cleaning: { type: "object" },
      share_full: { type: "boolean" },
      sample_rows: { type: "number" },
      max_rows: { type: "number" },
    },
    required: ["path"],
  },
  handler: jest.fn(),
};
const askUserTool = {
  name: "ask_user",
  description: "询问用户",
  readOnly: true,
  parameters: {
    type: "object",
    properties: { questions: { type: "array" } },
    required: ["questions"],
  },
  handler: jest.fn(),
};
const plugins = [
  {
    enabled: true,
    effective: "test",
    plugin: { id: "test", name: "test", version: "1", description: "test" },
    enabledTools: [readTool, writeTool],
    allTools: [readTool, writeTool],
    enabledToolKits: [],
    workspaceProviders: [],
    attachmentTypes: [],
    uiPages: [],
  },
] as any;

const dataPlugins = [{
  ...plugins[0],
  enabledTools: [readTool, writeTool, dataPrepareTool, askUserTool],
  allTools: [readTool, writeTool, dataPrepareTool, askUserTool],
}] as any;

function user(text = "请重构项目代码并补充测试"): Message {
  return {
    id: "u1",
    role: "user",
    kind: "user",
    source: { kind: "user" },
    metadata: {},
    content: [{ type: "text", text }],
  };
}

function assistant(calls: ToolCallBlock[], extra: Partial<Message> = {}): Message {
  return {
    id: "a1",
    role: "assistant",
    kind: "model",
    source: { kind: "model", provider: "test", model: "test" },
    metadata: {},
    content: calls,
    ...extra,
  };
}

function call(name: string, args: unknown, id = "c1"): ToolCallBlock {
  return {
    type: "tool-call",
    toolCallId: id,
    name,
    arguments: typeof args === "string" ? args : JSON.stringify(args),
  };
}

function toolResult(toolCallId: string, name: string, isError = false): Message {
  return {
    id: `result-${toolCallId}`,
    role: "tool",
    kind: "model",
    source: { kind: "tool", toolCallId },
    metadata: {},
    content: [{ type: "tool-result", toolCallId, name, content: isError ? "failed" : "ok", isError }],
  };
}

function structuredToolResult(
  toolCallId: string,
  name: string,
  content: string,
  extra: Record<string, unknown> = {},
): Message {
  return {
    id: `result-${toolCallId}`,
    role: "tool",
    kind: "model",
    source: { kind: "tool", toolCallId },
    metadata: {},
    content: [{ type: "tool-result", toolCallId, name, content, ...extra } as any],
  };
}

function finishArgs(status: "completed" | "failed" = "completed") {
  return {
    status,
    summary: status === "completed" ? "清洗完成" : "清洗失败",
    evidence: status === "completed" ? ["py_data_prepare"] : [],
    unfinished: [],
  };
}

function makeDataRouter(options: { now?: () => number; sourcePaths?: string[] } = {}) {
  let id = 0;
  return new TurnModelRouter({
    runtime: {
      mode: "on",
      plannerModelId: cloud.id,
      executorModelId: local.id,
      maxExecutorSteps: 4,
      planner: cloud,
      executor: local,
    },
    userText: "请清洗这个 Excel 并统计销售数据",
    resolvedPlugins: dataPlugins,
    sceneMode: "analysis",
    generateMessageId: () => `m${++id}`,
    now: options.now,
    dataPreparation: true,
    dataSourcePaths: options.sourcePaths ?? ["D:/workspace/sales.xlsx"],
  });
}

function planArgs() {
  return {
    goal: "修复接口并补测试",
    steps: ["读取接口", "修改实现", "补充测试"],
    allowedTools: ["write_file"],
    successCriteria: ["测试通过"],
    constraints: ["不访问远程"],
    expectedArtifacts: ["源码", "测试"],
  };
}

function makeRouter(options: { mode?: "auto" | "on" | "off"; userText?: string; now?: () => number; resolvedPlugins?: any[] } = {}) {
  let id = 0;
  return new TurnModelRouter({
    runtime: {
      mode: options.mode ?? "on",
      plannerModelId: cloud.id,
      executorModelId: local.id,
      maxExecutorSteps: 4,
      planner: cloud,
      executor: local,
    },
    userText: options.userText ?? "请重构项目代码并补充测试",
    resolvedPlugins: options.resolvedPlugins ?? plugins,
    sceneMode: "dev",
    generateMessageId: () => `m${++id}`,
    now: options.now,
  });
}

describe("TurnModelRouter data-prep", () => {
  it("只广告清洗、询问和结束工具，并使用本地数据准备 Profile", () => {
    const router = makeDataRouter();
    const step = router.next([user("请清洗这个 Excel 并统计销售数据")])!;
    expect(step.stage).toBe("data-prep");
    expect(step.promptProfile).toBe("local-data-preparer");
    expect(step.modelConfig.id).toBe(local.id);
    expect(step.tools?.map((tool) => tool.name)).toEqual([
      "py_data_prepare",
      "ask_user",
      FINISH_EXECUTION_TOOL,
    ]);
    expect(step.allowedToolNames).toEqual(["py_data_prepare", "ask_user"]);
    expect(JSON.stringify(step.messages)).toContain("D:/workspace/sales.xlsx");
    expect(JSON.stringify(step.messages)).toContain("默认 share_full=false");
  });

  it("清洗成功后进入 Planner，云端只读 cloudContent 并剥离附件与本地路径", () => {
    const router = makeDataRouter();
    const first = router.next([user()])!;
    const prepare = router.handleAssistant(assistant([
      call("py_data_prepare", { path: "D:/workspace/sales.xlsx", share_full: false }, "prepare-1"),
    ]));
    expect(prepare.executableCalls).toHaveLength(1);
    router.observeToolResults([structuredToolResult(
      "prepare-1",
      "py_data_prepare",
      "LOCAL_FULL_NEEDLE 产物 D:/workspace/sales_cleaned.xlsx",
      {
        cloudContent: JSON.stringify({ mode: "summary", sample: ["CLOUD_SAMPLE"] }),
        meta: {
          source: { name: "sales.xlsx", rowsAfter: 10 },
          artifacts: [{ path: "workspace/sales_cleaned.xlsx" }],
          cloudShare: "summary",
        },
      },
    )]);
    const handoff = router.handleAssistant(assistant([
      call(FINISH_EXECUTION_TOOL, finishArgs(), "finish-1"),
    ]));
    expect(handoff.shouldContinue).toBe(true);
    expect(router.getStage()).toBe("planner");
    expect(router.getSummary()).toMatchObject({
      dataPrepSteps: 1,
      executorSteps: 0,
      dataPrep: { status: "completed", cloudShare: "summary" },
    });

    const attachedUser: Message = {
      ...user(),
      content: [
        { type: "text", text: "请清洗这个 Excel" },
        {
          type: "file",
          attachment: {
            mediaType: "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet",
            bytes: 100,
            name: "sales.xlsx",
            url: "D:/workspace/sales.xlsx",
            refType: "local",
          },
        },
      ],
    };
    const planner = router.next([
      attachedUser,
      assistant([call("py_data_prepare", { path: "D:/workspace/sales.xlsx", share_full: false }, "prepare-1")]),
      structuredToolResult(
        "prepare-1",
        "py_data_prepare",
        "LOCAL_FULL_NEEDLE",
        { cloudContent: JSON.stringify({ mode: "summary", sample: ["CLOUD_SAMPLE"] }) },
      ),
    ])!;
    const wire = JSON.stringify(planner.messages);
    expect(wire).toContain("CLOUD_SAMPLE");
    expect(wire).not.toContain("LOCAL_FULL_NEEDLE");
    expect(wire).not.toContain("D:/workspace/sales.xlsx");
    expect(wire).not.toContain("sales_cleaned.xlsx");
  });

  it("Planner 无状态接力只保留初始 Query 和数据准备结果，不泄漏本地路径", () => {
    const router = makeDataRouter();
    const history = [user("请清洗这个 Excel 并统计销售数据")];
    router.next(history);
    const prepare = assistant([
      call("py_data_prepare", { path: "D:/workspace/sales.xlsx", share_full: false }, "prepare-path"),
    ]);
    history.push(prepare);
    router.handleAssistant(prepare);
    const prepared = structuredToolResult(
      "prepare-path",
      "py_data_prepare",
      "清洗完成",
      { cloudContent: JSON.stringify({ mode: "summary", sample: ["CLOUD_SAMPLE"] }) },
    );
    history.push(prepared);
    router.observeToolResults([prepared]);
    const finish = assistant([call(FINISH_EXECUTION_TOOL, {
      ...finishArgs(),
      summary: "清洗完成 D:/workspace/sales.xlsx；产物 data-prepared/run/sales_cleaned.csv",
      evidence: ["D:/workspace/sales.xlsx", "data-prepared/run/sales_cleaned.csv"],
    }, "finish-path")]);
    history.push(finish);
    router.handleAssistant(finish);

    const planner = router.next(history)!;
    const wire = JSON.stringify(planner.messages);
    expect(wire).toContain("CLOUD_SAMPLE");
    expect(wire).toContain("请清洗这个 Excel 并统计销售数据");
    expect(wire).not.toContain("D:/workspace/sales.xlsx");
    expect(wire).not.toContain("data-prepared/run/sales_cleaned.csv");
    expect(wire).not.toContain("finish-path");
  });

  it("清洗失败直接收口，不进入 Planner", () => {
    const router = makeDataRouter();
    router.next([user()]);
    const decision = router.handleAssistant(assistant([
      call(FINISH_EXECUTION_TOOL, finishArgs("failed"), "finish-failed"),
    ]));
    expect(decision.shouldContinue).toBe(false);
    expect(decision.finalText).toBe("清洗失败");
    expect(router.isDone()).toBe(true);
    expect(router.next([user()])).toBeNull();
    expect(router.getSummary()).toMatchObject({
      stage: "data-prep",
      dataPrep: { status: "failed", reason: "data_prepare_failed" },
    });
  });

  it("未授权完整上云被拒，摘要回答不会解锁完整模式", () => {
    const router = makeDataRouter();
    router.next([user()]);
    const denied = router.handleAssistant(assistant([
      call("py_data_prepare", { path: "D:/workspace/sales.xlsx", share_full: true }, "full-1"),
    ]));
    expect(denied.executableCalls).toHaveLength(0);
    expect(JSON.stringify(denied.toolParts)).toContain("尚未获得用户明确授权");

    const ask = router.handleAssistant(assistant([
      call("ask_user", { questions: [{ question: "云端接收范围？", options: ["仅摘要（推荐）", "完整清洗文件上云"] }] }, "ask-1"),
    ]));
    expect(ask.executableCalls).toHaveLength(1);
    router.observeToolResults([structuredToolResult(
      "ask-1",
      "ask_user",
      "用户选择仅摘要",
      { meta: { answers: [{ id: "q1", selected: ["仅摘要（推荐）"] }] } },
    )]);
    const stillDenied = router.handleAssistant(assistant([
      call("py_data_prepare", { path: "D:/workspace/sales.xlsx", share_full: true }, "full-2"),
    ]));
    expect(stillDenied.executableCalls).toHaveLength(0);
    expect(JSON.stringify(stillDenied.toolParts)).toContain("尚未获得用户明确授权");
  });

  it("用户明确选择完整清洗文件上云后才允许 share_full=true", () => {
    const router = makeDataRouter();
    router.next([user()]);
    const ask = router.handleAssistant(assistant([
      call("ask_user", { questions: [{ question: "云端接收范围？", options: ["仅摘要（推荐）", "完整清洗文件上云"] }] }, "ask-full"),
    ]));
    router.observeToolResults([structuredToolResult(
      "ask-full",
      "ask_user",
      "用户选择完整清洗文件上云",
      { meta: { answers: [{ id: "q1", selected: ["完整清洗文件上云"] }] } },
    )]);
    const allowed = router.handleAssistant(assistant([
      call("py_data_prepare", { path: "D:/workspace/sales.xlsx", share_full: true }, "full-ok"),
    ]));
    expect(allowed.executableCalls).toHaveLength(1);
    expect(JSON.stringify(router.next([user()])?.messages)).toContain("已授权");
  });

  it("Verifier 不会收到 Executor 读取或写入的本地数据内容", () => {
    const router = makeDataRouter();
    router.next([user()]);
    const prepare = router.handleAssistant(assistant([
      call("py_data_prepare", { path: "D:/workspace/sales.xlsx", share_full: false }, "prepare-1"),
    ]));
    router.observeToolResults([structuredToolResult(
      "prepare-1",
      "py_data_prepare",
      "ok",
      { cloudContent: JSON.stringify({ mode: "summary", sample: ["CLOUD_SAMPLE"] }) },
    )]);
    router.handleAssistant(assistant([call(FINISH_EXECUTION_TOOL, finishArgs(), "finish-1")]));
    router.next([user()]);
    router.handleAssistant(assistant([call(SUBMIT_EXECUTION_PLAN_TOOL, {
      ...planArgs(),
      steps: ["读取清洗文件并写报告"],
      allowedTools: ["read_file", "write_file"],
    }, "plan-1")]));
    router.next([user()]);
    const read = router.handleAssistant(assistant([
      call("read_file", { path: "workspace/sales_cleaned.xlsx" }, "read-1"),
    ]));
    expect(read.executableCalls).toHaveLength(1);
    router.observeToolResults([structuredToolResult(
      "read-1",
      "read_file",
      "LOCAL_RAW_ROW_NEEDLE",
    )]);
    router.handleAssistant(assistant([call(FINISH_EXECUTION_TOOL, finishArgs(), "finish-2")]));
    const verifier = router.next([
      user(),
      assistant([call("read_file", { path: "workspace/sales_cleaned.xlsx" }, "read-1")]),
      structuredToolResult("read-1", "read_file", "LOCAL_RAW_ROW_NEEDLE"),
      assistant([call("write_file", { path: "workspace/report.md", content: "LOCAL_RAW_ROW_NEEDLE" }, "write-1")]),
      structuredToolResult("write-1", "write_file", "written"),
    ])!;
    expect(verifier.stage).toBe("verifier");
    expect(verifier.tools).toEqual([]);
    expect(verifier.allowedToolNames).toEqual([]);
    expect(verifier.resolvedPlugins).toEqual([]);
    expect(verifier.toolChoice).toBeUndefined();
    expect(verifier.messages).toHaveLength(1);
    const wire = JSON.stringify(verifier.messages);
    expect(wire).not.toContain("LOCAL_RAW_ROW_NEEDLE");
    expect(wire).not.toContain("workspace/sales_cleaned.xlsx");
    expect(wire).not.toContain("workspace/report.md");
    expect(wire).toContain("用户诉求");
    expect(wire).toContain("最终生成结果");
  });
});

describe("TurnModelRouter 三道锁", () => {
  it("文件缺失后立即失败收口，并封锁同路径读取别名与清洗/搜索绕过", () => {
    const pyFileReadTool = { ...readTool, name: "py_file_read" };
    const nativeReadTool = {
      ...readTool,
      name: "read",
      parameters: {
        type: "object",
        properties: { file_path: { type: "string" } },
        required: ["file_path"],
      },
    };
    const searchTool = {
      ...readTool,
      name: "py_search",
      parameters: {
        type: "object",
        properties: { pattern: { type: "string" }, path: { type: "string" } },
        required: ["pattern"],
      },
    };
    const lockTools = [pyFileReadTool, nativeReadTool, dataPrepareTool, searchTool];
    const router = makeRouter({
      resolvedPlugins: [{ ...plugins[0], enabledTools: lockTools, allTools: lockTools }],
    });
    router.next([user()]);
    router.handleAssistant(assistant([call(SUBMIT_EXECUTION_PLAN_TOOL, {
      ...planArgs(),
      steps: ["读取 missing.ts 确认内容"],
      allowedTools: lockTools.map((tool) => tool.name),
    }, "lock-plan")]));
    const executor = router.next([user()])!;
    expect(executor.allowedToolNames).toEqual(["py_file_read", "read"]);

    const first = router.handleAssistant(assistant([
      call("py_file_read", { path: "missing.ts" }, "missing-read"),
    ]));
    expect(first.executableCalls).toHaveLength(1);
    const fullError = [
      "Traceback (most recent call last):",
      '  File "file_read.py", line 20, in main',
      "    raise FileNotFoundError",
      "FileNotFoundError: 文件不存在: D:/workspace/missing.ts",
    ].join("\n");
    const failed = structuredToolResult("missing-read", "py_file_read", fullError, {
      isError: true,
      cloudContent: "CLOUD_FULL_ERROR_NEEDLE",
    });
    router.observeToolResults([failed]);

    expect(router.isDone()).toBe(true);
    expect(router.getStage()).toBe("executor");
    expect(router.getSummary()).toMatchObject({
      stopReason: "file_not_found",
      result: { status: "failed", summary: "[工具执行失败: 文件不在工作区]" },
    });
    expect(router.next([user()])).toBeNull();
    expect(failed.content[0]).toMatchObject({ content: fullError });

    const aliasRetry = router.handleAssistant(assistant([
      call("read", { file_path: "missing.ts" }, "alias-read"),
    ]));
    expect(aliasRetry.executableCalls).toEqual([]);
    expect(aliasRetry.toolParts[0].content[0]).toMatchObject({
      isError: true,
      content: "[工具执行失败: 文件不在工作区]",
    });

    const bypass = router.handleAssistant(assistant([
      call("py_data_prepare", { path: "missing.ts" }, "prepare-bypass"),
      call("py_search", { pattern: "missing" }, "search-bypass"),
    ]));
    expect(bypass.executableCalls).toEqual([]);
    expect(bypass.toolParts).toHaveLength(2);
    expect(bypass.toolParts.every((message) =>
      message.content[0].type === "tool-result" &&
      message.content[0].isError &&
      message.content[0].content === "[工具执行失败: 文件不在工作区]",
    )).toBe(true);
  });

  it("普通工具失败也会记录签名，相同参数重试不再进入执行器", () => {
    const router = makeRouter();
    router.next([user()]);
    router.handleAssistant(assistant([call(SUBMIT_EXECUTION_PLAN_TOOL, planArgs(), "plan")]));
    router.next([user()]);

    const first = router.handleAssistant(assistant([
      call("write_file", { path: "a.ts", content: "x" }, "failed-write"),
    ]));
    expect(first.executableCalls).toHaveLength(1);
    router.observeToolResults([structuredToolResult(
      "failed-write",
      "write_file",
      "Tool execution failed: disk failed",
      { isError: true },
    )]);
    expect(router.isDone()).toBe(false);

    const retry = router.handleAssistant(assistant([
      call("write_file", { content: "x", path: "a.ts" }, "failed-write-retry"),
    ]));
    expect(retry.executableCalls).toEqual([]);
    expect(JSON.stringify(retry.toolParts)).toContain("禁止重复");
    expect(router.getExecutorSteps()).toBe(1);
  });

  it.each([
    "FileNotFoundError: 文件不存在: D:/workspace/sales.xlsx",
    "Error: ENOENT: no such file or directory",
    "PermissionError: 路径 D:/outside/sales.xlsx 不在当前会话工作区内",
  ])("data-prep 缺失文件错误直接收口且不进入 Planner：%s", (errorText) => {
    const router = makeDataRouter();
    router.next([user("请清洗这个 Excel 并统计销售数据")]);
    const prepare = router.handleAssistant(assistant([
      call("py_data_prepare", { path: "D:/workspace/sales.xlsx" }, "missing-prepare"),
    ]));
    expect(prepare.executableCalls).toHaveLength(1);
    router.observeToolResults([structuredToolResult(
      "missing-prepare",
      "py_data_prepare",
      errorText,
      { isError: true },
    )]);

    expect(router.isDone()).toBe(true);
    expect(router.getStage()).toBe("data-prep");
    expect(router.next([user()])).toBeNull();
    expect(router.getSummary()).toMatchObject({
      stopReason: "file_not_found",
      dataPrep: { status: "failed", reason: "file_not_found" },
      result: { status: "failed", summary: "[工具执行失败: 文件不在工作区]" },
    });
  });

  it("Planner 成功结果不会清零全局错误预算，第二次报错后终止", () => {
    const router = makeRouter();
    const history: Message[] = [user()];
    router.next(history);

    const firstCall = assistant([call("read_file", { path: "first.ts" }, "planner-error-1")]);
    history.push(firstCall);
    router.handleAssistant(firstCall);
    const firstError = structuredToolResult(
      "planner-error-1",
      "read_file",
      "Traceback (most recent call last):\n  STACK_DETAIL_NEEDLE\nRuntimeError: permission denied",
      { isError: true },
    );
    history.push(firstError);
    router.observeToolResults([firstError], "planner");
    expect(router.isDone()).toBe(false);
    expect(router.getSummary().plannerToolErrors).toBe(1);

    const retry = router.next(history)!;
    const retryWire = JSON.stringify(retry.messages);
    expect(retryWire).toContain("[工具执行失败: RuntimeError: permission denied]");
    expect(retryWire).not.toContain("STACK_DETAIL_NEEDLE");
    expect(retryWire).not.toContain("Traceback");

    const successCall = assistant([call("read_file", { path: "second.ts" }, "planner-success")]);
    history.push(successCall);
    router.handleAssistant(successCall);
    const success = structuredToolResult("planner-success", "read_file", "ok");
    history.push(success);
    router.observeToolResults([success], "planner");
    expect(router.getSummary().plannerToolErrors).toBe(1);

    const secondCall = assistant([call("read_file", { path: "third.ts" }, "planner-error-2")]);
    history.push(secondCall);
    router.handleAssistant(secondCall);
    router.observeToolResults([structuredToolResult(
      "planner-error-2",
      "read_file",
      "RuntimeError: second failure",
      { isError: true },
    )], "planner");

    expect(router.isDone()).toBe(true);
    expect(router.next(history)).toBeNull();
    expect(router.getSummary()).toMatchObject({
      stage: "planner",
      stopReason: "planner_tool_error_budget",
      plannerToolErrors: 2,
      result: {
        status: "failed",
        summary: expect.stringContaining("2 次上限"),
      },
    });
    expect(router.getSummary().result?.summary).toContain("second failure");
    expect(firstError.content[0]).toMatchObject({
      content: expect.stringContaining("STACK_DETAIL_NEEDLE"),
    });
  });

  it("Planner 控制协议错误与真实工具业务错误共用两次预算", () => {
    const router = makeRouter();
    const history: Message[] = [user()];
    router.next(history);
    const invalidPlan = assistant([call(SUBMIT_EXECUTION_PLAN_TOOL, {
      ...planArgs(),
      steps: ["步骤 1", "步骤 2", "步骤 3", "步骤 4", "步骤 5"],
    }, "invalid-plan")]);
    history.push(invalidPlan);
    const rejected = router.handleAssistant(invalidPlan);
    history.push(...rejected.toolParts);
    router.observeToolResults(rejected.toolParts, "planner");
    expect(router.getSummary().plannerToolErrors).toBe(1);
    expect(router.isDone()).toBe(false);

    router.next(history);
    const read = assistant([call("read_file", { path: "src/app.ts" }, "business-error")]);
    history.push(read);
    router.handleAssistant(read);
    router.observeToolResults([structuredToolResult(
      "business-error",
      "read_file",
      "Tool execution failed: read failed",
      { isError: true },
    )], "planner");

    expect(router.isDone()).toBe(true);
    expect(router.getSummary()).toMatchObject({
      plannerToolErrors: 2,
      stopReason: "planner_tool_error_budget",
    });
    expect(router.next(history)).toBeNull();
  });

  it("云端错误投影只发送一句摘要，不采用 cloudContent 或完整堆栈", () => {
    const router = makeRouter();
    const fullError = [
      "Traceback (most recent call last):",
      '  File "file_read.py", line 20, in main',
      "    raise FileNotFoundError",
      "FileNotFoundError: 文件不存在: D:/workspace/missing.ts",
    ].join("\n");
    const history = [
      user(),
      assistant([call("read_file", { path: "missing.ts" }, "cloud-missing")]),
      structuredToolResult("cloud-missing", "read_file", fullError, {
        isError: true,
        cloudContent: "CLOUD_FULL_ERROR_NEEDLE",
      }),
    ];

    const planner = router.next(history)!;
    const wire = JSON.stringify(planner.messages);
    expect(wire).toContain("[工具执行失败: 文件不在工作区]");
    expect(wire).not.toContain("Traceback");
    expect(wire).not.toContain("file_read.py");
    expect(wire).not.toContain("CLOUD_FULL_ERROR_NEEDLE");
    expect(history[2].content[0]).toMatchObject({ content: fullError });
  });
});

describe("TurnModelRouter", () => {
  it("auto 模式只对复杂代码意图启用", () => {
    expect(makeRouter({ mode: "auto", userText: "你好" }).isActive()).toBe(false);
    expect(makeRouter({ mode: "auto" }).isActive()).toBe(true);
    expect(makeRouter({ mode: "off" }).isActive()).toBe(false);
  });

  it("Planner 提交计划后只给 Executor 计划授权工具", () => {
    const router = makeRouter();
    const planner = router.next([user()])!;
    expect(planner.stage).toBe("planner");
    expect(planner.toolChoice).toBe("required");
    expect(planner.tools?.map((tool) => tool.name)).toEqual(
      expect.arrayContaining(["read_file", SUBMIT_EXECUTION_PLAN_TOOL]),
    );
    expect(planner.tools?.map((tool) => tool.name)).not.toContain("write_file");
    expect(planner.promptProfile).toBe("cloud-planner");
    expect(planner.systemPrompt).toBe("");
    expect(JSON.stringify(planner.messages)).toContain("最多 4 步");

    const decision = router.handleAssistant(assistant([call(SUBMIT_EXECUTION_PLAN_TOOL, planArgs())]));
    expect(decision.shouldContinue).toBe(true);
    expect(decision.toolParts).toHaveLength(1);

    const executor = router.next([user()])!;
    expect(executor.stage).toBe("executor");
    expect(executor.allowedToolNames).toEqual(["write_file"]);
    expect(executor.tools?.map((tool) => tool.name)).toEqual(
      expect.arrayContaining(["write_file", FINISH_EXECUTION_TOOL]),
    );
    expect(executor.tools?.find((tool) => tool.name === "write_file")?.parameters).toMatchObject({
      additionalProperties: false,
    });
    expect(executor.modelConfig.config).toMatchObject(QWEN_EXECUTOR_GUARD);
    expect(executor.toolChoice).toEqual({
      type: "function",
      function: { name: "write_file" },
    });
    expect(executor.promptProfile).toBe("local-executor");
    expect(executor.systemPrompt).toBe("");
    expect(JSON.stringify(executor.messages)).toContain("successCriteria 和 constraints");
    expect(JSON.stringify(executor.messages)).toContain("old_text/old_string");
    expect(JSON.stringify(executor.messages)).toContain("不得虚构证据");
  });

  it("Planner 未提交计划时先纠正一次，再次缺失才收口", () => {
    const router = makeRouter();
    router.next([user()]);
    const noPlan: Message = {
      ...assistant([]),
      content: [{ type: "text", text: "我先说明一下处理思路。" }],
    };

    const first = router.handleAssistant(noPlan);
    expect(first.shouldContinue).toBe(true);
    expect(first.injectedMessages).toHaveLength(1);
    expect(JSON.stringify(first.injectedMessages)).toContain("submit_execution_plan");
    expect(router.getStage()).toBe("planner");
    expect(router.isDone()).toBe(false);

    const second = router.handleAssistant(noPlan);
    expect(second.shouldContinue).toBe(false);
    expect(second.reason).toBe("planner_no_plan");
    expect(router.isDone()).toBe(true);
  });

  it("Executor 按当前计划步骤收窄工具并在成功后推进", () => {
    const router = makeRouter();
    router.next([user()]);
    router.handleAssistant(assistant([call(SUBMIT_EXECUTION_PLAN_TOOL, {
      ...planArgs(),
      steps: ["用 read_file 读取 src/app.ts", "用 write_file 写入 out/result.txt"],
      allowedTools: ["read_file", "write_file"],
    })]));

    const readStep = router.next([user()])!;
    expect(readStep.allowedToolNames).toEqual(["read_file"]);
    expect(JSON.stringify(readStep.messages)).toContain("当前步骤 1/2");
    const read = router.handleAssistant(assistant([
      call("read_file", { path: "src/app.ts" }, "read-1"),
    ]));
    expect(read.executableCalls).toHaveLength(1);
    router.observeToolResults([toolResult("read-1", "read_file")]);

    const writeStep = router.next([user()])!;
    expect(writeStep.allowedToolNames).toEqual(["write_file"]);
    expect(JSON.stringify(writeStep.messages)).toContain("当前步骤 2/2");
    const write = router.handleAssistant(assistant([
      call("write_file", { path: "out/result.txt", content: "ok" }, "write-1"),
    ]));
    expect(write.executableCalls).toHaveLength(1);
    router.observeToolResults([toolResult("write-1", "write_file")]);

    const finishStep = router.next([user()])!;
    expect(finishStep.allowedToolNames).toEqual([]);
    expect(finishStep.tools?.map((tool) => tool.name)).toEqual([FINISH_EXECUTION_TOOL]);
    expect(finishStep.toolChoice).toEqual({
      type: "function",
      function: { name: FINISH_EXECUTION_TOOL },
    });
    expect(JSON.stringify(finishStep.messages)).toContain("执行契约已完成");
  });

  it("Planner 拒绝超过执行预算的契约并允许修正后重试", () => {
    const router = makeRouter();
    const planner = router.next([user()])!;
    expect(JSON.stringify(planner.messages)).toContain("最多 4 步");

    const rejected = router.handleAssistant(assistant([call(SUBMIT_EXECUTION_PLAN_TOOL, {
      ...planArgs(),
      steps: ["步骤 1", "步骤 2", "步骤 3", "步骤 4", "步骤 5"],
    })]));
    expect(rejected.executableCalls).toHaveLength(0);
    expect(rejected.toolParts[0].content[0]).toMatchObject({ isError: true });
    expect(JSON.stringify(rejected.toolParts)).toContain("超过本轮执行预算 4 步");
    expect(router.getStage()).toBe("planner");

    const retry = router.handleAssistant(assistant([call(SUBMIT_EXECUTION_PLAN_TOOL, planArgs(), "retry")]));
    expect(retry.toolParts[0].content[0]).toMatchObject({ isError: false });
    expect(router.getStage()).toBe("executor");
  });

  it("Executor 识别中文步骤意图并忽略括号中的负向工具提及", () => {
    const editTool = { ...writeTool, name: "edit", description: "edit" };
    const routePlugins = [{
      ...plugins[0],
      enabledTools: [readTool, editTool],
      allTools: [readTool, editTool],
    }];
    const router = makeRouter({ resolvedPlugins: routePlugins });
    router.next([user()]);
    router.handleAssistant(assistant([call(SUBMIT_EXECUTION_PLAN_TOOL, {
      ...planArgs(),
      steps: [
        "读取 src/app.ts 确认现状（仅阅读，不修复）",
        "直接调用 edit 替换语法错误（不要再 read_file）",
        "再次读取 src/app.ts 确认修复结果",
      ],
      allowedTools: ["read_file", "edit"],
    })]));

    const readStep = router.next([user()])!;
    expect(readStep.allowedToolNames).toEqual(["read_file"]);
    router.handleAssistant(assistant([call("read_file", { path: "src/app.ts" }, "zh-read-1")]));
    router.observeToolResults([toolResult("zh-read-1", "read_file")]);

    const editStep = router.next([user()])!;
    expect(editStep.allowedToolNames).toEqual(["edit"]);
    router.handleAssistant(assistant([call("edit", { path: "src/app.ts", content: "fixed" }, "zh-edit-1")]));
    router.observeToolResults([toolResult("zh-edit-1", "edit")]);

    const verifyStep = router.next([user()])!;
    expect(verifyStep.allowedToolNames).toEqual(["read_file"]);
  });

  it("Executor 单步只执行第一个工具，其余调用生成错误结果", () => {
    const router = makeRouter();
    router.next([user()]);
    router.handleAssistant(assistant([call(SUBMIT_EXECUTION_PLAN_TOOL, planArgs())]));
    router.next([user()]);

    const decision = router.handleAssistant(
      assistant([
        call("write_file", { path: "a.ts", content: "x" }, "c1"),
        call("write_file", { path: "b.ts", content: "y" }, "c2"),
      ]),
    );
    expect(decision.executableCalls).toHaveLength(1);
    expect(decision.toolParts).toHaveLength(1);
    expect(decision.toolParts[0].content[0]).toMatchObject({
      type: "tool-result",
      toolCallId: "c2",
      isError: true,
    });
    expect(router.getExecutorSteps()).toBe(1);
  });

  it("Executor 参数错误一次后可修复，第二次进入 Verifier", () => {
    const router = makeRouter();
    router.next([user()]);
    router.handleAssistant(assistant([call(SUBMIT_EXECUTION_PLAN_TOOL, planArgs())]));
    router.next([user()]);

    const first = router.handleAssistant(assistant([call("write_file", {}, "c1")]));
    expect(first.executableCalls).toHaveLength(0);
    expect(router.getStage()).toBe("executor");

    router.next([user()]);
    const second = router.handleAssistant(assistant([call("write_file", {}, "c2")]));
    expect(second.reason).toBe("invalid_arguments");
    expect(router.getStage()).toBe("verifier");
  });

  it("Executor 提示词覆盖真实工具别名和工作区相对路径", () => {
    const names = ["write", "edit", "read", "grep", "py_file_write", "py_file_replace", "py_file_read", "py_search"];
    const tools = names.map((name) => ({
      name,
      description: name,
      readOnly: ["read", "grep", "py_file_read", "py_search"].includes(name),
      parameters: { type: "object", properties: {}, required: [] },
      handler: jest.fn(),
    }));
    const aliasPlugins = [{ ...plugins[0], enabledTools: tools, allTools: tools }];
    const router = makeRouter({ resolvedPlugins: aliasPlugins });
    router.next([user()]);
    router.handleAssistant(assistant([call(SUBMIT_EXECUTION_PLAN_TOOL, {
      ...planArgs(),
      allowedTools: names,
    })]));
    const executor = router.next([user()])!;
    expect(JSON.stringify(executor.messages)).toContain("当前契约授权 write/py_file_write");
    expect(JSON.stringify(executor.messages)).toContain("当前契约授权 edit/py_file_replace");
    expect(JSON.stringify(executor.messages)).toContain("当前契约授权 read/py_file_read");
    expect(JSON.stringify(executor.messages)).toContain("当前契约授权 grep/py_search");
    expect(JSON.stringify(executor.messages)).toContain("相对路径");
    expect(JSON.stringify(executor.messages)).toContain("当前会话工作区");
  });

  it("Executor 拒绝重复的成功调用并防止重复耗尽预算", () => {
    const router = makeRouter();
    router.next([user()]);
    router.handleAssistant(assistant([call(SUBMIT_EXECUTION_PLAN_TOOL, planArgs())]));
    router.next([user()]);

    const first = router.handleAssistant(assistant([
      call("write_file", { path: "a.ts", content: "x" }, "c1"),
    ]));
    expect(first.executableCalls).toHaveLength(1);
    router.observeToolResults([toolResult("c1", "write_file")]);

    const duplicate = router.handleAssistant(assistant([
      call("write_file", { content: "x", path: "a.ts" }, "c2"),
    ]));
    expect(duplicate.executableCalls).toHaveLength(0);
    expect(duplicate.toolParts[0].content[0]).toMatchObject({ isError: true });
    expect(JSON.stringify(duplicate.toolParts)).toContain("禁止重复");
    expect(router.getExecutorSteps()).toBe(1);

    const repeated = router.handleAssistant(assistant([
      call("write_file", { path: "a.ts", content: "x" }, "c3"),
    ]));
    expect(repeated.reason).toBe("executor_duplicate_tool_call");
    expect(router.getStage()).toBe("verifier");
  });

  it("Executor 空响应先纠正再收口到 Verifier", () => {
    const router = makeRouter();
    router.next([user()]);
    router.handleAssistant(assistant([call(SUBMIT_EXECUTION_PLAN_TOOL, planArgs())]));
    expect(router.next([user()])?.stage).toBe("executor");

    const first = router.handleAssistant(assistant([]));
    expect(first.shouldContinue).toBe(true);
    expect(first.injectedMessages).toHaveLength(1);
    expect(router.getStage()).toBe("executor");

    const second = router.handleAssistant(assistant([]));
    expect(second.shouldContinue).toBe(true);
    expect(second.reason).toBe("executor_no_tool_call");
    expect(router.getStage()).toBe("verifier");
    expect(router.getSummary().result?.status).toBe("partial");
  });

  it("Verifier 自然完成时保留本地超时停止原因", () => {
    const router = makeRouter();
    router.next([user()]);
    router.handleAssistant(assistant([call(SUBMIT_EXECUTION_PLAN_TOOL, planArgs())]));
    router.next([user()]);
    router.stopExecutor("local_model_timeout");
    expect(router.next([user()])?.stage).toBe("verifier");

    const decision = router.handleAssistant(assistant([]));
    expect(decision.shouldContinue).toBe(false);
    expect(router.getSummary().stopReason).toBe("local_model_timeout");
  });

  it("Executor 达到 120 秒预算后自动进入 Verifier", () => {
    let now = 1000;
    const router = makeRouter({ now: () => now });
    router.next([user()]);
    router.handleAssistant(assistant([call(SUBMIT_EXECUTION_PLAN_TOOL, planArgs())]));
    expect(router.next([user()])?.stage).toBe("executor");

    now += 120_001;
    expect(router.next([user()])?.stage).toBe("verifier");
    expect(router.getSummary().stopReason).toBe("executor_time_budget");
  });

  it("跨模型投影剥离 reasoning、signature、redactedData 和控制工具", () => {
    const router = makeRouter();
    const plannerAssistant = assistant([call(SUBMIT_EXECUTION_PLAN_TOOL, planArgs(), "p1")], {
      metadata: { signature: "secret-signature", redactedData: "secret-data" },
    });
    plannerAssistant.content.unshift({ type: "reasoning", summary: "private thought" });
    const plannerResult: Message = {
      id: "tr1",
      role: "tool",
      kind: "model",
      source: { kind: "tool", toolCallId: "p1" },
      metadata: {},
      content: [
        {
          type: "tool-result",
          toolCallId: "p1",
          name: SUBMIT_EXECUTION_PLAN_TOOL,
          content: "accepted",
        },
      ],
    };
    const executorAssistant = assistant([call(FINISH_EXECUTION_TOOL, {
      status: "completed",
      summary: "done",
      evidence: ["test"],
      unfinished: [],
    }, "e1")]);
    const executorResult: Message = {
      id: "tr2",
      role: "tool",
      kind: "model",
      source: { kind: "tool", toolCallId: "e1" },
      metadata: {},
      content: [
        {
          type: "tool-result",
          toolCallId: "e1",
          name: FINISH_EXECUTION_TOOL,
          content: "accepted",
        },
      ],
    };

    router.next([user()]);
    router.handleAssistant(plannerAssistant);
    router.next([user()]);
    router.handleAssistant(executorAssistant);
    const verifier = router.next([
      user(),
      plannerAssistant,
      plannerResult,
      executorAssistant,
      executorResult,
    ])!;

    const serialized = JSON.stringify(verifier.messages);
    expect(serialized).not.toContain("private thought");
    expect(serialized).not.toContain("secret-signature");
    expect(serialized).not.toContain("secret-data");
    const controlBlocks = verifier.messages
      .flatMap((message) => message.content)
      .filter(
        (block) =>
          (block.type === "tool-call" || block.type === "tool-result") &&
          (block.name === SUBMIT_EXECUTION_PLAN_TOOL || block.name === FINISH_EXECUTION_TOOL),
      );
    expect(controlBlocks).toHaveLength(0);
    expect(serialized).not.toContain("路由交接");
    expect(serialized).toContain("最终生成结果：completed: done");
    expect(verifier.messages).toHaveLength(1);
  });

  it("云端 Planner 使用 cloudContent，本地 Executor 保留完整正文，Verifier 只看最终结果", () => {
    const router = makeRouter({ userText: "统计销售数据并分析异常" });
    const rawContent = "本地完整工具正文：RAW_EXCEL_ROW_NEEDLE";
    const cloudContent = JSON.stringify({
      schemaVersion: 1,
      source: { name: "sales.xlsx", rows: 4, columns: 3 },
      features: { 总流水: 1000, 异常项: 0 },
      quality: { missingCells: 0, duplicateRows: 0, anomalyRows: 0 },
      truncated: false,
    });
    const profiledResult: Message = {
      id: "profile-result",
      role: "tool",
      kind: "model",
      source: { kind: "tool", toolCallId: "profile-1" },
      metadata: {},
      content: [{
        type: "tool-result",
        toolCallId: "profile-1",
        name: "py_data_profile",
        content: rawContent,
        cloudContent,
        isError: false,
      }],
    };
    const profileCall = assistant([call("py_data_profile", { path: "sales.xlsx" }, "profile-1")]);
    const history = [user("统计销售数据并分析异常"), profileCall, profiledResult];

    const planner = router.next(history)!;
    const plannerJson = JSON.stringify(planner.messages);
    expect(plannerJson).toContain("总流水");
    expect(plannerJson).not.toContain("RAW_EXCEL_ROW_NEEDLE");
    const plannerProjection = planner.messages
      .flatMap((message) => message.content)
      .find((block) => block.type === "tool-result" && block.name === "py_data_profile");
    expect(plannerProjection).not.toHaveProperty("cloudContent");

    router.handleAssistant(assistant([call(SUBMIT_EXECUTION_PLAN_TOOL, {
      ...planArgs(),
      goal: "统计销售数据并分析异常",
      steps: ["读取销售数据特征"],
      allowedTools: ["read_file"],
    })]));
    const executor = router.next(history)!;
    const executorResult = executor.messages
      .flatMap((message) => message.content)
      .find((block) => block.type === "tool-result" && block.name === "py_data_profile");
    expect(executorResult).toMatchObject({ type: "tool-result", content: rawContent });

    router.handleAssistant(assistant([call(FINISH_EXECUTION_TOOL, {
      status: "completed",
      summary: "统计完成",
      evidence: ["sales.xlsx"],
      unfinished: [],
    }, "finish-profile")]));
    const verifier = router.next(history)!;
    const verifierJson = JSON.stringify(verifier.messages);
    expect(verifier.tools).toEqual([]);
    expect(verifier.allowedToolNames).toEqual([]);
    expect(verifier.resolvedPlugins).toEqual([]);
    expect(verifier.toolChoice).toBeUndefined();
    expect(verifier.messages).toHaveLength(1);
    expect(verifierJson).toContain("用户诉求：统计销售数据并分析异常");
    expect(verifierJson).toContain("最终生成结果：completed: 统计完成");
    expect(verifierJson).not.toContain("总流水");
    expect(verifierJson).not.toContain("RAW_EXCEL_ROW_NEEDLE");
    expect(verifier.messages.flatMap((message) => message.content)).not.toEqual(
      expect.arrayContaining([expect.objectContaining({ type: "tool-result" })]),
    );
  });

  it("Planner 无状态接力只保留当前 Query 和最近工具调用/结果", () => {
    const router = makeRouter({ userText: "complex-turn-7" });
    const history: Message[] = [];
    for (let turn = 1; turn <= 6; turn += 1) {
      history.push({ ...user(`complex-turn-${turn}`), id: `complex-u-${turn}` });
    }
    history.push(
      { ...assistant([call("read_file", { path: "old.ts" }, "old-call")]), id: "old-assistant" },
      structuredToolResult("old-call", "read_file", "OLD_SUCCESS_NEEDLE"),
      { ...user("complex-turn-7"), id: "complex-u-7" },
      { ...assistant([call("read_file", { path: "current.ts" }, "current-call")]), id: "current-assistant" },
      structuredToolResult("current-call", "read_file", "CURRENT_RESULT_NEEDLE"),
    );

    const planner = router.next(history)!;
    const serialized = JSON.stringify(planner.messages);
    expect(serialized).toContain("complex-turn-7");
    expect(serialized).toContain("current.ts");
    expect(serialized).toContain("CURRENT_RESULT_NEEDLE");
    expect(serialized).not.toContain("complex-turn-1");
    expect(serialized).not.toContain("old.ts");
    expect(serialized).not.toContain("OLD_SUCCESS_NEEDLE");
    expect(planner.messages.filter((message) => isRealUserMessage(message))).toHaveLength(1);
  });

  it("Planner 重试保留最新控制工具报错并丢弃旧成功日志", () => {
    const router = makeRouter();
    const history: Message[] = [user()];
    router.next(history);
    history.push(
      { ...assistant([call("read_file", { path: "old.ts" }, "old-call")]), id: "old-assistant" },
      structuredToolResult("old-call", "read_file", "OLD_SUCCESS_NEEDLE"),
    );
    const invalidPlan = assistant([call(SUBMIT_EXECUTION_PLAN_TOOL, {
      ...planArgs(),
      steps: ["步骤 1", "步骤 2", "步骤 3", "步骤 4", "步骤 5"],
    }, "invalid-plan")]);
    const rejected = router.handleAssistant(invalidPlan);
    history.push(invalidPlan, ...rejected.toolParts);

    const retry = router.next(history)!;
    const serialized = JSON.stringify(retry.messages);
    expect(serialized).toContain("请重构项目代码并补充测试");
    expect(serialized).toContain(SUBMIT_EXECUTION_PLAN_TOOL);
    expect(serialized).toContain("超过本轮执行预算 4 步");
    expect(serialized).not.toContain("OLD_SUCCESS_NEEDLE");
  });

  it("Verifier 拒绝任何工具调用并直接收口", () => {
    const router = makeRouter();
    router.next([user()]);
    router.handleAssistant(assistant([call(SUBMIT_EXECUTION_PLAN_TOOL, planArgs())]));
    router.next([user()]);
    router.handleAssistant(assistant([call(FINISH_EXECUTION_TOOL, {
      status: "completed",
      summary: "done",
      evidence: [],
      unfinished: [],
    }, "finish")]));
    expect(router.next([user()])?.stage).toBe("verifier");

    const decision = router.handleAssistant(assistant([
      call(SUBMIT_EXECUTION_PLAN_TOOL, planArgs(), "verifier-forbidden"),
    ]));
    expect(decision.executableCalls).toEqual([]);
    expect(decision.shouldContinue).toBe(false);
    expect(decision.reason).toBe("verifier_tool_call_forbidden");
    expect(JSON.stringify(decision.toolParts)).toContain("Verifier 禁止调用任何工具");
    expect(router.isDone()).toBe(true);
    expect(router.getStage()).toBe("verifier");
  });

  it("简单本地任务无 Planner 时最多 3 个工具，finish 直接返回最终文本", () => {
    let id = 0;
    const router = new TurnModelRouter({
      runtime: {
        mode: "on",
        executorModelId: local.id,
        maxExecutorSteps: 3,
        executor: local,
      },
      userText: "处理文件",
      resolvedPlugins: plugins,
      sceneMode: "dev",
      generateMessageId: () => `simple-${++id}`,
      simpleLocal: true,
    });

    expect(router.isActive()).toBe(true);
    expect(router.getStage()).toBe("executor");
    const first = router.next([user("处理文件")])!;
    expect(first.promptProfile).toBe("local-executor");
    expect(first.systemPrompt).toBe("");
    expect(first.tools?.map((tool) => tool.name)).toEqual([
      "read_file",
      "write_file",
      FINISH_EXECUTION_TOOL,
    ]);
    expect(first.tools).toHaveLength(3);
    expect(first.toolChoice).toBe("required");

    const read = router.handleAssistant(assistant([
      call("read_file", { path: "src/app.ts" }, "simple-read"),
    ]));
    expect(read.executableCalls).toHaveLength(1);
    router.observeToolResults([toolResult("simple-read", "read_file")]);

    const finishStep = router.next([user("处理文件")])!;
    expect(finishStep.tools?.map((tool) => tool.name)).toEqual([FINISH_EXECUTION_TOOL]);
    const finish = router.handleAssistant(assistant([
      call(FINISH_EXECUTION_TOOL, {
        status: "completed",
        summary: "文件已处理",
        evidence: ["src/app.ts"],
        unfinished: [],
      }, "simple-finish"),
    ]));
    expect(finish).toMatchObject({
      shouldContinue: false,
      finalText: "文件已处理",
      reason: "local_completed",
    });
    expect(router.isDone()).toBe(true);
    expect(router.getStage()).toBe("executor");
    expect(router.next([user("处理文件")])).toBeNull();
  });

  it("简单本地任务拒绝云端 Executor，停止后不进入 Verifier", () => {
    const router = new TurnModelRouter({
      runtime: {
        mode: "on",
        executorModelId: cloud.id,
        maxExecutorSteps: 3,
        executor: cloud,
      },
      userText: "读取文件",
      resolvedPlugins: plugins,
      generateMessageId: () => "simple-invalid",
      simpleLocal: true,
    });
    expect(router.isActive()).toBe(false);
    expect(router.getFallbackReason()).toContain("只允许本地执行模型");

    const localRouter = new TurnModelRouter({
      runtime: {
        mode: "on",
        executorModelId: local.id,
        maxExecutorSteps: 3,
        executor: local,
      },
      userText: "读取文件",
      resolvedPlugins: plugins,
      generateMessageId: () => "simple-stop",
      simpleLocal: true,
    });
    localRouter.next([user("读取文件")]);
    localRouter.stopExecutor("local_model_timeout");
    expect(localRouter.isDone()).toBe(true);
    expect(localRouter.getStage()).toBe("executor");
    expect(localRouter.next([user("读取文件")])).toBeNull();
  });
});
