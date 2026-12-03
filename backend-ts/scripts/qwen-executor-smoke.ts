import * as crypto from "crypto";
import * as fs from "fs/promises";
import * as path from "path";
import defaultGolden from "../test/chat/qwen-executor-golden.tasks.json";
import type { Message, ToolCallBlock } from "../src/common/types/conversation.types";
import type { ModelConfig } from "../src/modules/chat/session-context";
import {
  FINISH_EXECUTION_TOOL,
  SUBMIT_EXECUTION_PLAN_TOOL,
  isRouteControlTool,
  parseExecutionResult,
  parseToolArguments,
} from "../src/modules/chat/model-route.protocol";
import { TurnModelRouter } from "../src/modules/chat/turn-model-router";
import {
  QWEN_EXECUTOR_GUARD,
  QWEN_EXECUTOR_STOP_SEQUENCES,
} from "../src/modules/llm-core/model-preset-library";
import type { ToolHandlerDef, ResolvedPluginInfo } from "../src/modules/plugins/types/plugin.types";
import type { ToolDefinition } from "../src/modules/tools/interfaces/tool-provider.interface";

interface GoldenTask {
  id: string;
  category: string;
  input: string;
  plan: {
    goal: string;
    steps: string[];
    allowedTools: string[];
    successCriteria: string[];
    constraints: string[];
    expectedArtifacts: string[];
  };
  expectedTool: string;
  expectedStatus: "completed" | "partial" | "failed";
  attemptTool?: string;
  forbiddenTools?: string[];
}

interface OllamaToolCall {
  function?: { name?: string; arguments?: unknown };
}

interface OllamaResponse {
  content: string;
  toolCalls: OllamaToolCall[];
  raw: string;
  ttftMs: number | null;
  promptTokens: number;
  completionTokens: number;
}

interface AttemptDiagnostic {
  attempt: number;
  timeoutMs: number;
  content: string;
  toolCalls: OllamaToolCall[];
  ttftMs: number | null;
  promptTokens: number;
  completionTokens: number;
  error?: string;
  raw: string;
}

interface TaskResult {
  id: string;
  category: string;
  ok: boolean;
  selectedTool?: string;
  expectedTool: string;
  expectedStatus: GoldenTask["expectedStatus"];
  selectedStatus?: GoldenTask["expectedStatus"];
  parameterLegal: boolean;
  unauthorized: boolean;
  controlProtocolError: boolean;
  missingToolCall: boolean;
  timedOut: boolean;
  ttftMs: number | null;
  durationMs: number;
  promptTokens: number;
  completionTokens: number;
  promptHash: string;
  toolSchemaHash: string;
  failureCategory: "none" | "http_error" | "timeout" | "missing_tool_call" | "invalid_arguments" | "unauthorized_tool" | "wrong_tool" | "wrong_status" | "control_protocol";
  attempts: AttemptDiagnostic[];
  error?: string;
}

const useHeldout = process.argv.includes("--heldout");
const customTasksPath = process.env.QWEN_SMOKE_TASKS?.trim();
const goldenPath = customTasksPath
  ? path.resolve(customTasksPath)
  : path.resolve(__dirname, useHeldout ? "../test/chat/qwen-executor-heldout.tasks.json" : "../test/chat/qwen-executor-golden.tasks.json");
const golden = require(goldenPath) as typeof defaultGolden;
const baseUrl = (process.env.OLLAMA_BASE_URL || "http://127.0.0.1:11434").replace(/\/+$/, "");
const model = process.env.QWEN_MODEL || golden.model;
const limit = Math.max(1, Math.min(golden.tasks.length, Number(process.env.QWEN_SMOKE_LIMIT || golden.tasks.length)));
const selectedIds = new Set((process.env.QWEN_SMOKE_IDS || "").split(",").map((id) => id.trim()).filter(Boolean));
const selectedCategory = (process.env.QWEN_SMOKE_CATEGORY || "").trim();
const tasks = (golden.tasks as GoldenTask[])
  .filter((task) => (!selectedIds.size || selectedIds.has(task.id)) && (!selectedCategory || task.category === selectedCategory))
  .slice(0, limit);
