// Copyright (c) 2026 Building Blocks (kinethefeng). All rights reserved.
import { BadRequestException, Injectable } from "@nestjs/common";
import { ProviderFileStore, type ModelWithProvider } from "../llm-core/provider-file.store";
import { classifyComplexCodeIntent, isLocalModelProvider } from "./model-route-intent.util";
import type {
  ModelRoutePreview,
  NormalizedModelRoutingSettings,
} from "./model-route.types";

const DEFAULT_MAX_EXECUTOR_STEPS = 4;
const MAX_EXECUTOR_STEPS = 8;

function textModels(store: ProviderFileStore): ModelWithProvider[] {
  return store.listModels().filter((model) => model.modelType === "text");
}

function supportsTools(model: ModelWithProvider): boolean {
  return model.config?.features?.includes("tools") === true;
}

function normalizeModelId(value: unknown, field: string): string | undefined {
  if (value === undefined || value === null || value === "") return undefined;
  if (typeof value !== "string") {
    throw new BadRequestException(`modelRouting.${field} 必须是字符串`);
  }
  const normalized = value.trim();
  if (!normalized) return undefined;
  return normalized;
}

export function normalizeModelRoutingSettings(
  raw: unknown,
): NormalizedModelRoutingSettings | null {
  if (raw === undefined || raw === null) return null;
  if (typeof raw !== "object" || Array.isArray(raw)) {
    throw new BadRequestException("modelRouting 必须是对象");
  }

  const input = raw as Record<string, unknown>;
  const mode = input.mode ?? "auto";
  if (mode !== "auto" && mode !== "on" && mode !== "off") {
    throw new BadRequestException("modelRouting.mode 必须是 auto、on 或 off");
  }

  const rawSteps = input.maxExecutorSteps;
  if (
    rawSteps !== undefined &&
    (typeof rawSteps !== "number" ||
      !Number.isInteger(rawSteps) ||
      rawSteps < 1 ||
      rawSteps > MAX_EXECUTOR_STEPS)
  ) {
    throw new BadRequestException("modelRouting.maxExecutorSteps 必须是 1 到 8 的整数");
  }

  return {
    mode,
    plannerModelId: normalizeModelId(input.plannerModelId, "plannerModelId"),
    executorModelId: normalizeModelId(input.executorModelId, "executorModelId"),
    maxExecutorSteps:
      typeof rawSteps === "number" ? rawSteps : DEFAULT_MAX_EXECUTOR_STEPS,
  };
}

function assertRoleModel(
  store: ProviderFileStore,
  modelId: string | undefined,
  field: "plannerModelId" | "executorModelId",
): void {
  if (!modelId) return;
  const model = store.findModel(modelId);
  if (!model) {
    throw new BadRequestException(`modelRouting.${field} 对应的模型不存在：${modelId}`);
  }
  if (model.modelType !== "text") {
    throw new BadRequestException(`modelRouting.${field} 必须选择文本模型`);
  }
  if (!supportsTools(model)) {
    throw new BadRequestException(
      `modelRouting.${field} 必须选择支持工具调用的文本模型`,
    );
  }
  if (field === "plannerModelId" && isLocalModelProvider(model.provider)) {
    throw new BadRequestException(
      "modelRouting.plannerModelId 必须选择云端模型，不能使用本地模型",
    );
  }
  if (field === "executorModelId" && !isLocalModelProvider(model.provider)) {
    throw new BadRequestException(
      "modelRouting.executorModelId 必须选择本地模型，不能使用云端模型",
    );
  }
}

export function assertModelRoutingSettings(
  store: ProviderFileStore,
  raw: unknown,
  options: { requireModels?: boolean } = {},
): NormalizedModelRoutingSettings | null {
  const settings = normalizeModelRoutingSettings(raw);
  if (!settings || settings.mode === "off") return settings;

  assertRoleModel(store, settings.plannerModelId, "plannerModelId");
  assertRoleModel(store, settings.executorModelId, "executorModelId");

  if (options.requireModels && settings.mode === "on") {
    if (!settings.plannerModelId || !settings.executorModelId) {
      throw new BadRequestException("开启双模型协作时必须同时选择规划模型和执行模型");
    }
  }

  return settings;
}

@Injectable()
export class ModelRouteService {
  constructor(private readonly modelStore: ProviderFileStore) {}

  preview(content: string, currentModelId?: string | null): ModelRoutePreview {
    const intent = classifyComplexCodeIntent(content);
    const models = textModels(this.modelStore).filter(supportsTools);
    const localModels = models.filter((model) => isLocalModelProvider(model.provider));
    const cloudModels = models.filter((model) => !isLocalModelProvider(model.provider));

    const planner =
      cloudModels.find((model) => model.id === currentModelId) ?? cloudModels[0];
    const executor =
      localModels.find((model) => /qwen2[._-]?5.*7b/i.test(model.modelName)) ??
      localModels[0];

    if (!intent.matched) {
      return {
        enabled: false,
        reason: intent.reason,
        intent: "none",
        plannerModelId: planner?.id,
        executorModelId: executor?.id,
        maxExecutorSteps: DEFAULT_MAX_EXECUTOR_STEPS,
      };
    }

    if (!planner || !executor) {
      return {
        enabled: false,
        reason: !planner
          ? "已识别复杂代码开发任务，但尚未配置可用的云端规划模型，保持单模型模式。"
          : "已识别复杂代码开发任务，但尚未配置可用的本地执行模型，保持单模型模式。",
        intent: "complex_code",
        plannerModelId: planner?.id,
        executorModelId: executor?.id,
        maxExecutorSteps: DEFAULT_MAX_EXECUTOR_STEPS,
      };
    }

    return {
      enabled: true,
      reason: intent.reason,
      intent: "complex_code",
      plannerModelId: planner.id,
      executorModelId: executor.id,
      maxExecutorSteps: DEFAULT_MAX_EXECUTOR_STEPS,
    };
  }
}
