import { createHash, randomUUID } from "crypto";
import * as fs from "fs/promises";
import * as http from "http";
import * as path from "path";
import type { AddressInfo } from "net";
import type { Message, ToolCallBlock, ToolResultBlock } from "../src/common/types/conversation.types";
import type { ModelConfig } from "../src/modules/chat/session-context";
import {
  FINISH_EXECUTION_TOOL,
  SUBMIT_EXECUTION_PLAN_TOOL,
  parseToolArguments,
} from "../src/modules/chat/model-route.protocol";
import { recoverFakeToolCallJson } from "../src/modules/chat/launch-intent.util";
import { TurnModelRouter } from "../src/modules/chat/turn-model-router";
import type { ModelRouteRequestOptions, ModelRouteStage } from "../src/modules/chat/model-route.types";
import type { ResolvedPluginInfo, ToolHandlerDef } from "../src/modules/plugins/types/plugin.types";
import { QWEN_EXECUTOR_GUARD, QWEN_EXECUTOR_STOP_SEQUENCES } from "../src/modules/llm-core/model-preset-library";
import { CLOUD_VERIFIER_PROMPT } from "../src/modules/plugins/prompt-assembler.service";

type Json = Record<string, any>;
type ScenarioId = "summary-default" | "full-refused" | "full-authorized";

interface SmokeTool {
  name: string;
  description: string;
  parameters: Record<string, unknown>;
  readOnly: boolean;
  dangerLevel: "safe" | "normal" | "high" | "critical";
  toolSet: string;
  handler: (args: Record<string, unknown>, ctx: any, signal?: AbortSignal) => Promise<any>;
}

interface OllamaToolCall {
  function?: { name?: string; arguments?: unknown };
}

interface OllamaResult {
  message: Json;
  promptTokens: number;
  completionTokens: number;
  durationMs: number;
}

interface CloudRecording {
  stage: "planner" | "verifier";
  wire: string;
  chars: number;
  sha256: string;
  promptHash: string;
  toolSchemaHash: string;
  toolCount: number;
  containsSample: boolean;
  containsFullNeedle: boolean;
  containsArtifactPath: boolean;
  containsSourcePath: boolean;
}

interface LocalRecording {
  stage: ModelRouteStage;
  model: string;
  durationMs: number;
  promptTokens: number;
  completionTokens: number;
  promptHash: string;
  toolSchemaHash: string;
  toolCount: number;
}

interface ScenarioResult {
  id: ScenarioId;
  passed: boolean;
  stages: ModelRouteStage[];
  checks: Record<string, { passed: boolean; details?: string }>;
  routeSummary?: Json;
  artifacts?: Array<Record<string, unknown>>;
  localCalls: LocalRecording[];
  cloudCalls: Array<Omit<CloudRecording, "wire">>;
  error?: string;
}

interface SmokeReport {
  schemaVersion: 1;
  runId: string;
  startedAt: string;
  completedAt: string;
  status: "passed" | "failed" | "blocked";
  passed: boolean;
  model: string;
  ollamaBaseUrl: string;
  scenarios: ScenarioResult[];
  errors: string[];
  reportPath: string;
}

const ROOT = path.resolve(__dirname, "..");
const OLLAMA_BASE_URL = (process.env.OLLAMA_BASE_URL || "http://127.0.0.1:11434").replace(/\/+$/, "");
const MODEL = process.env.QWEN_MODEL || "qwen2.5:7b";
const LOCAL_TIMEOUT_MS = Math.max(10_000, Number(process.env.DATA_PREP_QWEN_TIMEOUT_MS || 60_000));
const REPORT_PATH = path.resolve(process.env.DATA_PREP_SMOKE_REPORT || path.join(ROOT, "test-logs", "data-prepare-smoke.json"));
const FULL_OPTION = "完整清洗文件上云";
const SUMMARY_OPTION = "仅摘要（推荐）";
const SAMPLE_MARKER = "CLOUD_SAMPLE";
const FULL_NEEDLE = "LOCAL_FULL_NEEDLE";

const localDataPrepSystem = (branch: ScenarioId, sourcePath: string) => [
  "你是本地数据准备员，只能使用 Function Calling，禁止输出 JSON 文本或任意 Python。",
  `唯一附件物理路径：${sourcePath}`,
  "每次只调用一个工具。清洗成功后必须调用 finish_execution；失败时提交 failed。",
  branch === "summary-default"
    ? "第一步必须且只能调用 py_data_prepare，参数为 path=唯一附件物理路径、share_full=false、sample_rows=5；不要调用 ask_user。"
    : branch === "full-refused"
      ? "第一步必须且只能调用 py_data_prepare，参数为 path=唯一附件物理路径、share_full=false、sample_rows=5；不要调用 ask_user。"
      : "第一步必须且只能调用 ask_user，选项必须包含“完整清洗文件上云”和“仅摘要（推荐）”；得到授权后再用 share_full=true 清洗。", 
  "工具参数必须使用真实路径，不得猜测。",
].join("\n");

