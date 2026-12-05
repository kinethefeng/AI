// Copyright (c) 2026 Building Blocks (kinethefeng). All rights reserved.
import { z } from "zod";
import type { ToolDefinition } from "../tools/interfaces/tool-provider.interface";

export const SUBMIT_EXECUTION_PLAN_TOOL = "submit_execution_plan";
export const FINISH_EXECUTION_TOOL = "finish_execution";

const executionPlanSchema = z.object({
  goal: z.string().min(1).max(4000),
  steps: z.array(z.string().min(1).max(1000)).min(1).max(12),
  allowedTools: z.array(z.string().min(1).max(200)).max(32),
  successCriteria: z.array(z.string().min(1).max(1000)).max(12),
  constraints: z.array(z.string().min(1).max(1000)).max(12),
  expectedArtifacts: z.array(z.string().min(1).max(1000)).max(12),
});

const executionResultSchema = z.object({
  status: z.enum(["completed", "partial", "failed"]),
  summary: z.string().min(1).max(4000),
  evidence: z.array(z.string().min(1).max(2000)).max(32),
  unfinished: z.array(z.string().min(1).max(1000)).max(16),
});

export type ParsedExecutionPlan = z.infer<typeof executionPlanSchema>;
export type ParsedExecutionResult = z.infer<typeof executionResultSchema>;

function strictParameters(
  properties: Record<string, unknown>,
  required: string[],
): ToolDefinition["parameters"] {
  return {
    type: "object",
    properties,
    required,
    additionalProperties: false,
  } as ToolDefinition["parameters"];
}

export const SUBMIT_EXECUTION_PLAN_DEFINITION: ToolDefinition = {
  name: SUBMIT_EXECUTION_PLAN_TOOL,
  description:
    "提交已验证的执行契约。只有在只读调研完成、步骤和工具边界明确后调用。",
  parameters: strictParameters(
    {
      goal: { type: "string", description: "本轮要完成的目标" },
      steps: {
        type: "array",
        items: { type: "string" },
        description: "按顺序执行的具体步骤",
      },
      allowedTools: {
        type: "array",
        items: { type: "string" },
        description: "允许执行模型调用的真实工具名；不得包含控制工具",
      },
      successCriteria: {
        type: "array",
        items: { type: "string" },
        description: "可验证的完成标准",
      },
      constraints: {
        type: "array",
        items: { type: "string" },
        description: "安全、路径、依赖和禁止事项",
      },
      expectedArtifacts: {
        type: "array",
        items: { type: "string" },
        description: "预期产生的文件、结果或证据",
      },
    },
    [
      "goal",
      "steps",
      "allowedTools",
      "successCriteria",
      "constraints",
      "expectedArtifacts",
    ],
  ),
};

export const FINISH_EXECUTION_DEFINITION: ToolDefinition = {
  name: FINISH_EXECUTION_TOOL,
  description:
    "结束本地执行并提交结果。完成、部分完成或无法继续时都必须调用；四个字段缺一不可。没有证据时 evidence 传 []，没有未完成项时 unfinished 传 []。",
  parameters: strictParameters(
    {
      status: {
        type: "string",
        enum: ["completed", "partial", "failed"],
        description: "执行结果状态",
      },
      summary: { type: "string", description: "实际执行结果摘要" },
      evidence: {
        type: "array",
        items: { type: "string" },
        description: "文件、工具输出或其他可验证证据",
      },
      unfinished: {
        type: "array",
        items: { type: "string" },
        description: "未完成项及原因",
      },
    },
    ["status", "summary", "evidence", "unfinished"],
  ),
};

export function parseToolArguments(raw: unknown): Record<string, unknown> {
  let value = raw;
  if (typeof value === "string") {
    try {
      value = JSON.parse(value);
    } catch {
      throw new Error("工具参数不是合法 JSON");
    }
  }
  if (!value || typeof value !== "object" || Array.isArray(value)) {
    throw new Error("工具参数必须是对象");
  }
  return value as Record<string, unknown>;
}

/** status 别名：模型常输出中文或大小写变体，统一映射到契约枚举。 */
function normalizeStatus(value: unknown): "completed" | "partial" | "failed" {
  const raw = String(value ?? "").trim().toLowerCase();
  if (/^(completed|complete|success|succeeded|ok|done|成功|完成|已完成)$/.test(raw)) return "completed";
  if (/^(partial|partially|部分|部分完成|部分成功)$/.test(raw)) return "partial";
  if (/^(failed|failure|error|失败|无法继续|未完成)$/.test(raw)) return "failed";
  return "completed"; // 未知状态按完成处理，避免整条链路因一个枚举字眼中断
}

/** 归一化 finish_execution 参数：补默认值、映射别名、去多余字段。 */
function normalizeExecutionResult(raw: Record<string, unknown>): Record<string, unknown> {
  const evidence = Array.isArray(raw.evidence) ? raw.evidence : [];
  const unfinished = Array.isArray(raw.unfinished) ? raw.unfinished : [];
  const summary = typeof raw.summary === "string" && raw.summary.trim()
    ? raw.summary
    : String(raw.result ?? raw.message ?? raw.status ?? "执行结束");
  return {
    status: normalizeStatus(raw.status),
    summary: summary.slice(0, 4000),
    evidence: evidence.slice(0, 32).map((item) => String(item).slice(0, 2000)),
    unfinished: unfinished.slice(0, 16).map((item) => String(item).slice(0, 1000)),
  };
}

/** 归一化 submit_execution_plan 参数：数组字段补默认值。 */
function normalizeExecutionPlan(raw: Record<string, unknown>): Record<string, unknown> {
  const list = (value: unknown) =>
    Array.isArray(value) ? value.slice(0, 12).map((item) => String(item).slice(0, 1000)) : [];
  return {
    goal: typeof raw.goal === "string" && raw.goal.trim() ? raw.goal : "完成用户任务",
    steps: list(raw.steps),
    allowedTools: Array.isArray(raw.allowedTools)
      ? raw.allowedTools.slice(0, 32).map((item) => String(item).slice(0, 200))
      : [],
    successCriteria: list(raw.successCriteria),
    constraints: list(raw.constraints),
    expectedArtifacts: list(raw.expectedArtifacts),
  };
}

export function parseExecutionPlan(raw: unknown) {
  return executionPlanSchema.parse(normalizeExecutionPlan(parseToolArguments(raw)));
}

export function parseExecutionResult(raw: unknown) {
  return executionResultSchema.parse(normalizeExecutionResult(parseToolArguments(raw)));
}

export function isRouteControlTool(name: string): boolean {
  return name === SUBMIT_EXECUTION_PLAN_TOOL || name === FINISH_EXECUTION_TOOL;
}