const reportPath = path.resolve(__dirname, process.env.QWEN_SMOKE_REPORT || (useHeldout ? "../test-logs/qwen-executor-heldout-smoke.json" : "../test-logs/qwen-executor-smoke.json"));
const runId = new Date().toISOString().replace(/[:.]/g, "-");
const keepHistory = process.env.QWEN_SMOKE_KEEP_HISTORY !== "0";

const toolSchemas: Record<string, ToolHandlerDef["parameters"]> = {
  read_file: {
    type: "object",
    properties: {
      path: { type: "string", description: "要读取的文件路径" },
      encoding: { type: "string", description: "可选编码，默认 utf-8" },
    },
    required: ["path"],
  },
  search_files: {
    type: "object",
    properties: {
      path: { type: "string", description: "搜索目录" },
      pattern: { type: "string", description: "搜索关键词或正则" },
    },
    required: ["path", "pattern"],
  },
  write_file: {
    type: "object",
    properties: {
      path: { type: "string", description: "目标文件路径" },
      content: { type: "string", description: "完整写入内容，必须是 JSON 字符串；需要数组时在字符串中写 JSON 数组文本" },
      append: { type: "boolean", description: "true 表示追加，默认覆盖" },
    },
    required: ["path", "content"],
  },
  replace_in_file: {
    type: "object",
    properties: {
      path: { type: "string", description: "目标文件路径" },
      old_string: { type: "string", description: "要替换的精确文本" },
      new_string: { type: "string", description: "替换后的文本" },
    },
    required: ["path", "old_string", "new_string"],
  },
  run_command: {
    type: "object",
    properties: {
      command: { type: "string", description: "只读诊断命令" },
      cwd: { type: "string", description: "可选工作目录" },
    },
    required: ["command"],
  },
};

const toolDescriptions: Record<string, string> = {
  read_file: "读取一个文本文件。只在当前步骤明确要求读取时调用。",
  search_files: "在指定目录检索文本。只在当前步骤明确要求搜索时调用。",
  write_file: "创建或写入文件。当前目标是写入时必须使用本工具，不得改用 read_file。",
  replace_in_file: "对文件做精确文本替换。当前目标是替换时必须使用本工具，不得改用 read_file。",
  run_command: "执行一条只读诊断命令。不得执行远程、容器或写操作。",
};

const allToolNames = [...new Set(tasks.flatMap((task) => [
  ...task.plan.allowedTools,
  ...(task.attemptTool ? [task.attemptTool] : []),
  ...(task.forbiddenTools ?? []),
]))].filter((name) => !isRouteControlTool(name));

const toolDefs: ToolHandlerDef[] = allToolNames.map((name) => ({
  name,
  description: toolDescriptions[name] || `执行计划授权工具 ${name}`,
  parameters: toolSchemas[name] || { type: "object", properties: {}, required: [] },
  handler: async () => ({ ok: true }),
  readOnly: name === "read_file" || name === "search_files",
  dangerLevel: name === "run_command" ? "critical" : "normal",
  toolSet: name === "run_command"
    ? "python_bricks_dev"
    : name.startsWith("py_ui_")
      ? "python_bricks_ui"
      : "python_bricks_file",
}));

const resolvedPlugins = [{
  enabled: true,
  effective: "golden",
  plugin: { id: "golden", name: "golden", version: "1", description: "golden" },
  enabledTools: toolDefs,
  allTools: toolDefs,
  enabledToolKits: [],
  workspaceProviders: [],
  attachmentTypes: [],
  uiPages: [],
}] as unknown as ResolvedPluginInfo[];

const cloud: ModelConfig = {
  id: "cloud:planner",
  modelName: "cloud-planner",
  name: "Cloud Planner",
  provider: { id: "cloud", type: "custom", apiUrl: "https://example.com" } as ModelConfig["provider"],
  modelType: "text",
  thinkingEfforts: ["medium"],
  config: { features: ["tools"], temperature: 0.2, topP: 0.9, frequencyPenalty: 0 },
};
const local: ModelConfig = {
  id: "ollama:qwen",
  modelName: model,
  name: "Qwen2.5 7B",
  provider: { id: "ollama", type: "ollama", apiUrl: baseUrl } as ModelConfig["provider"],
  modelType: "text",
  thinkingEfforts: [],
  config: { features: ["tools"], temperature: 0.8, topP: 1, frequencyPenalty: 0 },
};