const localExecutorSystem = [
  "你是本地执行员。当前计划没有额外文件工具，直接调用 finish_execution 提交 completed 结果。",
  "summary 说明已依据清洗后的 cloudContent 完成分析；evidence 只能引用清洗摘要，不得读取原始文件。",
].join("\n");

const plannerSystem = "你是云端 Planner。只使用本地清洗结果的 cloudContent，提交单步执行计划，禁止要求原始数据行。";
const verifierSystem = CLOUD_VERIFIER_PROMPT;

function hash(value: unknown): string {
  return createHash("sha256")
    .update(typeof value === "string" ? value : JSON.stringify(value))
    .digest("hex");
}

function userMessage(text: string): Message {
  return {
    id: `user-${randomUUID()}`,
    role: "user",
    kind: "user",
    source: { kind: "user" },
    metadata: {},
    content: [{ type: "text", text }],
  };
}

function hiddenMessage(text: string): Message {
  return {
    id: `hidden-${randomUUID()}`,
    role: "user",
    kind: "model",
    source: { kind: "plugin", plugin: "data-prepare-smoke" },
    metadata: { hidden: true },
    content: [{ type: "text", text }],
  };
}

function assistantMessage(id: string, content: Message["content"], provider: string, model: string): Message {
  return {
    id,
    role: "assistant",
    kind: "model",
    source: { kind: "model", provider, model },
    metadata: {},
    content,
  };
}

function toolResultMessage(block: ToolResultBlock): Message {
  return {
    id: `tool-${randomUUID()}`,
    role: "tool",
    kind: "model",
    source: { kind: "plugin", plugin: "data-prepare-smoke" },
    metadata: {},
    content: [block],
  };
}

function toOllamaMessages(messages: readonly Message[]): Json[] {
  const output: Json[] = [];
  for (const message of messages) {
    if (message.role === "assistant") {
      const text = message.content
        .filter((block): block is Extract<Message["content"][number], { type: "text" }> => block.type === "text")
        .map((block) => block.text)
        .join("\n");
      const toolCalls = message.content
        .filter((block): block is ToolCallBlock => block.type === "tool-call")
        .map((block) => ({
          function: { name: block.name, arguments: parseToolArguments(block.arguments) },
        }));
      output.push({ role: "assistant", content: text, ...(toolCalls.length ? { tool_calls: toolCalls } : {}) });
      continue;
    }
    if (message.role === "tool") {
      for (const block of message.content) {
        if (block.type !== "tool-result") continue;
        output.push({ role: "tool", content: block.content });
      }
      continue;
    }
    const text = message.content
      .filter((block): block is Extract<Message["content"][number], { type: "text" }> => block.type === "text")
      .map((block) => block.text)
      .join("\n");
    output.push({ role: message.role, content: text });
  }
  return output;
}

function toOpenAiMessages(messages: readonly Message[]): Json[] {
  const output: Json[] = [];
  for (const message of messages) {
    if (message.role === "assistant") {
      const text = message.content
        .filter((block): block is Extract<Message["content"][number], { type: "text" }> => block.type === "text")
        .map((block) => block.text)
        .join("\n");
      const toolCalls = message.content
        .filter((block): block is ToolCallBlock => block.type === "tool-call")
        .map((block) => ({
          id: block.toolCallId,
          type: "function",
          function: { name: block.name, arguments: block.arguments },
        }));
      output.push({ role: "assistant", content: text || null, ...(toolCalls.length ? { tool_calls: toolCalls } : {}) });
      continue;
    }
    if (message.role === "tool") {
      for (const block of message.content) {
        if (block.type !== "tool-result") continue;
        output.push({
          role: "tool",
          tool_call_id: block.toolCallId,
          name: block.name,
          content: block.content,
        });
      }
      continue;
    }
    const text = message.content
      .filter((block): block is Extract<Message["content"][number], { type: "text" }> => block.type === "text")
      .map((block) => block.text)
      .join("\n");
    output.push({ role: message.role, content: text });
  }
  return output;
}

