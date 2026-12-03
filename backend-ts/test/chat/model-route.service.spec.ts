/// <reference types="jest" />

import { BadRequestException } from "@nestjs/common";
import { classifyComplexCodeIntent } from "../../src/modules/chat/model-route-intent.util";
import {
  assertModelRoutingSettings,
  ModelRouteService,
  normalizeModelRoutingSettings,
} from "../../src/modules/chat/model-route.service";

const cloud = {
  id: "cloud:gpt",
  modelName: "gpt",
  name: "Cloud",
  modelType: "text",
  config: { features: ["tools"] },
  provider: { id: "cloud", type: "custom", apiUrl: "https://example.com" },
};
const local = {
  id: "ollama:qwen2.5:7b",
  modelName: "qwen2.5:7b",
  name: "Qwen",
  modelType: "text",
  config: { features: ["tools"] },
  provider: { id: "ollama", type: "ollama", apiUrl: "http://127.0.0.1:11434" },
};

function store(models: any[] = [cloud, local]) {
  return {
    listModels: jest.fn(() => models),
    findModel: jest.fn((id: string) => models.find((model) => model.id === id)),
  } as any;
}

describe("双模型路由配置", () => {
  it("只自动命中复杂代码开发意图", () => {
    expect(classifyComplexCodeIntent("帮我重构项目的用户接口，并且补全测试").matched).toBe(true);
    expect(classifyComplexCodeIntent("你好").matched).toBe(false);
    expect(classifyComplexCodeIntent("打开微信").matched).toBe(false);
  });

  it("归一化默认值与步数上限", () => {
    expect(normalizeModelRoutingSettings({ mode: "auto" })).toEqual({
      mode: "auto",
      plannerModelId: undefined,
      executorModelId: undefined,
      maxExecutorSteps: 4,
    });
    expect(() => normalizeModelRoutingSettings({ maxExecutorSteps: 9 })).toThrow(
      BadRequestException,
    );
  });

  it("on 模式必须同时提供角色模型", () => {
    expect(() =>
      assertModelRoutingSettings(store(), { mode: "on" }, { requireModels: true }),
    ).toThrow(BadRequestException);
    expect(
      assertModelRoutingSettings(
        store(),
        { mode: "on", plannerModelId: cloud.id, executorModelId: local.id },
        { requireModels: true },
      ),
    ).toMatchObject({ mode: "on", maxExecutorSteps: 4 });
  });

  it("拒绝不存在或非文本的执行模型", () => {
    expect(() =>
      assertModelRoutingSettings(store(), { mode: "auto", executorModelId: "missing:x" }),
    ).toThrow(BadRequestException);
    const embedding = { ...local, id: "ollama:embed", modelType: "embedding" };
    expect(() =>
      assertModelRoutingSettings(store([cloud, embedding]), {
        mode: "auto",
        executorModelId: embedding.id,
      }),
    ).toThrow(BadRequestException);
  });

  it("拒绝角色错位和不支持工具调用的规划模型", () => {
    expect(() =>
      assertModelRoutingSettings(store(), {
        mode: "auto",
        plannerModelId: local.id,
        executorModelId: local.id,
      }),
    ).toThrow("plannerModelId 必须选择云端模型");
    expect(() =>
      assertModelRoutingSettings(store(), {
        mode: "auto",
        plannerModelId: cloud.id,
        executorModelId: cloud.id,
      }),
    ).toThrow("executorModelId 必须选择本地模型");

    const noToolsCloud = { ...cloud, id: "cloud:no-tools", config: { features: [] } };
    expect(() =>
      assertModelRoutingSettings(store([noToolsCloud, local]), {
        mode: "auto",
        plannerModelId: noToolsCloud.id,
        executorModelId: local.id,
      }),
    ).toThrow("plannerModelId 必须选择支持工具调用");
  });

  it("预览推荐云端规划与本地 Qwen 执行", () => {
    const service = new ModelRouteService(store());
    const preview = service.preview("请重构项目代码并补充测试", local.id);
    expect(preview).toMatchObject({
      enabled: true,
      intent: "complex_code",
      plannerModelId: cloud.id,
      executorModelId: local.id,
    });
  });

  it("缺少本地模型时预览降级为单模型", () => {
    const service = new ModelRouteService(store([cloud]));
    const preview = service.preview("请重构项目代码并补充测试");
    expect(preview.enabled).toBe(false);
    expect(preview.reason).toContain("本地执行模型");
  });
});
