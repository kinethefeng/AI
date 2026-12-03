// Copyright (c) 2026 Building Blocks (kinethefeng). All rights reserved.
import * as crypto from "crypto";
import type { StepRouteDebug } from "../../common/persistence/types";
import type { ToolDefinition } from "../tools/interfaces/tool-provider.interface";
import type { DataPrepRouteSummary, ExecutionPlan, ExecutionResult } from "./model-route.types";

const MAX_DEBUG_CHARS = 64 * 1024;
const MAX_PROMPT_CHARS = 24 * 1024;
const MAX_TOOL_DESCRIPTION_CHARS = 2 * 1024;
const MAX_TOOL_SCHEMA_CHARS = 8 * 1024;

function hash(value: unknown): string | undefined {
  if (value === undefined || value === null) return undefined;
  return crypto
    .createHash("sha256")
    .update(typeof value === "string" ? value : JSON.stringify(value))
    .digest("hex");
}

function clip(value: string, max: number): string {
  if (value.length <= max) return value;
  return `${value.slice(0, max)}\n[truncated]`;
}

function compactTools(tools: ToolDefinition[] | undefined) {
  return tools?.slice(0, 32).map((tool) => {
    const serialized = JSON.stringify(tool.parameters ?? {});
    return {
      name: tool.name,
      description: clip(tool.description, MAX_TOOL_DESCRIPTION_CHARS),
      parameters: serialized.length > MAX_TOOL_SCHEMA_CHARS
        ? { truncated: true, preview: serialized.slice(0, MAX_TOOL_SCHEMA_CHARS) }
        : ((tool.parameters ?? { type: "object", properties: {} }) as Record<string, unknown>),
    };
  });
}

export function buildRouteDebugSnapshot(input: {
  modelRevision?: string;
  systemPrompt?: string;
  tools?: ToolDefinition[];
  plan?: ExecutionPlan;
  result?: ExecutionResult;
  dataPrep?: DataPrepRouteSummary;
  toolCount?: number;
}): StepRouteDebug {
  const debug: StepRouteDebug = {
    schemaVersion: 1,
    ...(input.modelRevision ? { modelRevision: input.modelRevision } : {}),
    ...(input.systemPrompt
      ? { systemPrompt: clip(input.systemPrompt, MAX_PROMPT_CHARS) }
      : {}),
    ...(input.tools?.length ? { tools: compactTools(input.tools) } : {}),
    ...(input.plan ? { plan: input.plan as unknown as Record<string, unknown> } : {}),
    ...(input.result ? { result: input.result as unknown as Record<string, unknown> } : {}),
    ...(input.dataPrep
      ? {
          dataPrep: {
            status: input.dataPrep.status,
            ...(input.dataPrep.artifacts ? { artifacts: input.dataPrep.artifacts } : {}),
            ...(input.dataPrep.cloudShare ? { cloudShare: input.dataPrep.cloudShare } : {}),
            ...(input.dataPrep.reason ? { reason: input.dataPrep.reason } : {}),
          },
        }
      : {}),
    ...(typeof input.toolCount === "number" && Number.isFinite(input.toolCount)
      ? { toolCount: Math.max(0, Math.trunc(input.toolCount)) }
      : {}),
    hashes: {
      ...(hash(input.systemPrompt) ? { prompt: hash(input.systemPrompt) } : {}),
      ...(hash(input.tools) ? { tools: hash(input.tools) } : {}),
      ...(hash(input.plan) ? { plan: hash(input.plan) } : {}),
      ...(hash(input.result) ? { result: hash(input.result) } : {}),
    },
  };
  if (JSON.stringify(debug).length > MAX_DEBUG_CHARS) {
    const { systemPrompt: _systemPrompt, tools: _tools, ...compact } = debug;
    return { ...compact, truncated: true };
  }
  return debug;
}