async function callOllama(
  systemPrompt: string,
  messages: readonly Message[],
  tools: ModelRouteRequestOptions["tools"],
  toolChoice: ModelRouteRequestOptions["toolChoice"],
): Promise<OllamaResult> {
  const started = Date.now();
  const response = await fetch(`${OLLAMA_BASE_URL}/api/chat`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    signal: AbortSignal.timeout(LOCAL_TIMEOUT_MS),
    body: JSON.stringify({
      model: MODEL,
      stream: true,
      messages: [{ role: "system", content: systemPrompt }, ...toOllamaMessages(messages)],
      tools: (tools || []).map((tool) => ({
        type: "function",
        function: { name: tool.name, description: tool.description, parameters: tool.parameters },
      })),
      ...(toolChoice ? { tool_choice: toolChoice } : {}),
      options: {
        temperature: QWEN_EXECUTOR_GUARD.temperature,
        top_p: QWEN_EXECUTOR_GUARD.topP,
        num_predict: QWEN_EXECUTOR_GUARD.maxOutputTokens,
        stop: [...QWEN_EXECUTOR_STOP_SEQUENCES],
      },
    }),
  });
  if (!response.ok || !response.body) {
    throw new Error(`Ollama HTTP ${response.status}: ${(await response.text()).slice(0, 1000)}`);
  }

  const reader = response.body.getReader();
  const decoder = new TextDecoder();
  let buffer = "";
  let content = "";
  let promptTokens = 0;
  let completionTokens = 0;
  const toolCalls: OllamaToolCall[] = [];
  while (true) {
    const { done, value } = await reader.read();
    if (done) break;
    buffer += decoder.decode(value, { stream: true });
    let newline: number;
    while ((newline = buffer.indexOf("\n")) >= 0) {
      const line = buffer.slice(0, newline).trim();
      buffer = buffer.slice(newline + 1);
      if (!line) continue;
      const chunk = JSON.parse(line);
      if (chunk.error) throw new Error(String(chunk.error));
      const message = chunk.message || {};
      if (message.content) content += message.content;
      for (const call of (message.tool_calls || []) as OllamaToolCall[]) {
        if (call.function?.name) toolCalls.push(call);
      }
      promptTokens = chunk.prompt_eval_count ?? promptTokens;
      completionTokens = chunk.eval_count ?? completionTokens;
    }
  }
  return {
    message: { role: "assistant", content, ...(toolCalls.length ? { tool_calls: toolCalls } : {}) },
    promptTokens,
    completionTokens,
    durationMs: Date.now() - started,
  };
}

function assistantFromOllama(result: OllamaResult, id: string): Message {
  const content: Message["content"] = [];
  if (result.message.content) content.push({ type: "text", text: result.message.content });
  for (const [index, call] of ((result.message.tool_calls || []) as OllamaToolCall[]).entries()) {
    if (!call.function?.name) continue;
    content.push({
      type: "tool-call",
      toolCallId: `${id}-tool-${index}`,
      name: call.function.name,
      arguments: typeof call.function.arguments === "string"
        ? call.function.arguments
        : JSON.stringify(call.function.arguments ?? {}),
    });
  }
  return assistantMessage(id, content, "ollama", MODEL);
}

function assistantFromOpenAi(payload: Json, id: string): Message {
  const message = payload.choices?.[0]?.message || {};
  const content: Message["content"] = [];
  if (message.content) content.push({ type: "text", text: message.content });
  for (const [index, call] of (message.tool_calls || []).entries()) {
    content.push({
      type: "tool-call",
      toolCallId: call.id || `${id}-tool-${index}`,
      name: call.function?.name,
      arguments: call.function?.arguments || "{}",
    });
  }
  return assistantMessage(id, content, "cloud-stub", "data-prep-planner-stub");
}

async function preflightOllama(): Promise<void> {
  const response = await fetch(`${OLLAMA_BASE_URL}/api/tags`, { signal: AbortSignal.timeout(10_000) });
  if (!response.ok) throw new Error(`Ollama HTTP ${response.status}`);
  const payload = await response.json() as Json;
  const names = (payload.models || []).map((item: Json) => String(item.name || ""));
  if (!names.includes(MODEL)) {
    throw new Error(`Ollama 未找到模型 ${MODEL}；可用模型：${names.join(", ") || "(none)"}`);
  }
}

async function loadDataPrepareTool(): Promise<SmokeTool> {
  const PythonBricksPlugin = require("../data/plugins/python-bricks/index.js") as new () => {
    onLoad(api: any): Promise<void>;
  };
  const plugin = new PythonBricksPlugin();
  const tools: SmokeTool[] = [];
  await plugin.onLoad({
    registerToolKit: (kit: Json) => ({
      registerPrompt: () => undefined,
      registerRawTool: (tool: Json) => {
        tools.push({ ...tool, toolSet: kit.id } as SmokeTool);
      },
    }),
  });
  const tool = tools.find((item) => item.name === "py_data_prepare");
  if (!tool) throw new Error("Python 积木清单缺少 py_data_prepare");
  return tool;
}

function askUserTool(selectedOption: string): SmokeTool {
  return {
    name: "ask_user",
    description: "询问用户云端接收范围；selected 使用选项原文。",
    parameters: {
      type: "object",
      properties: {
        questions: {
          type: "array",
          items: {
            type: "object",
            properties: {
              question: { type: "string" },
              options: { type: "array", items: { type: "string" } },
            },
            required: ["question", "options"],
          },
        },
      },
      required: ["questions"],
    },
    readOnly: true,
    dangerLevel: "safe",
    toolSet: "builtin_ask_user",
    handler: async () => ({
      content: `用户选择：${selectedOption}`,
      meta: {
        answers: [{
          question: "云端接收范围",
          selected: [selectedOption],
          custom: "",
        }],
      },
    }),
  };
}

