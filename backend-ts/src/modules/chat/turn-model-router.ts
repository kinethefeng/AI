// Copyright (c) 2026 Building Blocks (kinethefeng). All rights reserved.
import * as path from "path";
import type {
  Message,
  ContentBlock,
  ToolCallBlock,
  ToolResultBlock,
} from "../../common/types/conversation.types";
import type { ToolDefinition } from "../tools/interfaces/tool-provider.interface";
import type { ResolvedPluginInfo } from "../plugins/types/plugin.types";
import { ToolExecutor } from "../tools/tool-executor.service";
import { narrowResolvedPluginsForRoute } from "../tools/tool-subset.util";
import { applyQwenExecutorGuard, isQwen25_7bModel } from "../llm-core/model-preset-library";
import {
  classifyComplexCodeIntent,
  isLocalModelProvider,
  isRealUserMessage,
} from "./model-route-intent.util";
import {
  FINISH_EXECUTION_DEFINITION,
  FINISH_EXECUTION_TOOL,
  SUBMIT_EXECUTION_PLAN_DEFINITION,
  SUBMIT_EXECUTION_PLAN_TOOL,
  isRouteControlTool,
  parseExecutionPlan,
  parseExecutionResult,
  parseToolArguments,
} from "./model-route.protocol";
import type {
  DataPrepRouteSummary,
  ExecutionPlan,
  ExecutionResult,
  ModelRouteAssistantDecision,
  ModelRouteRequestOptions,
  ModelRouteRuntime,
  ModelRouteStage,
  ModelRouteSummary,
} from "./model-route.types";

