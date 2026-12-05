// Copyright (c) 2026 Building Blocks (kinethefeng). All rights reserved.
import type { ModelConfig } from "./session-context";
import type { ToolDefinition } from "../tools/interfaces/tool-provider.interface";
import type { Message, ToolCallBlock } from "../../common/types/conversation.types";
import type { PromptProfile, ResolvedPluginInfo } from "../plugins/types/plugin.types";

export type ModelRouteMode = "auto" | "on" | "off";
export type ModelRouteStage = "data-prep" | "planner" | "executor" | "verifier";
export type ModelRouteCycleStage = ModelRouteStage | "single";

export interface ModelRoutingSettings {
  mode?: ModelRouteMode;
  plannerModelId?: string;
  executorModelId?: string;
  maxExecutorSteps?: number;
}

export interface NormalizedModelRoutingSettings {
  mode: ModelRouteMode;
  plannerModelId?: string;
  executorModelId?: string;
  maxExecutorSteps: number;
}

export interface ModelRouteRuntime extends NormalizedModelRoutingSettings {
  planner?: ModelConfig;
  executor?: ModelConfig;
}

export interface ModelRouteIntent {
  matched: boolean;
  reason: string;
}

export interface ModelRoutePreview {
  enabled: boolean;
  reason: string;
  intent: "complex_code" | "data_prepare" | "none";
  plannerModelId?: string;
  executorModelId?: string;
  maxExecutorSteps: number;
}

export interface ExecutionPlan {
  goal: string;
  steps: string[];
  allowedTools: string[];
  successCriteria: string[];
  constraints: string[];
  expectedArtifacts: string[];
}

export interface ExecutionResult {
  status: "completed" | "partial" | "failed";
  summary: string;
  evidence: string[];
  unfinished: string[];
}

export interface ModelRouteRequestOptions {
  stage: ModelRouteStage;
  modelConfig: ModelConfig;
  /** 本阶段使用的静态 Prompt 角色；实际文本由 PromptAssembler 注入。 */
  promptProfile: PromptProfile;
  /** PromptAssembler 生成的稳定 Prompt 哈希。 */
  promptHash?: string;
  /** 请求级稳定缓存键（Prompt + 工具 Schema）。 */
  cacheKey?: string;
  /** 稳定工具 Schema 哈希。 */
  toolSchemaHash?: string;
  /** 实际出站工具数（含阶段控制工具）。 */
  toolCount?: number;
  systemPrompt: string;
  messages: Message[];
  tools?: ToolDefinition[];
  /** 当前阶段工具选择策略；Qwen 执行阶段强制真实 Function Calling */
  toolChoice?:
    | "auto"
    | "required"
    | "none"
    | { type: "function"; function: { name: string } };
  /** 当前阶段实际解析后的插件工具面，供轨迹与执行边界复用 */
  resolvedPlugins?: ResolvedPluginInfo[];
  /** 可执行的真实工具名；不包含内部控制工具 */
  allowedToolNames: string[];
  controlToolName: "submit_execution_plan" | "finish_execution";
  thinkingEffort?: string;
  cycle: number;
  intent: string;
}

export interface ModelRouteAssistantDecision {
  shouldContinue: boolean;
  /** 控制工具、越权调用和额外调用必须生成的配对结果 */
  toolParts: Message[];
  /** 本轮允许交给 ToolExecutor 的真实工具调用 */
  executableCalls: ToolCallBlock[];
  /** 无工具调用等情况下的隐藏续跑提示 */
  injectedMessages?: Message[];
  /** 简单本地任务由 finish_execution.summary 直接作为最终答复，不再进入云端 Verifier。 */
  finalText?: string;
  reason?: string;
}

/** 单步执行归属：前端据此回答“这一步是谁在处理”。 */
export interface ModelRouteStepRecord {
  /** 0 表示确定性本地清洗等主循环前的准备步骤。 */
  step: number;
  stage: ModelRouteCycleStage;
  cycle: number;
  modelName?: string;
  provider?: string;
  intent?: string;
  scope?: "local" | "cloud";
  reason?: string;
}

export interface DataPrepRouteSummary {
  status: "pending" | "completed" | "failed";
  source?: Record<string, unknown>;
  artifacts?: Array<Record<string, unknown>>;
  cloudShare?: "summary" | "full";
  reason?: string;
  /** 确定性交付到用户指定位置（如桌面）的结果 */
  deliveredPath?: string;
  deliveredBytes?: number;
  deliveryMode?: "deterministic";
}

export interface ModelRouteSummary {
  active: boolean;
  done: boolean;
  mode: ModelRouteMode;
  stage: ModelRouteCycleStage;
  cycle: number;
  executorSteps: number;
  dataPrepSteps: number;
  /** 单次 Query 内云端 Planner 的全局工具错误累计数。 */
  plannerToolErrors?: number;
  dataPrep?: DataPrepRouteSummary;
  intent: string;
  durationMs: number;
  fallbackReason?: string;
  stopReason?: string;
  plannerModelName?: string;
  executorModelName?: string;
  finalModelName?: string;
  plan?: ExecutionPlan;
  result?: ExecutionResult;
  /** 逐步执行轨迹；历史回合据此重放“谁在处理”。 */
  steps?: ModelRouteStepRecord[];
}