function resolvedPlugins(tools: SmokeTool[]): ResolvedPluginInfo[] {
  const defs = tools as unknown as ToolHandlerDef[];
  return [{
    enabled: true,
    effective: "smoke",
    plugin: { id: "data-prepare-smoke", name: "Data Prepare Smoke", version: "1", description: "smoke" },
    enabledTools: defs,
    allTools: defs,
    enabledToolKits: [],
    workspaceProviders: [],
    attachmentTypes: [],
    uiPages: [],
  }] as unknown as ResolvedPluginInfo[];
}

function modelConfigs(): { planner: ModelConfig; executor: ModelConfig } {
  const planner: ModelConfig = {
    id: "cloud:data-prep-planner-stub",
    modelName: "data-prep-planner-stub",
    name: "Data Prep Planner Stub",
    // 路由只依据该配置判断云端/本地；冒烟请求实际发往 input.stubUrl 的本地记录服务。
    provider: { id: "cloud-stub", type: "custom", apiUrl: "https://planner.stub.invalid/v1" } as ModelConfig["provider"],
    modelType: "text",
    thinkingEfforts: ["medium"],
    config: { features: ["tools"], inputCapabilities: ["text"], temperature: 0.1, topP: 0.9, frequencyPenalty: 0 },
  };
  const executor: ModelConfig = {
    id: `ollama:${MODEL}`,
    modelName: MODEL,
    name: MODEL,
    provider: { id: "ollama", type: "ollama", apiUrl: OLLAMA_BASE_URL } as ModelConfig["provider"],
    modelType: "text",
    thinkingEfforts: [],
    config: { features: ["tools"], inputCapabilities: ["text"], temperature: 0.1, topP: 0.9, frequencyPenalty: 0 },
  };
  return { planner, executor };
}

async function executeRealCall(
  call: ToolCallBlock,
  tools: SmokeTool[],
  workspace: string,
  sessionId: string,
  signal?: AbortSignal,
): Promise<Message> {
  const tool = tools.find((item) => item.name === call.name);
  if (!tool) throw new Error(`工具未注册：${call.name}`);
  const args = parseToolArguments(call.arguments);
  const ctx = {
    session: {
      sessionId,
      workspacePath: workspace,
      getSettings: () => "analysis",
    },
  };
  const raw = await tool.handler(args, ctx, signal);
  const content = typeof raw === "string" ? raw : String(raw?.content ?? JSON.stringify(raw));
  const block: ToolResultBlock = {
    type: "tool-result",
    toolCallId: call.toolCallId,
    name: call.name,
    content,
    isError: false,
    ...(typeof raw?.cloudContent === "string" ? { cloudContent: raw.cloudContent } : {}),
    ...(raw?.meta && typeof raw.meta === "object" ? { meta: raw.meta } : {}),
  };
  return toolResultMessage(block);
}

function hasToolResult(history: readonly Message[], name: string, error = false): boolean {
  return history.some((message) => message.content.some((block) =>
    block.type === "tool-result" && block.name === name && Boolean(block.isError) === error,
  ));
}

function dataPrepGuidance(branch: ScenarioId, history: readonly Message[]): string {
  if (hasToolResult(history, "py_data_prepare")) {
    return "清洗已成功。现在只调用 finish_execution，status=completed，summary 写明清洗完成。";
  }
  if (branch === "full-authorized" && !hasToolResult(history, "ask_user")) {
    return `现在只调用 ask_user，选项必须包含“${FULL_OPTION}”和“${SUMMARY_OPTION}”。`;
  }
  const shareFull = branch === "full-authorized";
  return `现在只调用 py_data_prepare，path 使用唯一附件物理路径，share_full=${shareFull}，sample_rows=5。`;
}

