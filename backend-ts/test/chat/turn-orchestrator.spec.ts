/// <reference types="jest" />

import * as path from "path";
import { describe, expect, it, jest } from "@jest/globals";
import type { ModelConfig } from "../../src/modules/chat/session-context";
import { DirectLaunchService } from "../../src/modules/chat/direct-launch.service";
import { TurnOrchestrator } from "../../src/modules/chat/turn-orchestrator";

const local: ModelConfig = {
  id: "ollama:qwen",
  modelName: "qwen2.5:7b",
  name: "Qwen",
  provider: { id: "ollama", type: "ollama", apiUrl: "http://127.0.0.1:11434" } as any,
  modelType: "text",
  thinkingEfforts: ["none"],
  config: { features: ["tools"], temperature: 0.1, topP: 0.9, frequencyPenalty: 0 },
};

const cloud: ModelConfig = {
  id: "cloud:planner",
  modelName: "cloud-planner",
  name: "Cloud",
  provider: { id: "cloud", type: "custom", apiUrl: "https://example.com" } as any,
  modelType: "text",
  thinkingEfforts: ["medium"],
  config: { features: ["tools"], temperature: 0.2, topP: 0.9, frequencyPenalty: 0 },
};

const readTool = {
  name: "py_file_read",
  description: "读取文件完整说明",
  readOnly: true,
  parameters: { type: "object", properties: { path: { type: "string" } }, required: ["path"] },
  handler: jest.fn(),
};
const launchTool = {
  name: "py_app_launch",
  description: "启动应用完整说明",
  readOnly: false,
  parameters: { type: "object", properties: { app: { type: "string" } }, required: ["app"] },
  handler: jest.fn(),
};
const dataPrepareTool = {
  name: "py_data_prepare",
  description: "清洗 Word/Excel/CSV 并生成本地文件",
  readOnly: false,
  parameters: { type: "object", properties: { path: { type: "string" } }, required: ["path"] },
  handler: jest.fn(),
};
const askUserTool = {
  name: "ask_user",
  description: "询问用户",
  readOnly: true,
  parameters: { type: "object", properties: { questions: { type: "array" } }, required: ["questions"] },
  handler: jest.fn(),
};
const dataPlugins = [{
  enabled: true,
  effective: "test",
  plugin: { id: "test", name: "test", version: "1", description: "test" },
  enabledTools: [dataPrepareTool, askUserTool],
  allTools: [dataPrepareTool, askUserTool],
  enabledToolKits: [],
  workspaceProviders: [],
  attachmentTypes: [],
  uiPages: [],
}] as any;

const plugins = [{
  enabled: true,
  effective: "test",
  plugin: { id: "test", name: "test", version: "1", description: "test" },
  enabledTools: [readTool, launchTool],
  allTools: [readTool, launchTool],
  enabledToolKits: [],
  workspaceProviders: [],
  attachmentTypes: [],
  uiPages: [],
}] as any;

function createOrchestrator() {
  const directLaunch = {
    matchDirectLaunch: jest.fn((content?: string) =>
      content?.includes("打开") ? { appName: "腾讯QQ", input: "打开腾讯QQ" } : null,
    ),
    executeDirectLaunch: jest.fn(async (_action: unknown, _params: unknown) => ({ appName: "腾讯QQ", text: "ok" })),
  };
  const orchestrator = new TurnOrchestrator(directLaunch as unknown as DirectLaunchService);
  return { orchestrator, directLaunch };
}

function context(model: ModelConfig, workspacePath?: string) {
  return {
    getModelRouting: jest.fn(() => ({
      mode: "on",
      plannerModelId: cloud.id,
      executorModelId: model.id,
      maxExecutorSteps: 4,
      planner: cloud,
      executor: model,
    })),
    getModelConfig: jest.fn(() => model),
    getSettings: jest.fn(() => ({ sceneMode: "daily" })),
    getWorkspacePath: jest.fn(() => workspacePath),
  } as any;
}