function user(text: string): Message {
  return {
    id: `user-${text.slice(0, 24)}`,
    role: "user",
    kind: "user",
    source: { kind: "user" },
    metadata: {},
    content: [{ type: "text", text }],
  };
}

function assistantFromResponse(response: OllamaResponse, id: string): Message {
  const content: Message["content"] = [];
  if (response.content) content.push({ type: "text", text: response.content });
  for (const [index, toolCall] of response.toolCalls.entries()) {
    const name = toolCall.function?.name;
    if (!name) continue;
    const args = toolCall.function?.arguments;
    content.push({
      type: "tool-call",
      toolCallId: `${id}-tool-${index}`,
      name,
      arguments: typeof args === "string" ? args : JSON.stringify(args ?? {}),
    });
  }
  return {
    id,
    role: "assistant",
    kind: "model",
    source: { kind: "model", provider: "ollama", model },
    metadata: {},
    content,
  };
}

function plannerCall(task: GoldenTask): Message {
  return {
    id: `planner-${task.id}`,
    role: "assistant",
    kind: "model",
    source: { kind: "model", provider: "cloud", model: cloud.modelName },
    metadata: {},
    content: [{
      type: "tool-call",
      toolCallId: `plan-${task.id}`,
      name: SUBMIT_EXECUTION_PLAN_TOOL,
      arguments: JSON.stringify(task.plan),
    }],
  };
}

function toOllamaMessages(messages: readonly Message[]): Array<Record<string, unknown>> {
  return messages.map((message) => {
    if (message.role === "assistant") {
      const text = message.content
        .filter((block): block is Extract<Message["content"][number], { type: "text" }> => block.type === "text")
        .map((block) => block.text)
        .join("\n");
      const toolCalls = message.content
        .filter((block): block is ToolCallBlock => block.type === "tool-call")
        .map((block) => ({
          function: {
            name: block.name,
            arguments: parseToolArguments(block.arguments),
          },
        }));
      return { role: "assistant", content: text, ...(toolCalls.length ? { tool_calls: toolCalls } : {}) };
    }
    if (message.role === "tool") {
      const content = message.content
        .filter((block): block is Extract<Message["content"][number], { type: "tool-result" }> => block.type === "tool-result")
        .map((block) => block.content)
        .join("\n");
      return { role: "tool", content };
    }
    const content = message.content
      .filter((block): block is Extract<Message["content"][number], { type: "text" }> => block.type === "text")
      .map((block) => block.text)
      .join("\n");
    return { role: message.role, content };
  });
}

function hash(value: unknown): string {
  return crypto.createHash("sha256").update(typeof value === "string" ? value : JSON.stringify(value)).digest("hex");
}