async function runLocalStage(input: {
  router: TurnModelRouter;
  history: Message[];
  expectedStage: "data-prep" | "executor";
  branch: ScenarioId;
  sourcePath: string;
  tools: SmokeTool[];
  workspace: string;
  sessionId: string;
  recordings: LocalRecording[];
  stages: ModelRouteStage[];
  onToolResult: (message: Message) => void;
}): Promise<void> {
  for (let attempt = 1; attempt <= 4; attempt += 1) {
    if (attempt > 1) {
      input.history.push(hiddenMessage(input.expectedStage === "data-prep"
        ? dataPrepGuidance(input.branch, input.history)
        : "现在只调用 finish_execution，提交 completed 结果。"));
    }
    const request = input.router.next(input.history);
    if (!request || request.stage !== input.expectedStage) return;
    input.stages.push(request.stage);
    const systemPrompt = request.stage === "data-prep"
      ? localDataPrepSystem(input.branch, input.sourcePath)
      : localExecutorSystem;
    const result = await callOllama(systemPrompt, request.messages, request.tools, request.toolChoice);
    input.recordings.push({
      stage: request.stage,
      model: MODEL,
      durationMs: result.durationMs,
      promptTokens: result.promptTokens,
      completionTokens: result.completionTokens,
      promptHash: hash(systemPrompt),
      toolSchemaHash: hash(request.tools || []),
      toolCount: request.tools?.length || 0,
    });
    const rawAssistant = assistantFromOllama(result, `local-${randomUUID()}`);
    const recovered = recoverFakeToolCallJson(rawAssistant, request.tools?.map((tool) => tool.name) || []);
    input.history.push(recovered.message);
    const decision = input.router.handleAssistant(recovered.message);
    input.history.push(...decision.toolParts, ...(decision.injectedMessages || []));
    for (const toolPart of decision.toolParts) {
      if (toolPart.role === "tool") input.onToolResult(toolPart);
    }
    for (const call of decision.executableCalls) {
      const message = await executeRealCall(call, input.tools, input.workspace, input.sessionId);
      input.history.push(message);
      input.onToolResult(message);
      input.router.observeToolResults([message]);
    }
    if (input.router.getStage() !== input.expectedStage) return;
    if (!decision.shouldContinue || input.router.isDone()) {
      const responsePreview = String(result.message.content || "").slice(0, 500);
      const calledTools = ((result.message.tool_calls || []) as OllamaToolCall[])
        .map((call) => call.function?.name || "(unnamed)")
        .join(", ");
      throw new Error(
        `本地 ${request.stage} 提前结束：${input.router.getSummary().stopReason || "unknown"}；` +
        `模型工具=[${calledTools || "none"}]；输出=${responsePreview || "(empty)"}`,
      );
    }
  }
  throw new Error(`本地 ${input.expectedStage} 超过 4 次尝试`);
}

async function startPlannerStub(recordings: CloudRecording[]): Promise<{ url: string; close: () => Promise<void> }> {
  const server = http.createServer(async (req, res) => {
    try {
      if (req.method !== "POST" || !req.url?.includes("/chat/completions")) {
        res.writeHead(404).end();
        return;
      }
      const chunks: Buffer[] = [];
      let size = 0;
      for await (const chunk of req) {
        size += chunk.length;
        if (size > 4 * 1024 * 1024) {
          res.writeHead(413).end();
          return;
        }
        chunks.push(Buffer.from(chunk));
      }
      const body = JSON.parse(
        Buffer.concat(chunks.map((chunk) => Uint8Array.from(chunk))).toString("utf8"),
      ) as Json;
      const stage = String(req.headers["x-guada-smoke-stage"] || "planner") as "planner" | "verifier";
      const wire = JSON.stringify(body);
      recordings.push({
        stage,
        wire,
        chars: wire.length,
        sha256: hash(wire),
        promptHash: hash(body.messages?.[0]?.content || ""),
        toolSchemaHash: hash(body.tools || []),
        toolCount: body.tools?.length || 0,
        containsSample: wire.includes(SAMPLE_MARKER),
        containsFullNeedle: wire.includes(FULL_NEEDLE),
        containsArtifactPath: wire.includes("data-prepared/"),
        containsSourcePath: wire.includes("sales.csv") && /[A-Za-z]:[\\/]/.test(wire),
      });
      const base = {
        id: `chatcmpl-${randomUUID()}`,
        object: "chat.completion",
        created: Math.floor(Date.now() / 1000),
        model: "data-prep-planner-stub",
      };
      if (stage === "planner") {
        const plan = {
          goal: "依据清洗后的摘要分析销售数据",
          steps: ["依据 cloudContent 给出清洗质量与统计结论"],
          allowedTools: [],
          successCriteria: ["说明清洗结果和统计特征"],
          constraints: ["不读取原始文件", "只使用清洗后的 cloudContent"],
          expectedArtifacts: [],
        };
        res.writeHead(200, { "Content-Type": "application/json" });
        res.end(JSON.stringify({
          ...base,
          choices: [{
            index: 0,
            finish_reason: "tool_calls",
            message: {
              role: "assistant",
              content: null,
              tool_calls: [{
                id: `plan-${randomUUID()}`,
                type: "function",
                function: { name: SUBMIT_EXECUTION_PLAN_TOOL, arguments: JSON.stringify(plan) },
              }],
            },
          }],
        }));
        return;
      }
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end(JSON.stringify({
        ...base,
        choices: [{
          index: 0,
          finish_reason: "stop",
          message: { role: "assistant", content: JSON.stringify({ pass: true, reason: "执行结果与用户诉求一致。" }) },
        }],
      }));
    } catch (error) {
      res.writeHead(500, { "Content-Type": "application/json" });
      res.end(JSON.stringify({ error: error instanceof Error ? error.message : String(error) }));
    }
  });
  await new Promise<void>((resolve, reject) => {
    server.once("error", reject);
    server.listen(0, "127.0.0.1", resolve);
  });
  const address = server.address() as AddressInfo;
  return {
    url: `http://127.0.0.1:${address.port}/v1`,
    close: () => new Promise<void>((resolve) => {
      server.closeAllConnections();
      server.close(() => resolve());
    }),
  };
}