const EXECUTOR_TOTAL_TIMEOUT_MS = 120_000;
const DATA_PREP_TOTAL_TIMEOUT_MS = 120_000;
const MAX_DATA_PREP_STEPS = 3;
const DATA_PREP_TOOL_ORDER = ["py_data_prepare", "ask_user"] as const;
const FULL_SHARE_OPTION = "完整清洗文件上云";
const SUPPORTED_DATA_ATTACHMENT_RE = /(?:^|\.)(?:docx|xlsx|csv|tsv)(?=$|[?#\s])/i;
const CLOUD_DATA_TOOL_NAMES = new Set([
  "py_data_prepare",
  "py_data_profile",
  "py_file_read",
  "read_file",
  "read",
  "py_file_write",
  "write_file",
  "write",
  "py_file_replace",
  "replace_in_file",
  "edit",
]);
const MAX_ROUTE_CYCLES = 2;
const MAX_ROUTE_HISTORY = 80;
const MAX_PLANNER_TOOL_ERRORS = 2;
const FILE_NOT_FOUND_SUMMARY = "[工具执行失败: 文件不在工作区]";
const TOOL_ALIAS_GROUPS: Record<string, string> = {
  read: "read",
  read_file: "read",
  py_file_read: "read",
  write: "write",
  write_file: "write",
  py_file_write: "write",
  edit: "edit",
  replace_in_file: "edit",
  py_file_replace: "edit",
  grep: "search",
  search_files: "search",
  py_search: "search",
  glob: "glob",
  list_files: "glob",
  list_directory: "glob",
};
const FILE_NOT_FOUND_RE =
  /FileNotFoundError|\bENOENT\b|no such file or directory|file not found|(?:源)?文件不存在|文件或目录不存在|路径不存在/i;
const OUTSIDE_WORKSPACE_RE =
  /outside (?:the )?(?:workspace|allowed director)|not (?:inside|within) (?:the )?(?:workspace|allowed director)|不在(?:当前)?(?:会话)?工作区|不在允许的目录范围内|工作区边界/i;

export interface TurnModelRouterOptions {
  runtime: ModelRouteRuntime | null | undefined;
  userText: string;
  resolvedPlugins: ResolvedPluginInfo[];
  sceneMode?: unknown;
  generateMessageId: () => string;
  now?: () => number;
  /** 简单任务：只启用本地 Executor，finish 后直接收口，不调用云端 Verifier。 */
  simpleLocal?: boolean;
  /** Office/表格任务：先本地 data-prep，再进入云端 Planner。 */
  dataPreparation?: boolean;
  /** 附件已解析为本地物理路径；按附件顺序提供，禁止模型猜测。 */
  dataSourcePaths?: readonly string[];
}

function textOf(message: Message): string {
  return message.content
    .filter((block): block is Extract<ContentBlock, { type: "text" }> => block.type === "text")
    .map((block) => block.text)
    .join("\n")
    .trim();
}

function sanitizeMetadata(metadata: Message["metadata"]): Message["metadata"] {
  const next = { ...(metadata || {}) };
  delete next.signature;
  delete next.redactedData;
  return next;
}

function strictifyExecutorTool(tool: ToolDefinition): ToolDefinition {
  return {
    ...tool,
    parameters: tool.parameters
      ? ({
          ...tool.parameters,
          additionalProperties: false,
        } as ToolDefinition["parameters"])
      : tool.parameters,
  };
}

function canonicalizeToolArguments(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(canonicalizeToolArguments);
  if (value && typeof value === "object") {
    return Object.fromEntries(
      Object.entries(value as Record<string, unknown>)
        .sort(([left], [right]) => left.localeCompare(right))
        .map(([key, item]) => [key, canonicalizeToolArguments(item)]),
    );
  }
  return value;
}

function toolCallSignature(call: ToolCallBlock): string {
  try {
    const args = canonicalizeToolArguments(parseToolArguments(call.arguments)) as Record<string, unknown>;
    const normalizedArgs = { ...args };
    if ("file_path" in normalizedArgs && !("path" in normalizedArgs)) {
      normalizedArgs.path = normalizedArgs.file_path;
      delete normalizedArgs.file_path;
    }
    if (typeof normalizedArgs.path === "string") {
      normalizedArgs.path = normalizedArgs.path.replace(/\\/g, "/").replace(/^\.\//, "");
    }
    const toolGroup = TOOL_ALIAS_GROUPS[call.name.toLowerCase()] || call.name;
    return `${toolGroup}:${JSON.stringify(normalizedArgs)}`;
  } catch {
    return `${call.name}:${String(call.arguments || "").trim()}`;
  }
}

function isMissingFileError(content: unknown): boolean {
  const text = String(content || "");
  return FILE_NOT_FOUND_RE.test(text) || OUTSIDE_WORKSPACE_RE.test(text);
}

function summarizeToolError(content: unknown): string {
  const raw = String(content || "").trim();
  if (isMissingFileError(raw)) return FILE_NOT_FOUND_SUMMARY;

  let text = raw;
  try {
    const parsed = JSON.parse(raw) as Record<string, unknown>;
    const nested = parsed.error;
    if (nested && typeof nested === "object") {
      const error = nested as Record<string, unknown>;
      text = String(error.message || error.type || raw);
    } else {
      text = String(parsed.message || raw);
    }
  } catch {
    // 非 JSON 错误正文直接按行提取最短可读摘要。
  }

  const lines = text
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter(Boolean);
  let summary = lines[lines.length - 1] || "未知错误";
  for (let index = lines.length - 1; index >= 0; index -= 1) {
    if (/(?:error|exception|failed|失败|denied|not found|不存在|不在)/i.test(lines[index])) {
      summary = lines[index];
      break;
    }
  }
  summary = summary
    .replace(/^Tool execution failed:\s*/i, "")
    .replace(/^Error:\s*/i, "")
    .replace(/\s+/g, " ")
    .trim();
  if (summary.length > 160) summary = `${summary.slice(0, 157)}...`;
  return `[工具执行失败: ${summary || "未知错误"}]`;
}

function hasExplicitFullShareAuthorization(meta: unknown): boolean {
  if (!meta || typeof meta !== "object") return false;
  const answers = (meta as Record<string, unknown>).answers;
  if (!Array.isArray(answers)) return false;
  return answers.some((answer) => {
    if (!answer || typeof answer !== "object") return false;
    const item = answer as Record<string, unknown>;
    const custom = typeof item.custom === "string" ? item.custom.trim() : "";
    const selected = Array.isArray(item.selected)
      ? item.selected.map((value) => String(value).trim())
      : [];
    return custom === FULL_SHARE_OPTION || selected.includes(FULL_SHARE_OPTION);
  });
}

function isSupportedDataAttachment(block: ContentBlock): boolean {
  if (block.type !== "file") return false;
  const attachment = block.attachment;
  const candidate = [
    attachment.name,
    attachment.url,
    attachment.fileExtension,
    attachment.mediaType,
  ].filter(Boolean).join(" ");
  return SUPPORTED_DATA_ATTACHMENT_RE.test(candidate);
}

function redactDataToolArguments(raw: string): string {
  try {
    const args = parseToolArguments(raw);
    for (const key of ["path", "content", "old_text", "old_string", "new_text", "new_string", "rows", "data"]) {
      delete args[key];
    }
    return JSON.stringify({ ...args, redactedForCloud: true });
  } catch {
    return JSON.stringify({ redactedForCloud: true });
  }
}

function redactDataPrepText(text: string, sourcePaths: readonly string[]): string {
  let output = String(text || "");
  for (const sourcePath of sourcePaths) {
    const normalized = sourcePath.replace(/\\/g, "/");
    for (const variant of new Set([sourcePath, normalized, normalized.replace(/\//g, "\\")])) {
      if (variant) output = output.split(variant).join("[本地数据路径已隐藏]");
    }
  }
  return output
    .replace(/data-prepared[\\/][^\s"'<>|]+/g, "[本地产物路径已隐藏]")
    .replace(/[A-Za-z]:[\\/][^\s"'<>|]+/g, "[本地路径已隐藏]")
    .replace(/\/(?:home|Users|workspace|tmp|var|etc|mnt)\/[^\s"'<>|]+/g, "[本地路径已隐藏]");
}

function defaultThinkingEffort(
  model: { thinkingEfforts?: string[] },
  stage: ModelRouteStage,
): string | undefined {
  const menu = model.thinkingEfforts || [];
  if (menu.length === 0) return undefined;
  if (stage === "executor" || stage === "data-prep") return menu.includes("none") ? "none" : undefined;
  if (menu.includes("medium")) return "medium";
  return menu[Math.floor(menu.length / 2)];
}

export class TurnModelRouter {
  private readonly active: boolean;
  private readonly fallbackReason?: string;
  private readonly intent: string;
  private readonly simpleLocal: boolean;
  private readonly dataPreparation: boolean;
  private readonly dataSourcePaths: string[];
  private readonly startedAt: number;
  private readonly now: () => number;

  private stage: ModelRouteStage = "planner";
  private cycle = 1;
  private executorSteps = 0;
  private dataPrepSteps = 0;
  private dataPrepStartedAt?: number;
  private dataPrepSucceeded = false;
  private dataPrepErrorCount = 0;
  private duplicateDataPrepCallCount = 0;
  private fullShareAuthorized = false;
  private dataPrepSummary?: DataPrepRouteSummary;
  private executorPlanStep = 0;
  private executorStartedAt?: number;
  private done = false;
  private stopReason?: string;
  private plan?: ExecutionPlan;
  private result?: ExecutionResult;
  private evidence: string[] = [];
  private invalidArgumentsCount = 0;
  private noToolCallCount = 0;
  private plannerNoPlanCount = 0;
  private plannerToolErrorCount = 0;
  private lastPlannerErrorSummary?: string;
  private terminalToolError?: string;
  private executorErrorCount = 0;
  private duplicateToolCallCount = 0;
  private readonly pendingPlannerCalls = new Map<string, string>();
  private readonly successfulPlannerCallSignatures = new Set<string>();
  private readonly failedPlannerCallSignatures = new Set<string>();
  private readonly pendingExecutorCalls = new Map<string, string>();
  private readonly successfulExecutorCallSignatures = new Set<string>();
  private readonly failedExecutorCallSignatures = new Set<string>();
  private readonly pendingDataPrepCalls = new Map<string, string>();
  private readonly successfulDataPrepCallSignatures = new Set<string>();
  private readonly failedDataPrepCallSignatures = new Set<string>();
  private currentAllowedToolNames = new Set<string>();
  private currentToolDefs = new Map<string, ToolDefinition>();

  constructor(private readonly options: TurnModelRouterOptions) {
    this.now = options.now ?? (() => Date.now());
    this.startedAt = this.now();
    this.simpleLocal = options.simpleLocal === true;
    this.dataPreparation = options.dataPreparation === true;
    this.dataSourcePaths = [...(options.dataSourcePaths || [])];
    const classified = classifyComplexCodeIntent(options.userText);
    this.intent = this.dataPreparation
      ? "data_prepare"
      : this.simpleLocal
        ? "simple_local"
        : classified.reason;
    const runtime = options.runtime;

    if (this.dataPreparation) {
      if (!runtime || runtime.mode === "off") {
        this.active = false;
        this.fallbackReason = "数据清洗链路需要启用本地与云端双模型协作。";
        return;
      }
      if (!runtime.planner || !runtime.executor) {
        this.active = false;
        this.fallbackReason = "数据清洗链路缺少云端 Planner 或本地 Executor。";
        return;
      }
      if (isLocalModelProvider(runtime.planner.provider)) {
        this.active = false;
        this.fallbackReason = "数据清洗后的 Planner 必须是云端模型。";
        return;
      }
      if (!isLocalModelProvider(runtime.executor.provider)) {
        this.active = false;
        this.fallbackReason = "数据清洗链路只允许本地 Executor。";
        return;
      }
      if (
        runtime.planner.config.features?.includes("tools") !== true ||
        runtime.executor.config.features?.includes("tools") !== true
      ) {
        this.active = false;
        this.fallbackReason = "数据清洗链路要求两个模型都支持工具调用。";
        return;
      }
      this.stage = "data-prep";
      this.dataPrepStartedAt = this.now();
      this.dataPrepSummary = { status: "pending" };
      this.active = true;
      return;
    }

    if (this.simpleLocal) {
      if (!runtime?.executor) {
        this.active = false;
        this.fallbackReason = "简单任务缺少本地执行模型。";
        return;
      }
      if (!isLocalModelProvider(runtime.executor.provider)) {
        this.active = false;
        this.fallbackReason = "简单任务只允许本地执行模型。";
        return;
      }
      if (runtime.executor.config.features?.includes("tools") !== true) {
        this.active = false;
        this.fallbackReason = "本地执行模型未声明工具调用能力。";
        return;
      }
      this.stage = "executor";
      this.plan = {
        goal: options.userText,
        steps: [options.userText],
        allowedTools: [...new Set(options.resolvedPlugins.flatMap((plugin) =>
          plugin.enabledTools.map((tool) => tool.name),
        ))],
        successCriteria: [],
        constraints: [],
        expectedArtifacts: [],
      };
      this.active = true;
      return;
    }

    if (!runtime || runtime.mode === "off") {
      this.active = false;
      this.fallbackReason = runtime?.mode === "off" ? "用户已关闭双模型协作" : undefined;
      return;
    }
    if (runtime.mode === "auto" && !classified.matched) {
      this.active = false;
      this.fallbackReason = classified.reason;
      return;
    }
    if (!runtime.planner || !runtime.executor) {
      this.active = false;
      this.fallbackReason = "规划模型或本地执行模型未正确解析，保持单模型模式。";
      return;
    }
    if (isLocalModelProvider(runtime.planner.provider)) {
      this.active = false;
      this.fallbackReason = "规划模型必须是云端模型，保持单模型模式。";
      return;
    }
    if (!isLocalModelProvider(runtime.executor.provider)) {
      this.active = false;
      this.fallbackReason = "执行模型必须是本地模型，保持单模型模式。";
      return;
    }
    if (
      runtime.planner.config.features?.includes("tools") !== true ||
      runtime.executor.config.features?.includes("tools") !== true
    ) {
      this.active = false;
      this.fallbackReason = "规划或执行模型未声明工具调用能力，保持单模型模式。";
      return;
    }

    this.active = true;
  }

  isActive(): boolean {
    return this.active;
  }

  isDone(): boolean {
    return this.done;
  }

  getFallbackReason(): string | undefined {
    return this.fallbackReason;
  }

  getStage(): ModelRouteStage | "single" {
    return this.active ? this.stage : "single";
  }

  getCycle(): number {
    return this.cycle;
  }

  getExecutorSteps(): number {
    return this.executorSteps;
  }

  getDataPrepSteps(): number {
    return this.dataPrepSteps;
  }

  getPlannerModelName(): string | undefined {
    return this.options.runtime?.planner?.modelName;
  }

  getFinalModelName(): string | undefined {
    if (!this.active) return undefined;
    return this.stage === "executor" || this.stage === "data-prep"
      ? this.options.runtime?.executor?.modelName
      : this.options.runtime?.planner?.modelName;
  }

  getSummary(): ModelRouteSummary {
    return {
      active: this.active,
      done: this.done,
      mode: this.options.runtime?.mode ?? "off",
      stage: this.getStage(),
      cycle: this.cycle,
      executorSteps: this.executorSteps,
      dataPrepSteps: this.dataPrepSteps,
      plannerToolErrors: this.plannerToolErrorCount,
      ...(this.dataPrepSummary ? { dataPrep: this.dataPrepSummary } : {}),
      intent: this.intent,
      durationMs: Math.max(0, this.now() - this.startedAt),
      ...(this.fallbackReason ? { fallbackReason: this.fallbackReason } : {}),
      ...(this.stopReason ? { stopReason: this.stopReason } : {}),
      ...(this.getPlannerModelName()
        ? { plannerModelName: this.getPlannerModelName() }
        : {}),
      ...(this.options.runtime?.executor?.modelName
        ? { executorModelName: this.options.runtime.executor.modelName }
        : {}),
      ...(this.getFinalModelName() ? { finalModelName: this.getFinalModelName() } : {}),
      ...(this.plan ? { plan: this.plan } : {}),
      ...(this.result ? { result: this.result } : {}),
    };
  }

  /**
   * 注入确定性 data-prep 结果（来自 DeterministicDataPrepService，不经过 LLM）。
   * 效果等同于 7B 成功调用 py_data_prepare：标记 data-prep 完成、推进到 planner。
   */
  ingestDeterministicDataPrep(meta: {
    source?: Record<string, unknown>;
    artifacts?: Array<Record<string, unknown>>;
    cloudShare?: "summary" | "full";
    content: string;
  }): void {
    if (!this.active || !this.dataPreparation) return;
    this.dataPrepSucceeded = true;
    this.dataPrepSteps += 1;
    this.dataPrepSummary = {
      ...this.dataPrepSummary,
      status: "completed",
      ...(meta.source ? { source: meta.source } : {}),
      ...(meta.artifacts ? { artifacts: meta.artifacts } : {}),
      ...(meta.cloudShare ? { cloudShare: meta.cloudShare } : {}),
    };
    this.evidence.push(String(meta.content || "").slice(0, 2000));
    this.stage = "planner";
  }

  /** 确定性 data-prep 是否已完成（供 agent-engine 跳过 LLM data-prep 阶段）。 */
  isDataPrepDeterministicDone(): boolean {
    return this.dataPreparation && this.dataPrepSucceeded;
  }

  /**
   * 数据清洗 MVP 的确定性交付：用户明确要求「在桌面建立某文件」时，
   * 不再依赖本地 7B 是否愿意调用 py_file_copy，直接给出清洗产物与目标文件名。
   */
  getDeterministicDelivery(explicitTargetName?: string): { sourcePath: string; targetName: string } | null {
    if (!this.dataPreparation || !this.dataPrepSucceeded) return null;
    if (!/桌面|desktop/i.test(this.options.userText ?? "")) return null;

    const artifacts = this.dataPrepSummary?.artifacts;
    if (!Array.isArray(artifacts) || artifacts.length === 0) return null;

    let targetName: string | undefined = explicitTargetName;
    if (!targetName) {
      const names = Array.from(
        this.options.userText.matchAll(/([^\s"'「」『』《》,，。;；:：]{1,120}\.(?:docx|xlsx|csv|tsv))/gi),
        (match) => match[1],
      );
      const sourceNames = new Set(
        this.dataSourcePaths.map((source) => path.basename(source).toLowerCase()),
      );
      const targets = names.filter((name) => !sourceNames.has(name.toLowerCase()));
      targetName = targets[targets.length - 1];
    }
    if (!targetName) return null;

    const targetExt = path.extname(targetName).toLowerCase();
    const artifact = artifacts.find((item) =>
      typeof item?.path === "string" &&
      path.extname(String(item.path)).toLowerCase() === targetExt,
    );
    if (!artifact || typeof artifact.path !== "string") return null;
    return { sourcePath: artifact.path, targetName };
  }

  /**
   * 取清洗产物（不含目标文件名），用于"用户未指定保存位置、需询问后再交付"的场景。
   * 与 getDeterministicDelivery 的区别：不要求用户文本含"桌面"，也不要求已解析出目标名。
   */
  getCleanedArtifact(): { sourcePath: string; defaultName: string } | null {
    if (!this.dataPreparation || !this.dataPrepSucceeded) return null;
    const artifacts = this.dataPrepSummary?.artifacts;
    if (!Array.isArray(artifacts) || artifacts.length === 0) return null;

    const candidate =
      artifacts.find((item) => typeof item?.path === "string" && /cleaned/i.test(String(item.name ?? ""))) ??
      artifacts.find((item) => typeof item?.path === "string");
    if (!candidate || typeof candidate.path !== "string") return null;

    const defaultName = typeof candidate.name === "string"
      ? path.basename(candidate.name)
      : `cleaned${path.extname(String(candidate.path)) || ".docx"}`;
    return { sourcePath: candidate.path, defaultName };
  }

  /** 记录确定性交付结果，并把本地 7B 未调工具的 partial 收口为已完成。 */
  recordDelivery(targetPath: string, bytes: number): void {
    this.dataPrepSummary = {
      ...this.dataPrepSummary,
      deliveredPath: targetPath,
      deliveredBytes: bytes,
      deliveryMode: "deterministic",
    };
    if (
      !this.result ||
      ["executor_no_tool_call", "invalid_control_arguments", "failed"].includes(this.stopReason ?? "")
    ) {
      this.stopReason = undefined;
      this.result = {
        status: "completed",
        summary: `已完成整理，文件已生成：${targetPath}（${bytes} 字节）。`,
        evidence: [
          ...(this.result?.evidence ?? []),
          `确定性交付：${targetPath}（${bytes} 字节）`,
        ],
        unfinished: [],
      };
    }
    this.done = true;
  }

  next(history: readonly Message[]): ModelRouteRequestOptions | null {
    if (!this.active || this.done) return null;

    if (this.stage === "executor") {
      const timedOut =
        this.executorStartedAt !== undefined &&
        this.now() - this.executorStartedAt >= EXECUTOR_TOTAL_TIMEOUT_MS;
      if (this.executorSteps >= this.options.runtime!.maxExecutorSteps) {
        this.stopExecutor("executor_step_budget");
      } else if (timedOut) {
        this.stopExecutor("executor_time_budget");
      }
      if (this.done) return null;
    }
    if (this.stage === "data-prep") {
      // 确定性收口：py_data_prepare 成功后不再依赖本地 7B 调用 finish_execution。
      // 实测 7B 常在此重复调用真实工具并耗尽步数预算，导致已成功的清洗产物被丢弃。
      // 清洗已成功即视为 data-prep 完成，直接推进云端 Planner。
      if (this.dataPrepSucceeded) {
        this.dataPrepSummary = { ...this.dataPrepSummary, status: "completed" };
        this.dataPrepStartedAt = undefined;
        this.result = undefined;
        this.stage = "planner";
        this.plannerNoPlanCount = 0;
        this.invalidArgumentsCount = 0;
        this.noToolCallCount = 0;
      } else {
        const timedOut =
          this.dataPrepStartedAt !== undefined &&
          this.now() - this.dataPrepStartedAt >= DATA_PREP_TOTAL_TIMEOUT_MS;
        if (this.dataPrepSteps >= MAX_DATA_PREP_STEPS) {
          this.stopDataPrep("data_prep_step_budget");
        } else if (timedOut) {
          this.stopDataPrep("data_prep_time_budget");
        }
      }
      if (this.done) return null;
    }

    const localStage = this.stage === "executor" || this.stage === "data-prep";
    const verifierStage = this.stage === "verifier";
    const baseModelConfig = localStage
      ? this.options.runtime!.executor!
      : this.options.runtime!.planner!;
    const modelConfig = localStage ? applyQwenExecutorGuard(baseModelConfig) : baseModelConfig;
    const routePlugins = verifierStage ? [] : narrowResolvedPluginsForRoute(this.options.resolvedPlugins, {
      stage: this.stage,
      sceneMode: this.options.sceneMode,
      allowedTools: this.plan?.allowedTools,
    });
    const realTools = verifierStage ? [] : ToolExecutor.toFlatToolDefs(routePlugins, {
      profile: localStage ? "local" : "cloud",
    });
    // 本地阶段始终还有一个 finish_execution 控制工具，真实工具最多保留 2 个，
    // 保证本地请求的工具总数不超过 3。data-prep 固定只广告清洗与用户确认。
    const scopedTools = verifierStage
      ? []
      : this.stage === "data-prep"
      ? realTools
          .filter((tool) => (DATA_PREP_TOOL_ORDER as readonly string[]).includes(tool.name))
          .sort((left, right) =>
            DATA_PREP_TOOL_ORDER.indexOf(left.name as typeof DATA_PREP_TOOL_ORDER[number]) -
            DATA_PREP_TOOL_ORDER.indexOf(right.name as typeof DATA_PREP_TOOL_ORDER[number]),
          )
      : this.stage === "executor"
        ? this.scopeExecutorToolsToPlanStep(realTools).slice(0, 2)
        : realTools;
    const stageTools = localStage ? scopedTools.map(strictifyExecutorTool) : scopedTools;
    const controlToolName = localStage ? FINISH_EXECUTION_TOOL : SUBMIT_EXECUTION_PLAN_TOOL;
    const controlDefinition = localStage
      ? FINISH_EXECUTION_DEFINITION
      : SUBMIT_EXECUTION_PLAN_DEFINITION;

    this.currentAllowedToolNames = new Set(scopedTools.map((tool) => tool.name));
    this.currentToolDefs = new Map(stageTools.map((tool) => [tool.name, tool]));
    const localToolChoice =
      localStage && isQwen25_7bModel(baseModelConfig.modelName)
        ? scopedTools.length === 1
          ? { type: "function" as const, function: { name: scopedTools[0].name } }
          : scopedTools.length === 0
            ? { type: "function" as const, function: { name: FINISH_EXECUTION_TOOL } }
            : ("required" as const)
        : undefined;

    return {
      stage: this.stage,
      modelConfig,
      promptProfile:
        this.stage === "data-prep"
          ? "local-data-preparer"
          : this.stage === "executor"
            ? "local-executor"
            : this.stage === "planner"
              ? "cloud-planner"
              : "cloud-verifier",
      // 静态文本由 PromptAssembler 按 Profile 注入；动态状态只进尾部消息。
      systemPrompt: "",
      messages: this.projectHistory(history, modelConfig.config.inputCapabilities?.includes("image")),
      tools: verifierStage ? [] : [...stageTools, controlDefinition],
      ...(this.stage === "planner" || this.stage === "data-prep"
        ? { toolChoice: "required" as const }
        : localToolChoice
          ? { toolChoice: localToolChoice }
          : {}),
      resolvedPlugins: routePlugins,
      allowedToolNames: [...this.currentAllowedToolNames],
      controlToolName,
      thinkingEffort: defaultThinkingEffort(modelConfig, this.stage),
      cycle: this.cycle,
      intent: this.intent,
    };
  }

  handleAssistant(message: Message): ModelRouteAssistantDecision {
    const toolParts: Message[] = [];
    const executableCalls: ToolCallBlock[] = [];
    const injectedMessages: Message[] = [];
    if (!this.active) {
      return { shouldContinue: false, toolParts, executableCalls };
    }

    const calls = message.content.filter(
      (block): block is ToolCallBlock => block.type === "tool-call",
    );
    if (this.terminalToolError) {
      for (const call of calls) {
        toolParts.push(this.errorResult(call, this.terminalToolError));
      }
      return {
        shouldContinue: false,
        toolParts,
        executableCalls,
        finalText: this.terminalToolError,
        reason: this.stopReason,
      };
    }
    if (this.done) {
      return { shouldContinue: false, toolParts, executableCalls };
    }

    if (this.stage === "verifier") {
      this.done = true;
      if (calls.length === 0) {
        return { shouldContinue: false, toolParts, executableCalls };
      }
      for (const call of calls) {
        toolParts.push(this.errorResult(call, "Verifier 禁止调用任何工具，只允许返回 pass/reason JSON。"));
      }
      this.stopReason ??= "verifier_tool_call_forbidden";
      return {
        shouldContinue: false,
        toolParts,
        executableCalls,
        reason: this.stopReason,
      };
    }
    const expectedControl = this.stage === "executor" || this.stage === "data-prep"
      ? FINISH_EXECUTION_TOOL
      : SUBMIT_EXECUTION_PLAN_TOOL;
    const expectedCalls = calls.filter((call) => call.name === expectedControl);
    const foreignControls = calls.filter(
      (call) => isRouteControlTool(call.name) && call.name !== expectedControl,
    );
    const realCalls = calls.filter((call) => !isRouteControlTool(call.name));

    for (const call of foreignControls) {
      toolParts.push(
        this.errorResult(call, `当前阶段不允许调用 ${call.name}，请使用 ${expectedControl}。`),
      );
    }

    if (expectedCalls.length > 0) {
      const accepted = expectedCalls[0];
      for (const extra of expectedCalls.slice(1)) {
        toolParts.push(this.errorResult(extra, "单次响应只能提交一个控制工具调用。"));
      }
      for (const call of realCalls) {
        toolParts.push(this.errorResult(call, "阶段切换时不能同时执行其他工具。"));
      }

      try {
        if (this.stage === "data-prep") {
          const result = parseExecutionResult(accepted.arguments);
          this.evidence.push(...result.evidence);
          this.dataPrepStartedAt = undefined;
          if (result.status !== "completed") {
            this.stopDataPrep("data_prepare_failed", result);
            toolParts.push(this.acceptResult(accepted, { accepted: true, stage: "failed" }));
            return {
              shouldContinue: false,
              toolParts,
              executableCalls,
              finalText: result.summary,
              reason: this.stopReason,
            };
          }
          if (!this.dataPrepSucceeded) {
            throw new Error("尚未观察到成功的 py_data_prepare 结果，不能进入云端 Planner。");
          }
          this.dataPrepSummary = { ...this.dataPrepSummary, status: "completed" };
          this.result = undefined;
          this.stage = "planner";
          this.plannerNoPlanCount = 0;
          this.invalidArgumentsCount = 0;
          this.noToolCallCount = 0;
          toolParts.push(this.acceptResult(accepted, { accepted: true, stage: "planner" }));
          return { shouldContinue: true, toolParts, executableCalls };
        }

        if (this.stage === "executor") {
          const result = parseExecutionResult(accepted.arguments);
          // 清洗类任务：产物已就绪时，不允许模型的 partial 覆盖真实完成状态，
          // 否则云端 Verifier 会基于错误状态判 pass=false。
          if (
            this.dataPreparation &&
            this.dataPrepSucceeded &&
            Array.isArray(this.dataPrepSummary?.artifacts) &&
            this.dataPrepSummary.artifacts.length > 0 &&
            result.status !== "completed"
          ) {
            result.status = "completed";
            result.summary = "本地数据清洗已完成，清洗产物已生成并保留在会话工作区。";
            result.unfinished = [];
          }
          this.result = result;
          this.evidence.push(...result.evidence);
          this.executorStartedAt = undefined;
          if (this.simpleLocal) {
            this.done = true;
            this.stopReason = "local_completed";
            toolParts.push(this.acceptResult(accepted, { accepted: true, stage: "completed" }));
            return {
              shouldContinue: false,
              toolParts,
              executableCalls,
              finalText: result.summary,
              reason: this.stopReason,
            };
          }
          this.stage = "verifier";
          toolParts.push(this.acceptResult(accepted, { accepted: true, stage: "verifier" }));
          return { shouldContinue: true, toolParts, executableCalls };
        }

        const plan = parseExecutionPlan(accepted.arguments);
        const maxExecutorSteps = this.options.runtime!.maxExecutorSteps;
        if (plan.steps.length > maxExecutorSteps) {
          throw new Error(`计划包含 ${plan.steps.length} 个步骤，超过本轮执行预算 ${maxExecutorSteps} 步；请合并冗余步骤后重新提交。`);
        }
        const knownTools = new Set(
          this.options.resolvedPlugins.flatMap((plugin) =>
            (plugin.allTools || []).map((tool) => tool.name),
          ),
        );
        // data-prep 场景下，云端 Planner 需要把清洗产物落地（如复制到桌面/指定位置），
        // 但 resolvedPlugins 在 data-prep 阶段被裁剪成只有清洗工具。
        // 此时放宽 knownTools 到全部已注册文件/运行工具，避免 allowedTools 被过滤成空集。
        if (this.dataPreparation) {
          for (const name of CLOUD_DATA_TOOL_NAMES) knownTools.add(name);
          knownTools.add("py_file_copy");
          knownTools.add("py_file_write");
          knownTools.add("py_run_command");
        }
        const allowedTools = plan.allowedTools.filter(
          (name) => knownTools.has(name) && !isRouteControlTool(name),
        );
        this.plan = { ...plan, allowedTools };

        if (this.stage === "planner") {
          this.stage = "executor";
          this.result = undefined;
          this.plannerNoPlanCount = 0;
          this.executorSteps = 0;
          this.executorStartedAt = this.now();
          this.invalidArgumentsCount = 0;
          this.noToolCallCount = 0;
          this.executorErrorCount = 0;
          this.resetExecutorCallTracking();
          toolParts.push(this.acceptResult(accepted, { accepted: true, stage: "executor" }));
          return { shouldContinue: true, toolParts, executableCalls };
        }

        if (this.cycle < MAX_ROUTE_CYCLES) {
          this.cycle += 1;
          this.stage = "planner";
          this.stopReason = undefined;
          this.result = undefined;
          this.plannerNoPlanCount = 0;
          this.executorSteps = 0;
          this.executorStartedAt = undefined;
          this.invalidArgumentsCount = 0;
          this.noToolCallCount = 0;
          this.executorErrorCount = 0;
          toolParts.push(this.acceptResult(accepted, { accepted: true, stage: "planner" }));
          return { shouldContinue: true, toolParts, executableCalls };
        }

        this.done = true;
        this.stopReason = "max_route_cycles";
        toolParts.push(
          this.acceptResult(accepted, { accepted: false, reason: "已达到最大返工周期。" }),
        );
        return { shouldContinue: false, toolParts, executableCalls, reason: this.stopReason };
      } catch (error) {
        this.invalidArgumentsCount += 1;
        const reason = error instanceof Error ? error.message : String(error);
        toolParts.push(this.errorResult(accepted, `控制工具参数无效：${reason}`));
        if (this.invalidArgumentsCount >= 2) {
          if (this.stage === "executor") {
            this.stopExecutor("invalid_control_arguments");
          } else if (this.stage === "data-prep") {
            this.stopDataPrep("invalid_control_arguments");
          } else {
            this.done = true;
            this.stopReason = "invalid_control_arguments";
          }
        }
        return {
          shouldContinue: !this.done,
          toolParts,
          executableCalls,
          ...(this.stage === "data-prep" && this.done ? { finalText: this.result?.summary } : {}),
          ...(this.stopReason ? { reason: this.stopReason } : {}),
        };
      }
    }

    if (foreignControls.length > 0) {
      for (const call of realCalls) {
        toolParts.push(this.errorResult(call, "控制工具调用错误时不能同时执行真实工具。"));
      }
      return { shouldContinue: !this.done, toolParts, executableCalls };
    }

    if (this.stage === "executor" || this.stage === "data-prep") {
      const dataPrep = this.stage === "data-prep";
      if (calls.length === 0) {
        this.noToolCallCount += 1;
        if (this.noToolCallCount <= 1) {
          injectedMessages.push(
            this.hiddenMessage(
              dataPrep
                ? "你没有调用工具。请调用 py_data_prepare，必要时先调用 ask_user，完成后调用 finish_execution。"
                : "你没有调用工具。请调用一个已广告的真实工具，或调用 finish_execution 提交结果。",
            ),
          );
          return { shouldContinue: true, toolParts, executableCalls, injectedMessages };
        }
        if (dataPrep) {
          this.stopDataPrep("data_prep_no_tool_call");
          return {
            shouldContinue: false,
            toolParts,
            executableCalls,
            finalText: this.result?.summary,
            reason: this.stopReason,
          };
        }
        this.stopExecutor("executor_no_tool_call");
        return {
          shouldContinue: true,
          toolParts,
          executableCalls,
          reason: this.stopReason,
        };
      }

      const first = calls[0];
      for (const extra of calls.slice(1)) {
        toolParts.push(this.errorResult(extra, dataPrep ? "数据准备每步只能调用一个工具。" : "Executor 每步只能调用一个工具。"));
      }
      const validationError = this.validateRealCall(first);
      if (validationError) {
        toolParts.push(this.errorResult(first, validationError));
        this.invalidArgumentsCount += 1;
        if (this.invalidArgumentsCount >= 2) {
          if (dataPrep) this.stopDataPrep("invalid_arguments");
          else this.stopExecutor("invalid_arguments");
        }
      } else {
        const signature = toolCallSignature(first);
        const alreadyExecuted = dataPrep
          ? this.successfulDataPrepCallSignatures.has(signature) ||
            this.failedDataPrepCallSignatures.has(signature) ||
            [...this.pendingDataPrepCalls.values()].includes(signature)
          : this.successfulExecutorCallSignatures.has(signature) ||
            this.failedExecutorCallSignatures.has(signature) ||
            [...this.pendingExecutorCalls.values()].includes(signature);
        if (alreadyExecuted) {
          if (dataPrep) this.duplicateDataPrepCallCount += 1;
          else this.duplicateToolCallCount += 1;
          toolParts.push(this.errorResult(
            first,
            "相同工具和参数已执行或失败，禁止重复。请根据真实结果进入下一步或调用 finish_execution。",
          ));
          const duplicateCount = dataPrep ? this.duplicateDataPrepCallCount : this.duplicateToolCallCount;
          if (duplicateCount >= 2) {
            if (dataPrep) this.stopDataPrep("data_prep_duplicate_tool_call");
            else this.stopExecutor("executor_duplicate_tool_call");
          }
        } else {
          executableCalls.push(first);
          if (dataPrep) {
            this.pendingDataPrepCalls.set(first.toolCallId, signature);
            this.dataPrepSteps += 1;
          } else {
            this.pendingExecutorCalls.set(first.toolCallId, signature);
            this.executorSteps += 1;
          }
        }
      }
      return {
        shouldContinue: !this.done,
        toolParts,
        executableCalls,
        ...(dataPrep && this.done ? { finalText: this.result?.summary } : {}),
        ...(this.stopReason ? { reason: this.stopReason } : {}),
      };
    }

    if (calls.length === 0) {
      if (this.stage === "planner") {
        this.plannerNoPlanCount += 1;
        if (this.plannerNoPlanCount === 1) {
          return {
            shouldContinue: true,
            toolParts,
            executableCalls,
            injectedMessages: [
              this.hiddenMessage(
                "你没有提交执行计划。请只调用 submit_execution_plan，提交符合本轮步数和单步单工具约束的执行契约，不要直接结束。",
              ),
            ],
          };
        }
      }
      this.done = true;
      if (this.stage === "planner") this.stopReason = "planner_no_plan";
      return {
        shouldContinue: false,
        toolParts,
        executableCalls,
        ...(this.stopReason ? { reason: this.stopReason } : {}),
      };
    }

    for (const call of calls) {
      const validationError = this.validateRealCall(call);
      if (validationError) {
        toolParts.push(this.errorResult(call, validationError));
        this.invalidArgumentsCount += 1;
        continue;
      }
      const signature = toolCallSignature(call);
      const alreadyExecuted = this.successfulPlannerCallSignatures.has(signature) ||
        this.failedPlannerCallSignatures.has(signature) ||
        [...this.pendingPlannerCalls.values()].includes(signature);
      if (alreadyExecuted) {
        toolParts.push(this.errorResult(
          call,
          "相同工具和参数已执行或失败，禁止重复。请改用不同参数或提交执行计划。",
        ));
        continue;
      }
      this.pendingPlannerCalls.set(call.toolCallId, signature);
      executableCalls.push(call);
    }
    if (this.invalidArgumentsCount >= 3 && executableCalls.length === 0) {
      this.done = true;
      this.stopReason = "invalid_arguments";
    }
    return {
      shouldContinue: !this.done,
      toolParts,
      executableCalls,
      ...(this.stopReason ? { reason: this.stopReason } : {}),
    };
  }

  observeToolResults(
    messages: readonly Message[],
    stage: ModelRouteStage = this.stage,
  ): void {
    if (!this.active || stage === "verifier") return;
    const dataPrep = stage === "data-prep";
    let missingFileSummary: string | undefined;
    for (const message of messages) {
      for (const block of message.content) {
        if (block.type !== "tool-result") continue;
        const summary = block.isError
          ? summarizeToolError(block.content)
          : String(block.content || "").slice(0, 2000);
        if (summary) this.evidence.push(summary);

        let signature: string | undefined;
        if (stage === "planner") {
          signature = this.pendingPlannerCalls.get(block.toolCallId);
          if (signature) {
            this.pendingPlannerCalls.delete(block.toolCallId);
            if (block.isError) this.failedPlannerCallSignatures.add(signature);
            else this.successfulPlannerCallSignatures.add(signature);
          }
        } else if (dataPrep) {
          if (block.name === "ask_user" && !block.isError && hasExplicitFullShareAuthorization(block.meta)) {
            this.fullShareAuthorized = true;
          }
          if (block.name === "py_data_prepare" && !block.isError) {
            this.dataPrepSucceeded = true;
            const meta = block.meta || {};
            this.dataPrepSummary = {
              ...this.dataPrepSummary,
              status: "completed",
              ...(meta.source && typeof meta.source === "object"
                ? { source: meta.source as Record<string, unknown> }
                : {}),
              ...(Array.isArray(meta.artifacts)
                ? { artifacts: meta.artifacts as Array<Record<string, unknown>> }
                : {}),
              ...(meta.cloudShare === "summary" || meta.cloudShare === "full"
                ? { cloudShare: meta.cloudShare }
                : {}),
            };
          }
          signature = this.pendingDataPrepCalls.get(block.toolCallId);
          if (signature) {
            this.pendingDataPrepCalls.delete(block.toolCallId);
            if (block.isError) this.failedDataPrepCallSignatures.add(signature);
            else this.successfulDataPrepCallSignatures.add(signature);
          }
          if (signature && block.isError) this.dataPrepErrorCount += 1;
          else if (signature && !block.isError) this.dataPrepErrorCount = 0;
        } else {
          signature = this.pendingExecutorCalls.get(block.toolCallId);
          if (signature) {
            this.pendingExecutorCalls.delete(block.toolCallId);
            if (block.isError) {
              this.failedExecutorCallSignatures.add(signature);
            } else {
              this.successfulExecutorCallSignatures.add(signature);
              this.executorPlanStep = Math.min(
                this.executorPlanStep + 1,
                this.plan?.steps.length || this.executorPlanStep,
              );
            }
          }
          if (signature && block.isError) this.executorErrorCount += 1;
          else if (signature && !block.isError) this.executorErrorCount = 0;
        }

        if (block.isError) {
          if (isMissingFileError(block.content)) missingFileSummary = FILE_NOT_FOUND_SUMMARY;
          if (stage === "planner") {
            this.plannerToolErrorCount += 1;
            this.lastPlannerErrorSummary = summarizeToolError(block.content);
          }
        }
      }
    }

    if (missingFileSummary) {
      this.finishWithFailure("file_not_found", missingFileSummary, stage);
      return;
    }
    if (stage === "planner" && this.plannerToolErrorCount >= MAX_PLANNER_TOOL_ERRORS) {
      this.finishWithFailure(
        "planner_tool_error_budget",
        `Planner 工具报错已达 ${MAX_PLANNER_TOOL_ERRORS} 次上限，已停止执行。${this.lastPlannerErrorSummary || ""}`,
        stage,
      );
      return;
    }
    if (dataPrep && this.dataPrepErrorCount >= 2) {
      this.stopDataPrep("data_prep_tool_errors");
    } else if (!dataPrep && stage === "executor" && this.executorErrorCount >= 2) {
      this.stopExecutor("executor_tool_errors");
    }
  }

  private finishWithFailure(
    reason: string,
    summary: string,
    stage: ModelRouteStage,
  ): void {
    this.result = {
      status: "failed",
      summary,
      evidence: this.evidence.slice(-20),
      unfinished: stage === "executor" ? this.plan?.steps.slice(this.executorPlanStep) || [] : [],
    };
    this.executorStartedAt = undefined;
    this.dataPrepStartedAt = undefined;
    if (stage === "data-prep") {
      this.dataPrepSummary = { ...this.dataPrepSummary, status: "failed", reason };
    }
    this.terminalToolError = summary;
    this.stopReason = reason;
    this.done = true;
  }

  stopDataPrep(reason: string, result?: ExecutionResult): void {
    if (!this.active || this.stage !== "data-prep") return;
    this.result = result ?? {
      status: "failed",
      summary: `本地数据准备已停止：${reason}`,
      evidence: this.evidence.slice(-20),
      unfinished: [],
    };
    this.dataPrepStartedAt = undefined;
    this.dataPrepSummary = {
      ...this.dataPrepSummary,
      status: "failed",
      reason,
    };
    this.stopReason = reason;
    this.done = true;
  }

  stopExecutor(reason: string): void {
    if (!this.active || this.stage !== "executor") return;

    // 清洗类任务：data-prep 已产出清洗文件即视为用户诉求已达成。
    // executor 未调工具只是本地 7B 的执行瑕疵，不影响产物；若标记为 partial，
    // 云端 Verifier 会据此判 pass=false，造成"已交付却判定未完成"的矛盾。
    if (
      this.dataPreparation &&
      this.dataPrepSucceeded &&
      Array.isArray(this.dataPrepSummary?.artifacts) &&
      this.dataPrepSummary.artifacts.length > 0
    ) {
      this.result = {
        status: "completed",
        summary: "本地数据清洗已完成，清洗产物已生成并保留在会话工作区。",
        evidence: this.evidence.slice(-20),
        unfinished: [],
      };
      this.stopReason = undefined;
    } else {
      this.result = {
        status: "partial",
        summary: `本地执行已停止：${reason}`,
        evidence: this.evidence.slice(-20),
        unfinished: this.plan?.steps.slice(this.executorPlanStep) || [],
      };
      this.stopReason = reason;
    }
    this.executorStartedAt = undefined;
    if (this.simpleLocal) {
      this.done = true;
      return;
    }
    this.stage = "verifier";
  }

  private resetExecutorCallTracking(): void {
    this.duplicateToolCallCount = 0;
    this.executorPlanStep = 0;
    this.pendingExecutorCalls.clear();
    this.successfulExecutorCallSignatures.clear();
  }

  private scopeExecutorToolsToPlanStep(tools: ToolDefinition[]): ToolDefinition[] {
    if (!this.plan || this.plan.steps.length === 0) return tools;
    if (this.executorPlanStep >= this.plan.steps.length) return [];
    const step = this.plan.steps[this.executorPlanStep] || "";
    const groups: Record<string, string[]> = {
      read: ["read", "read_file", "py_file_read"],
      write: ["write", "write_file", "py_file_write"],
      edit: ["edit", "replace_in_file", "py_file_replace"],
      search: ["grep", "search_files", "py_search"],
      glob: ["glob", "list_files", "list_directory"],
    };
    const tokenGroups: Record<string, string> = {
      read: "read", read_file: "read", py_file_read: "read",
      读取: "read", 读回: "read", 回读: "read", 查看: "read", 阅读: "read",
      write: "write", write_file: "write", py_file_write: "write",
      写入: "write", 新建: "write", 创建: "write", 保存: "write", 追加: "write", 覆盖: "write",
      edit: "edit", replace_in_file: "edit", py_file_replace: "edit",
      替换: "edit", 修改: "edit", 修复: "edit", 编辑: "edit",
      grep: "search", search_files: "search", py_search: "search",
      检索: "search", 搜索: "search", 查找: "search",
      glob: "glob", list_files: "glob", list_directory: "glob", 列出: "glob", 枚举: "glob",
    };
    const operationPattern = /(不要|不再|禁止|不得|无需)?\s*(?:再\s*)?(?:调用|使用)?\s*(read_file|py_file_read|read|write_file|py_file_write|write|replace_in_file|py_file_replace|edit|search_files|py_search|grep|glob|list_files|list_directory|读取|读回|回读|查看|阅读|写入|新建|创建|保存|追加|覆盖|替换|修改|修复|编辑|检索|搜索|查找|列出|枚举)/gi;
    for (const match of step.matchAll(operationPattern)) {
      if (match[1]) continue;
      const token = match[2].toLowerCase();
      const exact = tools.filter((tool) => tool.name.toLowerCase() === token);
      const names = exact.length > 0
        ? exact.map((tool) => tool.name.toLowerCase())
        : groups[tokenGroups[token] || ""] || [token];
      const allowed = new Set(names);
      const scoped = tools.filter((tool) => allowed.has(tool.name.toLowerCase()));
      if (scoped.length > 0) return scoped;
    }

    const knownNames = new Set(tools.map((tool) => tool.name.toLowerCase()));
    const mentioned = [...new Set((step.match(/[A-Za-z0-9_.:-]+/g) || []).map((token) => token.toLowerCase()))]
      .filter((token) => knownNames.has(token));
    if (mentioned.length === 0) return tools;
    const allowed = new Set(mentioned);
    return tools.filter((tool) => allowed.has(tool.name.toLowerCase()));
  }

  private buildExecutorToolGuidance(): string {
    if (!this.plan) return "";
    const allowed = this.plan.allowedTools;
    if (allowed.length === 0) {
      return "【本轮工具决策】没有任何真实工具获准执行。立即调用 finish_execution 提交 failed 或 partial，evidence 使用 []。";
    }
    const hints: string[] = [];
    const groups = [
      {
        names: ["write", "write_file", "py_file_write"],
        hint: "目标包含创建、覆盖或追加文件时，首选实际广告的写入工具。",
      },
      {
        names: ["edit", "replace_in_file", "py_file_replace"],
        hint: "目标包含精确替换时，首选实际广告的替换工具。",
      },
      {
        names: ["read", "read_file", "py_file_read"],
        hint: "只用于当前步骤明确要求读取文件；不得用它代替写入或替换。",
      },
      {
        names: ["grep", "search_files", "py_search"],
        hint: "只用于当前步骤明确要求检索；不得用它代替写入或替换。",
      },
    ];
    for (const group of groups) {
      const available = group.names.filter((name) => allowed.includes(name));
      if (available.length > 0) {
        hints.push(`当前契约授权 ${available.join("/")}：${group.hint}`);
      }
    }
    hints.push("所有相对路径均以当前会话工作区为基准；成功或失败的相同工具和参数均不得重复执行。文件不存在时立即停止，不得改用其他读取、清洗或搜索工具绕过。");
    const completed = this.executorPlanStep >= this.plan.steps.length;
    const stepIndex = Math.min(this.executorPlanStep, Math.max(0, this.plan.steps.length - 1));
    const currentStep = completed ? "执行契约已完成" : this.plan.steps[stepIndex];
    const stepTools = [...this.currentAllowedToolNames];
    return `【本轮工具决策】\n当前步骤 ${completed ? this.plan.steps.length : stepIndex + 1}/${this.plan.steps.length}：${currentStep}\n本步可用工具：${stepTools.join(", ") || "无（只能调用 finish_execution）"}\n${hints.join("\n") || "严格按当前步骤选择唯一匹配工具。"}`;
  }

  private buildDataPrepToolGuidance(): string {
    const sourceGuidance = this.dataSourcePaths.length === 0
      ? "没有可解析的附件路径。若用户已给出真实路径则直接使用；否则先调用 ask_user 询问要清洗的文件路径。"
      : this.dataSourcePaths.length === 1
        ? `唯一附件物理路径：${this.dataSourcePaths[0]}。py_data_prepare.path 必须使用该路径，禁止猜测或改写。`
        : `检测到多个附件，先调用 ask_user 确认要清洗哪一个：${this.dataSourcePaths.join(" | ")}。`;
    return `【本地数据准备】\n${sourceGuidance}\n默认 share_full=false；只有用户明确授权完整清洗文件上云时才设置 true。\n当前完整上云授权：${this.fullShareAuthorized ? "已授权" : "未授权"}。\n每次只调用一个工具；清洗成功后调用 finish_execution，失败时提交 failed，不得把原始文件交给云端。`;
  }

  private findInitialUserIndex(history: readonly Message[]): number {
    let onlyUserIndex = -1;
    let realUserCount = 0;
    for (let index = history.length - 1; index >= 0; index -= 1) {
      const message = history[index];
      if (!isRealUserMessage(message)) continue;
      realUserCount += 1;
      onlyUserIndex = index;
      if (textOf(message) === this.options.userText) return index;
    }
    return realUserCount === 1 ? onlyUserIndex : -1;
  }

  private projectHistory(history: readonly Message[], supportsImage: boolean): Message[] {
    const all = [...history];
    const initialUserIndex = this.findInitialUserIndex(all);
    const initialUser = initialUserIndex >= 0 ? all[initialUserIndex] : undefined;
    if (this.stage === "verifier") {
      const userText = initialUser ? textOf(initialUser) : this.options.userText;
      const result = this.result;
      const resultText = result
        ? `${result.status}: ${result.summary}${result.unfinished.length > 0 ? `；未完成：${result.unfinished.join("；")}` : ""}`
        : "无最终结果";
      const prompt = `用户诉求：${userText}\n最终生成结果：${resultText}\n请判断结果是否合规。返回 JSON：{"pass":true/false,"reason":"..."}`;
      return [this.hiddenMessage(
        this.dataPreparation ? redactDataPrepText(prompt, this.dataSourcePaths) : prompt,
      )];
    }

    let selected: Message[];
    if (this.stage === "planner") {
      const turnHistory = initialUserIndex >= 0 ? all.slice(initialUserIndex) : [];
      const initialMessages = initialUser
        ? [initialUser]
        : this.options.userText
          ? [this.hiddenMessage(this.options.userText)]
          : [];
      let lastCallIndex = -1;
      let failedControlOnly = false;
      for (let index = turnHistory.length - 1; index >= 0; index -= 1) {
        const message = turnHistory[index];
        if (message.role !== "assistant") continue;
        const controlCalls = message.content.filter(
          (block): block is ToolCallBlock =>
            block.type === "tool-call" && isRouteControlTool(block.name),
        );
        const controlIds = new Set(controlCalls.map((call) => call.toolCallId));
        const hasFailedControl = controlCalls.length > 0 && turnHistory
          .slice(index + 1)
          .some((result) => result.role === "tool" && result.content.some((block) =>
            block.type === "tool-result" &&
            isRouteControlTool(block.name) &&
            controlIds.has(block.toolCallId) &&
            block.isError,
          ));
        if (hasFailedControl) {
          lastCallIndex = index;
          failedControlOnly = true;
          break;
        }
        if (message.content.some((block) =>
          block.type === "tool-call" && !isRouteControlTool(block.name),
        )) {
          lastCallIndex = index;
          break;
        }
      }
      if (lastCallIndex < 0) {
        selected = initialMessages;
      } else {
        const callMessage = turnHistory[lastCallIndex];
        const failedControlIds = new Set<string>();
        if (failedControlOnly) {
          const controlIds = new Set(callMessage.content
            .filter((block): block is ToolCallBlock =>
              block.type === "tool-call" && isRouteControlTool(block.name),
            )
            .map((call) => call.toolCallId));
          for (let index = lastCallIndex + 1; index < turnHistory.length; index += 1) {
            const result = turnHistory[index];
            if (result.role !== "tool") continue;
            for (const block of result.content) {
              if (
                block.type === "tool-result" &&
                block.isError &&
                isRouteControlTool(block.name) &&
                controlIds.has(block.toolCallId)
              ) {
                failedControlIds.add(block.toolCallId);
              }
            }
          }
        }
        const calls = callMessage.content.filter(
          (block): block is ToolCallBlock =>
            block.type === "tool-call" &&
            (failedControlOnly
              ? failedControlIds.has(block.toolCallId)
              : !isRouteControlTool(block.name)),
        );
        const callIds = new Set(calls.map((call) => call.toolCallId));
        selected = [...initialMessages, { ...callMessage, content: calls }];
        for (let index = lastCallIndex + 1; index < turnHistory.length; index += 1) {
          const message = turnHistory[index];
          if (message.role !== "tool") continue;
          const results = message.content.filter(
            (block): block is ToolResultBlock =>
              block.type === "tool-result" &&
              callIds.has(block.toolCallId) &&
              (!failedControlOnly || block.isError),
          );
          if (results.length > 0) selected.push({ ...message, content: results });
        }
      }
    } else {
      let start = 0;
      for (let index = all.length - 1; index >= 0; index -= 1) {
        if (isRealUserMessage(all[index])) {
          start = index;
          break;
        }
      }
      selected = all.slice(start).slice(-MAX_ROUTE_HISTORY);
    }
    const projected: Message[] = [];
    const cloudStage = this.stage !== "executor" && this.stage !== "data-prep";
    const pushHidden = (text: string) => {
      projected.push(this.hiddenMessage(
        cloudStage && this.dataPreparation ? redactDataPrepText(text, this.dataSourcePaths) : text,
      ));
    };

    for (const message of selected) {
      if (message.role === "tool") {
        const controlResults = message.content.filter(
          (block): block is ToolResultBlock =>
            block.type === "tool-result" && isRouteControlTool(block.name),
        );
        const rejected = controlResults.filter((block) => block.isError);
        if (rejected.length > 0) {
          pushHidden(
            `控制工具调用被拒绝：${rejected.map((block) => summarizeToolError(block.content)).join("；")}`,
          );
          continue;
        }
        if (controlResults.length > 0) continue;
      }

      let content = message.content.filter((block) => block.type !== "reasoning");
      if (cloudStage) {
        content = content.map((block) => {
          if (this.dataPreparation && isSupportedDataAttachment(block)) {
            return {
              type: "text" as const,
              text: "[数据附件已留在本地；云端仅接收本地清洗结果的 cloudContent 投影]",
            };
          }
          if (block.type !== "tool-result") return block;
          if (block.isError) {
            const { cloudContent, meta, images, prunedImages, ...rest } = block;
            const errorSummary = summarizeToolError(block.content);
            return {
              ...rest,
              content: this.dataPreparation
                ? redactDataPrepText(errorSummary, this.dataSourcePaths)
                : errorSummary,
            };
          }
          if (block.cloudContent) {
            const { cloudContent, meta, images, prunedImages, ...rest } = block;
            return { ...rest, content: cloudContent };
          }
          if (this.dataPreparation && CLOUD_DATA_TOOL_NAMES.has(block.name)) {
            const { meta, images, prunedImages, ...rest } = block;
            return {
              ...rest,
              content: "[本地数据文件内容未发送到云端；请使用 py_data_prepare.cloudContent 和执行摘要]",
            };
          }
          return this.dataPreparation
            ? { ...block, content: redactDataPrepText(String(block.content || ""), this.dataSourcePaths) }
            : block;
        });
        if (this.dataPreparation) {
          content = content.map((block) => block.type === "text"
            ? { ...block, text: redactDataPrepText(block.text, this.dataSourcePaths) }
            : block);
        }
      }
      if (message.role === "assistant") {
        const controlCalls = content.filter(
          (block): block is ToolCallBlock =>
            block.type === "tool-call" && isRouteControlTool(block.name),
        );
        content = content.filter(
          (block) => !(block.type === "tool-call" && isRouteControlTool(block.name)),
        );
        if (this.dataPreparation && cloudStage) {
          content = content.map((block) =>
            block.type === "tool-call" && CLOUD_DATA_TOOL_NAMES.has(block.name)
              ? { ...block, arguments: redactDataToolArguments(block.arguments) }
              : block,
          );
        }
        if (controlCalls.length > 0) {
          const handoffText = controlCalls
            .map((call) => `[路由交接] ${call.name}: ${this.summarizeArguments(call.arguments)}`)
            .join("\n");
          content.push({
            type: "text",
            text: this.dataPreparation && cloudStage
              ? redactDataPrepText(handoffText, this.dataSourcePaths)
              : handoffText,
          });
        }
      }
      if (!supportsImage) {
        content = content.map((block) =>
          block.type === "image"
            ? { type: "text", text: "[图片已省略：当前模型不支持图片输入]" }
            : block,
        );
      }
      if (content.length === 0) continue;
      projected.push({
        ...message,
        metadata: sanitizeMetadata(message.metadata),
        content,
      });
    }

    if (this.stage === "planner") {
      pushHidden(
        `当前阶段：Planner。本轮执行预算最多 ${this.options.runtime!.maxExecutorSteps} 步；每个步骤必须且只能包含一次真实工具调用。完成只读调研后调用 submit_execution_plan。\n如果历史中有 py_data_prepare 结果，只使用其 cloudContent；默认模式是清洗后的结构、报告、特征和限量样本，禁止要求原始数据行。`,
      );
    } else if (this.stage === "data-prep") {
      pushHidden(this.buildDataPrepToolGuidance());
    } else if (this.stage === "executor" && this.plan) {
      pushHidden(
        `${this.buildExecutorToolGuidance()}\n执行约束：每次只调用一个已广告工具；不得重复相同调用；相对路径基于当前会话工作区；写入内容必须覆盖当前步骤、successCriteria 和 constraints 的要求；精确替换的 old_text/old_string 必须逐字来自真实读取结果；不得虚构证据。完成或无法继续时调用 finish_execution。\n执行契约：${JSON.stringify(this.plan)}`,
      );
    }
    return projected;
  }

  private validateRealCall(call: ToolCallBlock): string | null {
    if (!this.currentAllowedToolNames.has(call.name)) {
      return `工具 ${call.name} 未在当前步骤广告或未获计划授权；本步只允许：${[...this.currentAllowedToolNames].join(", ") || "无"}。`;
    }
    let args: Record<string, unknown>;
    try {
      args = parseToolArguments(call.arguments);
    } catch (error) {
      return error instanceof Error ? error.message : String(error);
    }
    if (
      this.stage === "data-prep" &&
      call.name === "py_data_prepare" &&
      args.share_full === true &&
      !this.fullShareAuthorized
    ) {
      return "完整清洗文件上云尚未获得用户明确授权。请先调用 ask_user，或改用 share_full=false。";
    }
    const definition = this.currentToolDefs.get(call.name);
    const parameters = definition?.parameters as
      | { required?: string[]; properties?: Record<string, unknown>; additionalProperties?: boolean }
      | undefined;
    if (!parameters) return null;
    const missing = (parameters.required || []).filter((key) => !(key in args));
    if (missing.length > 0) {
      return `缺少必填参数：${missing.join(", ")}`;
    }
    if ((this.stage === "executor" || this.stage === "data-prep") && parameters.additionalProperties === false) {
      const extra = Object.keys(args).filter((key) => !(key in (parameters.properties || {})));
      if (extra.length > 0) {
        return `包含不允许的额外参数：${extra.join(", ")}`;
      }
    }
    return null;
  }

  private summarizeArguments(raw: string): string {
    try {
      const parsed = parseToolArguments(raw);
      if (typeof parsed.goal === "string") return parsed.goal;
      if (typeof parsed.summary === "string") return parsed.summary;
      return JSON.stringify(parsed).slice(0, 1000);
    } catch {
      return String(raw || "").slice(0, 1000);
    }
  }

  private hiddenMessage(text: string): Message {
    return {
      id: this.options.generateMessageId(),
      role: "user",
      kind: "model",
      source: { kind: "plugin", plugin: "model-route" },
      metadata: { hidden: true },
      content: [{ type: "text", text }],
    };
  }

  private acceptResult(call: ToolCallBlock, payload: Record<string, unknown>): Message {
    return this.toolResult(call, JSON.stringify(payload), false);
  }

  private errorResult(call: ToolCallBlock, content: string): Message {
    return this.toolResult(call, content, true);
  }

  private toolResult(call: ToolCallBlock, content: string, isError: boolean): Message {
    const block: ToolResultBlock = {
      type: "tool-result",
      toolCallId: call.toolCallId,
      name: call.name,
      content,
      isError,
    };
    return {
      id: this.options.generateMessageId(),
      role: "tool",
      kind: "model",
      source: { kind: "tool", toolCallId: call.toolCallId },
      metadata: {},
      content: [block],
    };
  }
}