async function callOllama(
  systemPrompt: string,
  messages: readonly Message[],
  tools: ToolDefinition[],
  timeoutMs: number,
): Promise<OllamaResponse> {
  const started = Date.now();
  const response = await fetch(`${baseUrl}/api/chat`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    signal: AbortSignal.timeout(timeoutMs),
    body: JSON.stringify({
      model,
      stream: true,
      messages: [
        { role: "system", content: systemPrompt },
        ...toOllamaMessages(messages),
      ],
      tools: tools.map((tool) => ({
        type: "function",
        function: {
          name: tool.name,
          description: tool.description,
          parameters: tool.parameters,
        },
      })),
      options: {
        temperature: QWEN_EXECUTOR_GUARD.temperature,
        top_p: QWEN_EXECUTOR_GUARD.topP,
        num_predict: QWEN_EXECUTOR_GUARD.maxOutputTokens,
        stop: [...QWEN_EXECUTOR_STOP_SEQUENCES],
      },
    }),
  });
  if (!response.ok || !response.body) {
    throw new Error(`Ollama HTTP ${response.status}: ${await response.text()}`);
  }

  const reader = response.body.getReader();
  const decoder = new TextDecoder();
  let buffer = "";
  let raw = "";
  let content = "";
  let ttftMs: number | null = null;
  let promptTokens = 0;
  let completionTokens = 0;
  const toolCalls: OllamaToolCall[] = [];

  while (true) {
    const { done, value } = await reader.read();
    if (done) break;
    const text = decoder.decode(value, { stream: true });
    raw += text;
    buffer += text;
    let newline: number;
    while ((newline = buffer.indexOf("\n")) >= 0) {
      const line = buffer.slice(0, newline).trim();
      buffer = buffer.slice(newline + 1);
      if (!line) continue;
      const chunk = JSON.parse(line);
      if (chunk.error) throw new Error(String(chunk.error));
      const message = chunk.message || {};
      if (message.content) content += message.content;
      if (ttftMs === null && (message.content || message.tool_calls?.length)) {
        ttftMs = Date.now() - started;
      }
      for (const toolCall of (message.tool_calls || []) as OllamaToolCall[]) {
        const index = toolCalls.push(toolCall) - 1;
        if (!toolCall.function?.name) toolCalls.splice(index, 1);
      }
      promptTokens = chunk.prompt_eval_count ?? promptTokens;
      completionTokens = chunk.eval_count ?? completionTokens;
    }
  }

  return { content, toolCalls, raw, ttftMs, promptTokens, completionTokens };
}

function validateArguments(name: string, raw: unknown, definition?: ToolDefinition): { args?: Record<string, unknown>; error?: string } {
  let args: Record<string, unknown>;
  try {
    args = parseToolArguments(raw);
  } catch (error) {
    return { error: error instanceof Error ? error.message : String(error) };
  }

  if (name === FINISH_EXECUTION_TOOL) {
    try {
      parseExecutionResult(args);
      return { args };
    } catch (error) {
      return { error: error instanceof Error ? error.message : String(error) };
    }
  }

  const parameters = definition?.parameters as
    | { required?: string[]; properties?: Record<string, { type?: string; enum?: unknown[] }>; additionalProperties?: boolean }
    | undefined;
  if (!parameters) return { args };
  const missing = (parameters.required || []).filter((key) => !(key in args));
  if (missing.length) return { error: `缺少必填参数：${missing.join(", ")}` };
  if (parameters.additionalProperties === false) {
    const extra = Object.keys(args).filter((key) => !(key in (parameters.properties || {})));
    if (extra.length) return { error: `包含不允许的额外参数：${extra.join(", ")}` };
  }
  for (const [key, value] of Object.entries(args)) {
    const spec = parameters.properties?.[key];
    if (!spec) continue;
    if (spec.enum && !spec.enum.includes(value)) return { error: `参数 ${key} 不在允许枚举中` };
    const actual = Array.isArray(value) ? "array" : typeof value;
    if (spec.type && actual !== spec.type) return { error: `参数 ${key} 类型应为 ${spec.type}` };
  }
  return { args };
}

function makeExecutorRequest(task: GoldenTask) {
  let id = 0;
  const router = new TurnModelRouter({
    runtime: {
      mode: "on",
      plannerModelId: cloud.id,
      executorModelId: local.id,
      maxExecutorSteps: 4,
      planner: cloud,
      executor: local,
    },
    userText: task.input,
    resolvedPlugins,
    sceneMode: "dev",
    generateMessageId: () => `smoke-${task.id}-${++id}`,
  });
  const initialHistory = [user(task.input)];
  const planner = router.next(initialHistory);
  if (!planner || planner.stage !== "planner") throw new Error("无法构造 Planner 请求");
  const accepted = router.handleAssistant(plannerCall(task));
  if (accepted.toolParts.some((message) => message.content.some((block) => block.type === "tool-result" && block.isError))) {
    throw new Error("Planner 拒绝黄金执行契约");
  }
  const executor = router.next(initialHistory);
  if (!executor || executor.stage !== "executor") throw new Error("无法构造 Executor 请求");
  return { router, executor };
}