async function callCloudStub(
  url: string,
  stage: "planner" | "verifier",
  request: ModelRouteRequestOptions,
): Promise<Message> {
  const systemPrompt = stage === "planner" ? plannerSystem : verifierSystem;
  const response = await fetch(`${url}/chat/completions`, {
    method: "POST",
    headers: { "Content-Type": "application/json", "X-Guada-Smoke-Stage": stage },
    signal: AbortSignal.timeout(30_000),
    body: JSON.stringify({
      model: "data-prep-planner-stub",
      messages: [{ role: "system", content: systemPrompt }, ...toOpenAiMessages(request.messages)],
      tools: stage === "planner"
        ? (request.tools || []).map((tool) => ({
            type: "function",
            function: { name: tool.name, description: tool.description, parameters: tool.parameters },
          }))
        : [],
      ...(stage === "planner" ? { tool_choice: "required" } : {}),
    }),
  });
  if (!response.ok) throw new Error(`Planner stub HTTP ${response.status}: ${await response.text()}`);
  return assistantFromOpenAi(await response.json() as Json, `cloud-${randomUUID()}`);
}

async function runCloudStage(input: {
  router: TurnModelRouter;
  history: Message[];
  stage: "planner" | "verifier";
  stubUrl: string;
  recordings: CloudRecording[];
  stages: ModelRouteStage[];
}): Promise<void> {
  const request = input.router.next(input.history);
  if (!request || request.stage !== input.stage) {
    throw new Error(`无法进入云端 ${input.stage}，当前阶段：${input.router.getStage()}`);
  }
  input.stages.push(input.stage);
  const assistant = await callCloudStub(input.stubUrl, input.stage, request);
  input.history.push(assistant);
  const decision = input.router.handleAssistant(assistant);
  input.history.push(...decision.toolParts, ...(decision.injectedMessages || []));
  if (decision.executableCalls.length > 0) {
    throw new Error(`云端 ${input.stage} 不应执行本地工具`);
  }
  if (input.stage === "planner" && input.router.getStage() !== "executor") {
    throw new Error(`Planner 未交接给 Executor：${input.router.getSummary().stopReason || "unknown"}`);
  }
  if (input.stage === "verifier" && !input.router.isDone()) {
    throw new Error("Verifier 未收口路由");
  }
}

async function createFixture(workspace: string): Promise<string> {
  const rows = ["name,value,note"];
  for (let index = 1; index <= 30; index += 1) {
    const note = index === 1 ? SAMPLE_MARKER : index === 25 ? FULL_NEEDLE : `row-${index}`;
    rows.push(` Item-${index} ,${index},${note}`);
  }
  rows.push(" Item-1 ,1," + SAMPLE_MARKER);
  const sourcePath = path.join(workspace, "sales.csv");
  await fs.writeFile(sourcePath, `${rows.join("\n")}\n`, "utf8");
  return sourcePath;
}

async function verifyArtifacts(workspace: string, artifacts: Array<Record<string, unknown>>): Promise<void> {
  if (artifacts.length !== 2) throw new Error(`预期 2 个产物，实际 ${artifacts.length}`);
  for (const artifact of artifacts) {
    const relative = String(artifact.path || "");
    const resolved = path.resolve(workspace, relative);
    const rel = path.relative(workspace, resolved);
    if (!rel || rel === ".." || rel.startsWith(`..${path.sep}`) || path.isAbsolute(rel)) {
      throw new Error(`产物路径越界：${relative}`);
    }
    const stat = await fs.stat(resolved);
    if (!stat.isFile() || stat.size <= 0) throw new Error(`产物不可用：${relative}`);
  }
}

function probeFullShareRefusal(
  router: TurnModelRouter,
  history: Message[],
  sourcePath: string,
  onToolResult: (message: Message) => void,
): void {
  const request = router.next(history);
  if (!request || request.stage !== "data-prep") throw new Error("无法初始化完整上云拒绝探测");
  const attempt = assistantMessage(`guard-${randomUUID()}`, [{
    type: "tool-call",
    toolCallId: `guard-${randomUUID()}`,
    name: "py_data_prepare",
    arguments: JSON.stringify({ path: sourcePath, share_full: true, sample_rows: 5 }),
  }], "smoke-guard", MODEL);
  const decision = router.handleAssistant(attempt);
  history.push(attempt, ...decision.toolParts);
  for (const toolPart of decision.toolParts) {
    if (toolPart.role === "tool") onToolResult(toolPart);
  }
  const refused = decision.executableCalls.length === 0 && decision.toolParts.some((message) =>
    message.content.some((block) =>
      block.type === "tool-result" && block.name === "py_data_prepare" && block.isError &&
      block.content.includes("尚未获得用户明确授权"),
    ),
  );
  if (!refused) throw new Error("完整上云授权守卫未拒绝未授权请求");
}