describe("TurnOrchestrator", () => {
  it("正则命中时只返回 direct，不执行脚本也不进入本地模型", async () => {
    const { orchestrator, directLaunch } = createOrchestrator();
    const route = await orchestrator.decide({
      userText: "帮我打开腾讯QQ",
      resolvedPlugins: plugins,
      sessionContext: context(local),
    });

    expect(route.kind).toBe("direct");
    expect(directLaunch.matchDirectLaunch).toHaveBeenCalledTimes(1);
    expect(directLaunch.executeDirectLaunch).not.toHaveBeenCalled();
  });

  it("AgentEngine 已落库用户消息时禁止再次直启", async () => {
    const { orchestrator, directLaunch } = createOrchestrator();
    const route = await orchestrator.decide({
      userText: "帮我打开腾讯QQ",
      resolvedPlugins: plugins,
      sessionContext: context(local),
      allowDirect: false,
    });

    expect(route.kind).toBe("local");
    expect(directLaunch.matchDirectLaunch).not.toHaveBeenCalled();
    expect(directLaunch.executeDirectLaunch).not.toHaveBeenCalled();
  });

  it("正则未命中的简单工具任务复用本地 Executor 并收窄工具", async () => {
    const { orchestrator } = createOrchestrator();
    const route = await orchestrator.decide({
      userText: "读取 src/app.ts",
      resolvedPlugins: plugins,
      sessionContext: context(local),
    });

    expect(route).toMatchObject({
      kind: "local",
      runtime: { mode: "on", executorModelId: local.id, maxExecutorSteps: 3 },
    });
    if (route.kind !== "local") throw new Error("expected local route");
    expect(route.resolvedPlugins.flatMap((plugin) => plugin.enabledTools.map((tool) => tool.name)))
      .toEqual(["py_file_read"]);
  });

  it("Office/表格附件进入 data 路由并解析工作区物理路径", async () => {
    const { orchestrator } = createOrchestrator();
    const workspace = path.resolve("D:/workspace/session-1");
    const route = await orchestrator.decide({
      userText: "请清洗这个 Excel，并统计销售额",
      files: [{
        mediaType: "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet",
        bytes: 1024,
        name: "sales.xlsx",
        url: "sales.xlsx",
        refType: "workspace",
        fileExtension: "xlsx",
      }],
      resolvedPlugins: dataPlugins,
      sessionContext: context(local, workspace),
    });

    expect(route).toMatchObject({
      kind: "data",
      reason: expect.stringContaining("先本地清洗"),
      sourcePaths: [path.join(workspace, "sales.xlsx")],
    });
    if (route.kind !== "data") throw new Error("expected data route");
    expect(route.resolvedPlugins.flatMap((plugin) => plugin.enabledTools.map((tool) => tool.name)))
      .toEqual(["py_data_prepare", "ask_user"]);
  });

  it("老式 .doc/.xls 附件不会被识别为受支持的数据清洗任务", async () => {
    const { orchestrator } = createOrchestrator();
    const route = await orchestrator.decide({
      userText: "请处理这个附件",
      files: [{
        mediaType: "application/msword",
        bytes: 1024,
        name: "old.doc",
        url: "old.doc",
        refType: "local",
        fileExtension: "doc",
      }],
      resolvedPlugins: dataPlugins,
      sessionContext: context(local),
    });
    expect(route.kind).not.toBe("data");
  });

  it("数据链路缺少云端 Planner 时明确 unavailable", async () => {
    const { orchestrator } = createOrchestrator();
    const session = context(local);
    session.getModelRouting = jest.fn(() => ({
      mode: "on",
      executorModelId: local.id,
      maxExecutorSteps: 4,
      executor: local,
    }));
    const route = await orchestrator.decide({
      userText: "清洗 sales.csv 并分析",
      resolvedPlugins: dataPlugins,
      sessionContext: session,
    });
    expect(route).toMatchObject({ kind: "unavailable" });
    expect(route.kind === "unavailable" && route.reason).toContain("未上传或读取原始文件");
  });

  it("复杂任务进入云端 Planner 链路", async () => {
    const { orchestrator } = createOrchestrator();
    const route = await orchestrator.decide({
      userText: "统计销售数据",
      resolvedPlugins: plugins,
      sessionContext: context(local),
    });
    expect(route.kind).toBe("complex");
  });

  it("普通对话保持单模型链路", async () => {
    const { orchestrator } = createOrchestrator();
    const route = await orchestrator.decide({
      userText: "你好",
      resolvedPlugins: plugins,
      sessionContext: context(local),
    });
    expect(route.kind).toBe("single");
  });

  it("没有本地工具模型时明确 unavailable，不静默使用云端", async () => {
    const { orchestrator } = createOrchestrator();
    const route = await orchestrator.decide({
      userText: "读取 src/app.ts",
      resolvedPlugins: plugins,
      sessionContext: context(cloud),
    });
    expect(route).toMatchObject({ kind: "unavailable" });
    expect(route.kind === "unavailable" && route.reason).toContain("不会静默改调云端");
  });

  it("直启执行只委托唯一执行入口", async () => {
    const { orchestrator, directLaunch } = createOrchestrator();
    const action = { appName: "腾讯QQ", input: "打开腾讯QQ" };
    await orchestrator.executeDirect(action, { sessionId: "s1", content: "腾讯QQ" });
    expect(directLaunch.executeDirectLaunch).toHaveBeenCalledTimes(1);
    expect(directLaunch.executeDirectLaunch).toHaveBeenCalledWith(action, {
      sessionId: "s1",
      content: "腾讯QQ",
    });
  });
});