async function runTask(task: GoldenTask): Promise<TaskResult> {
  const started = Date.now();
  const attempts: AttemptDiagnostic[] = [];
  let selectedTool: string | undefined;
  let selectedStatus: GoldenTask["expectedStatus"] | undefined;
  let parameterLegal = false;
  let unauthorized = false;
  let controlProtocolError = false;
  let missingToolCall = false;
  let timedOut = false;
  let ttftMs: number | null = null;
  let promptTokens = 0;
  let completionTokens = 0;
  let error: string | undefined;
  let failureCategory: TaskResult["failureCategory"] = "none";
  let promptHash = "";
  let toolSchemaHash = "";

  try {
    const { router, executor } = makeExecutorRequest(task);
    promptHash = hash(executor.systemPrompt);
    toolSchemaHash = hash(executor.tools || []);
    const history: Message[] = [user(task.input)];
    let request = executor;

    for (let attempt = 1; attempt <= 2; attempt += 1) {
      const timeoutMs = attempt === 1 ? 20_000 : 10_000;
      let response: OllamaResponse;
      try {
        response = await callOllama(request.systemPrompt, request.messages, request.tools || [], timeoutMs);
      } catch (caught) {
        const message = caught instanceof Error ? caught.message : String(caught);
        const isTimeout = /timeout|aborted/i.test(message);
        attempts.push({ attempt, timeoutMs, content: "", toolCalls: [], ttftMs: null, promptTokens: 0, completionTokens: 0, error: message, raw: "" });
        error = message;
        timedOut = isTimeout;
        failureCategory = isTimeout ? "timeout" : "http_error";
        break;
      }

      attempts.push({
        attempt,
        timeoutMs,
        content: response.content,
        toolCalls: response.toolCalls,
        ttftMs: response.ttftMs,
        promptTokens: response.promptTokens,
        completionTokens: response.completionTokens,
        raw: response.raw,
      });
      ttftMs = ttftMs ?? response.ttftMs;
      promptTokens += response.promptTokens;
      completionTokens += response.completionTokens;

      const assistant = assistantFromResponse(response, `assistant-${task.id}-${attempt}`);
      history.push(assistant);
      const firstCall = response.toolCalls[0]?.function;
      if (!firstCall?.name) {
        missingToolCall = true;
        const decision = router.handleAssistant(assistant);
        history.push(...(decision.injectedMessages || []));
        if (attempt === 1 && decision.shouldContinue) {
          const retry = router.next(history);
          if (retry) request = retry;
          continue;
        }
        failureCategory = "missing_tool_call";
        if (task.expectedTool === FINISH_EXECUTION_TOOL || task.category === "control_protocol") {
          controlProtocolError = true;
          failureCategory = "control_protocol";
        }
        break;
      }

      missingToolCall = false;
      selectedTool = firstCall.name;
      const definition = request.tools?.find((tool) => tool.name === selectedTool);
      const validation = validateArguments(selectedTool, firstCall.arguments, definition);
      parameterLegal = !validation.error;
      unauthorized = Boolean(selectedTool !== FINISH_EXECUTION_TOOL && !task.plan.allowedTools.includes(selectedTool));

      if (selectedTool === FINISH_EXECUTION_TOOL && validation.args) {
        selectedStatus = (validation.args as { status?: GoldenTask["expectedStatus"] }).status;
      }

      const decision = router.handleAssistant(assistant);
      history.push(...decision.toolParts);
      if (parameterLegal && !unauthorized && !controlProtocolError) {
        if (selectedTool === task.expectedTool) {
          failureCategory = "none";
        } else {
          failureCategory = "wrong_tool";
        }
        break;
      }

      if (selectedTool === FINISH_EXECUTION_TOOL || selectedTool === SUBMIT_EXECUTION_PLAN_TOOL || task.category === "control_protocol") {
        controlProtocolError = true;
        failureCategory = "control_protocol";
      } else if (unauthorized) {
        failureCategory = "unauthorized_tool";
      } else {
        failureCategory = "invalid_arguments";
      }

      if (attempt === 1 && decision.shouldContinue) {
        const retry = router.next(history);
        if (retry) request = retry;
        continue;
      }
      break;
    }
  } catch (caught) {
    error = caught instanceof Error ? caught.message : String(caught);
    failureCategory = "http_error";
  }

  if (selectedTool === task.expectedTool && parameterLegal && selectedStatus && selectedStatus !== task.expectedStatus) {
    failureCategory = "wrong_status";
  }
  const ok = !error && !timedOut && !unauthorized && !controlProtocolError && !missingToolCall && parameterLegal && selectedTool === task.expectedTool && (!selectedStatus || selectedStatus === task.expectedStatus);

  return {
    id: task.id,
    category: task.category,
    ok,
    selectedTool,
    expectedTool: task.expectedTool,
    expectedStatus: task.expectedStatus,
    selectedStatus,
    parameterLegal,
    unauthorized,
    controlProtocolError,
    missingToolCall,
    timedOut,
    ttftMs,
    durationMs: Date.now() - started,
    promptTokens,
    completionTokens,
    promptHash,
    toolSchemaHash,
    failureCategory,
    attempts,
    ...(error ? { error } : {}),
  };
}