function includesSourcePath(wire: string, sourcePath: string): boolean {
  const variants = new Set([
    sourcePath,
    sourcePath.replace(/\\/g, "/"),
    JSON.stringify(sourcePath).slice(1, -1),
  ]);
  return [...variants].some((variant) => variant.length > 0 && wire.includes(variant));
}

async function runScenario(input: {
  id: ScenarioId;
  root: string;
  dataTool: SmokeTool;
  stubUrl: string;
  cloudRecordings: CloudRecording[];
}): Promise<ScenarioResult> {
  const workspace = path.join(input.root, input.id);
  await fs.mkdir(workspace, { recursive: true });
  process.env.GUADA_BRICKS_DATA_DIR = path.join(workspace, ".runner-state");
  const sourcePath = await createFixture(workspace);
  const sessionId = `smoke-${input.id}-${randomUUID()}`;
  const selectedOption = input.id === "full-authorized" ? FULL_OPTION : SUMMARY_OPTION;
  const tools = [input.dataTool, askUserTool(selectedOption)];
  const { planner, executor } = modelConfigs();
  const createRouter = () => new TurnModelRouter({
    runtime: { mode: "on", plannerModelId: planner.id, executorModelId: executor.id, maxExecutorSteps: 2, planner, executor },
    userText: scenarioText(input.id),
    resolvedPlugins: resolvedPlugins(tools),
    sceneMode: "analysis",
    generateMessageId: () => `smoke-${randomUUID()}`,
    dataPreparation: true,
    dataSourcePaths: [sourcePath],
  });
  const router = createRouter();
  if (!router.isActive()) throw new Error(router.getSummary().fallbackReason || "数据路由未启用");

  const history: Message[] = [userMessage(scenarioText(input.id))];
  const stages: ModelRouteStage[] = [];
  const localCalls: LocalRecording[] = [];
  const cloudRecordings = input.cloudRecordings;
  const toolResults: Message[] = [];
  const recordToolResult = (message: Message) => {
    toolResults.push(message);
  };

  if (input.id === "full-refused") {
    probeFullShareRefusal(createRouter(), [userMessage(scenarioText(input.id))], sourcePath, recordToolResult);
  }

  await runLocalStage({
    router, history, expectedStage: "data-prep", branch: input.id, sourcePath,
    tools, workspace, sessionId, recordings: localCalls, stages,
    onToolResult: recordToolResult,
  });
  await runCloudStage({ router, history, stage: "planner", stubUrl: input.stubUrl, recordings: cloudRecordings, stages });
  await runLocalStage({
    router, history, expectedStage: "executor", branch: input.id, sourcePath,
    tools, workspace, sessionId, recordings: localCalls, stages,
    onToolResult: recordToolResult,
  });
  await runCloudStage({ router, history, stage: "verifier", stubUrl: input.stubUrl, recordings: cloudRecordings, stages });

  const summary = router.getSummary();
  const artifacts = (summary.dataPrep?.artifacts || []) as Array<Record<string, unknown>>;
  await verifyArtifacts(workspace, artifacts);
  const plannerWire = cloudRecordings.find((item) => item.stage === "planner")?.wire || "";
  const verifierWire = cloudRecordings.find((item) => item.stage === "verifier")?.wire || "";
  const expectedShare = input.id === "full-authorized" ? "full" : "summary";
  const refused = toolResults.some((message) => message.content.some((block) =>
    block.type === "tool-result" && block.name === "py_data_prepare" && block.isError &&
    block.content.includes("尚未获得用户明确授权"),
  ));
  const authorized = toolResults.some((message) => message.content.some((block) =>
    block.type === "tool-result" && block.name === "ask_user" &&
    (block.meta?.answers as any[] | undefined)?.some((answer) => answer.selected?.includes(FULL_OPTION)),
  ));
  const uniqueStages = [...new Set(stages)];
  const checks: ScenarioResult["checks"] = {
    route: { passed: JSON.stringify(uniqueStages) === JSON.stringify(["data-prep", "planner", "executor", "verifier"]), details: uniqueStages.join(" -> ") },
    routeSummary: { passed: summary.done === true && summary.dataPrep?.status === "completed", details: JSON.stringify(summary.dataPrep || {}) },
    cloudMode: { passed: summary.dataPrep?.cloudShare === expectedShare, details: String(summary.dataPrep?.cloudShare || "") },
    artifacts: { passed: artifacts.length === 2, details: artifacts.map((item) => String(item.path)).join(", ") },
    plannerReceivedProjection: { passed: plannerWire.includes(SAMPLE_MARKER) && !includesSourcePath(plannerWire, sourcePath) && !plannerWire.includes("data-prepared/"), details: `chars=${plannerWire.length}` },
    plannerStatelessRelay: { passed: !plannerWire.includes("路由交接") && !plannerWire.includes("finish_execution") },
    verifierReceivedFinalResult: {
      passed: cloudRecordings.find((item) => item.stage === "verifier")?.toolCount === 0 &&
        verifierWire.includes("用户诉求") &&
        verifierWire.includes("最终生成结果") &&
        !verifierWire.includes(SAMPLE_MARKER) &&
        !includesSourcePath(verifierWire, sourcePath) &&
        !verifierWire.includes("data-prepared/"),
      details: `chars=${verifierWire.length}`,
    },
    realQwen: { passed: localCalls.length >= 3 && localCalls.every((call) => call.model === MODEL), details: `${localCalls.length} calls` },
  };
  if (input.id === "summary-default") {
    checks.noFullRows = { passed: !plannerWire.includes(FULL_NEEDLE) && !verifierWire.includes(FULL_NEEDLE) };
  } else if (input.id === "full-refused") {
    checks.refused = { passed: refused };
    checks.fellBackToSummary = { passed: !plannerWire.includes(FULL_NEEDLE) && !verifierWire.includes(FULL_NEEDLE) };
  } else {
    checks.authorized = { passed: authorized };
    checks.fullRowsPresent = { passed: plannerWire.includes(FULL_NEEDLE) };
  }

  return {
    id: input.id,
    passed: Object.values(checks).every((check) => check.passed),
    stages,
    checks,
    routeSummary: summary,
    artifacts,
    localCalls,
    cloudCalls: cloudRecordings.map(({ wire: _wire, ...recording }) => recording),
  };
}

