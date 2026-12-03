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

export function parseExecutionPlan(raw: unknown) {
  return executionPlanSchema.parse(parseToolArguments(raw));
}

export function parseExecutionResult(raw: unknown) {
  return executionResultSchema.parse(parseToolArguments(raw));
}

export function isRouteControlTool(name: string): boolean {
  return name === SUBMIT_EXECUTION_PLAN_TOOL || name === FINISH_EXECUTION_TOOL;
}