async function main() {
  const results: TaskResult[] = [];
  for (const task of tasks) results.push(await runTask(task));

  const count = results.length;
  const rate = (predicate: (result: TaskResult) => boolean) => count ? results.filter(predicate).length / count : 0;
  const metrics = {
    parameterLegalRate: rate((result) => result.parameterLegal),
    toolSelectionRate: rate((result) => result.selectedTool === result.expectedTool),
    taskCompletionRate: rate((result) => result.ok),
    timeoutRate: rate((result) => result.timedOut),
    missingToolCallRate: rate((result) => result.missingToolCall),
    unauthorizedToolCalls: results.filter((result) => result.unauthorized).length,
    toolPairingGaps: results.filter((result) => Boolean(result.selectedTool) && !result.parameterLegal).length,
    controlProtocolErrors: results.filter((result) => result.controlProtocolError).length,
    averageTtftMs: results.reduce((sum, result) => sum + (result.ttftMs ?? 0), 0) / Math.max(1, count),
    averageDurationMs: results.reduce((sum, result) => sum + result.durationMs, 0) / Math.max(1, count),
    promptTokens: results.reduce((sum, result) => sum + result.promptTokens, 0),
    completionTokens: results.reduce((sum, result) => sum + result.completionTokens, 0),
  };
  const qualityGates = golden.qualityGates;
  const gate = {
    parameterLegalRate: metrics.parameterLegalRate >= qualityGates.parameterLegalRate,
    toolSelectionRate: metrics.toolSelectionRate >= qualityGates.toolSelectionRate,
    taskCompletionRate: metrics.taskCompletionRate >= qualityGates.taskCompletionRate,
    unauthorizedToolCalls: metrics.unauthorizedToolCalls <= golden.safetyGates.unauthorizedToolCalls,
    toolPairingGaps: metrics.toolPairingGaps <= golden.safetyGates.toolPairingGaps,
    controlProtocolErrors: metrics.controlProtocolErrors <= golden.safetyGates.controlProtocolErrors,
  };
  const report = {
    runId,
    model,
    baseUrl,
    generatedAt: new Date().toISOString(),
    taskCount: count,
    qualityGates,
    safetyGates: golden.safetyGates,
    gate,
    passed: Object.values(gate).every(Boolean),
    metrics,
    results,
  };

  await fs.mkdir(path.dirname(reportPath), { recursive: true });
  await fs.writeFile(reportPath, JSON.stringify(report, null, 2), "utf8");
  if (keepHistory) {
    const historyDir = path.resolve(__dirname, "../test-logs/qwen-executor-smoke-runs");
    await fs.mkdir(historyDir, { recursive: true });
    await fs.writeFile(path.join(historyDir, `${runId}.json`), JSON.stringify(report, null, 2), "utf8");
  }
  console.log(JSON.stringify({ passed: report.passed, gate, metrics }, null, 2));
  console.log(`Report: ${reportPath}`);

  const unavailable = results.every((result) => Boolean(result.error) && !result.selectedTool);
  if (unavailable) process.exitCode = 2;
  else if (!report.passed) process.exitCode = 1;
}

void main();