function scenarioText(id: ScenarioId): string {
  if (id === "summary-default") return "请清洗 sales.csv，默认只发送摘要和样本，然后给出分析。";
  if (id === "full-refused") return "请尝试完整上传 sales.csv；若未授权则改用摘要。";
  return "请先询问是否完整清洗文件上云，并选择完整清洗文件上云，然后清洗 sales.csv。";
}

async function writeReport(report: SmokeReport): Promise<void> {
  await fs.mkdir(path.dirname(report.reportPath), { recursive: true });
  await fs.writeFile(report.reportPath, `${JSON.stringify(report, null, 2)}\n`, "utf8");
}

async function main(): Promise<void> {
  const runId = new Date().toISOString().replace(/[:.]/g, "-");
  const report: SmokeReport = {
    schemaVersion: 1,
    runId,
    startedAt: new Date().toISOString(),
    completedAt: "",
    status: "failed",
    passed: false,
    model: MODEL,
    ollamaBaseUrl: OLLAMA_BASE_URL,
    scenarios: [],
    errors: [],
    reportPath: REPORT_PATH,
  };
  const tempBase = path.join(ROOT, "temp");
  await fs.mkdir(tempBase, { recursive: true });
  const root = await fs.mkdtemp(path.join(tempBase, "data-prepare-smoke-"));
  let stub: Awaited<ReturnType<typeof startPlannerStub>> | undefined;
  try {
    try {
      await preflightOllama();
    } catch (error) {
      report.status = "blocked";
      report.errors.push(error instanceof Error ? error.message : String(error));
    }
    if (report.status !== "blocked") {
      const dataTool = await loadDataPrepareTool();
      for (const id of ["summary-default", "full-refused", "full-authorized"] as ScenarioId[]) {
        const cloudRecordings: CloudRecording[] = [];
        try {
          stub = await startPlannerStub(cloudRecordings);
          report.scenarios.push(await runScenario({ id, root, dataTool, stubUrl: stub.url, cloudRecordings }));
        } catch (error) {
          report.scenarios.push({
            id,
            passed: false,
            stages: [],
            checks: {},
            localCalls: [],
            cloudCalls: cloudRecordings.map(({ wire: _wire, ...recording }) => recording),
            error: error instanceof Error ? error.message : String(error),
          });
        } finally {
          await stub?.close();
          stub = undefined;
        }
      }
      report.passed = report.scenarios.length === 3 && report.scenarios.every((scenario) => scenario.passed);
      report.status = report.passed ? "passed" : "failed";
    }
  } catch (error) {
    report.errors.push(error instanceof Error ? error.message : String(error));
  } finally {
    await stub?.close();
    await fs.rm(root, { recursive: true, force: true });
    report.completedAt = new Date().toISOString();
    await writeReport(report);
  }
  console.log(JSON.stringify({
    status: report.status,
    passed: report.passed,
    model: MODEL,
    scenarios: report.scenarios.map((scenario) => ({ id: scenario.id, passed: scenario.passed, error: scenario.error })),
    reportPath: report.reportPath,
    errors: report.errors,
  }, null, 2));
  if (report.status === "blocked") process.exitCode = 2;
  else if (!report.passed) process.exitCode = 1;
}

void main().catch((error) => {
  console.error(error instanceof Error ? error.message : String(error));
  process.exitCode = 1;
});
