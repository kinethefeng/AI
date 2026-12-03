import { randomUUID } from "crypto";
import * as fs from "fs/promises";
import * as http from "http";
import * as os from "os";
import * as path from "path";
import type { Socket } from "node:net";
type Json = Record<string, any>;
interface CliOptions {
  baseUrl: string;
  protocolOnly: boolean;
  plannerModelId?: string;
  executorModelId?: string;
  turnTimeoutMs: number;
  includeTimeoutScenario: boolean;
  reportPath: string;
}
interface ModelInfo {
  id: string;
  providerId: string;
  providerType: string;
  modelName: string;
  modelType: string;
  apiUrl?: string;
  protocol?: string;
  protocolAvailable: boolean;
  features: string[];
  contextWindow?: number;
  maxOutputTokens?: number;
  local: boolean;
}
interface SseEvent {
  id?: string;
  method?: string;
  type?: string; sessionId?: string;
  timestamp?: string;
  source?: string;
  payload?: Json;
}
interface CheckResult { passed: boolean; details?: string; }
interface TurnResult {
  turnId: string; finishReason?: string; error?: string; durationMs?: number; ttftMs?: number;
  usage?: Json; routeSummary?: Json; stages: string[]; events: SseEvent[];
}
interface ScenarioResult {
  id: string; kind: "quality" | "failure-injection"; passed: boolean; skipped?: boolean; reason?: string;
  durationMs?: number; ttftMs?: number; usage?: Json; stages?: string[]; routeSummary?: Json;
  checks?: Record<string, CheckResult>; error?: string;
}
interface SmokeReport {
  schemaVersion: 1;
  runId: string;
  startedAt: string;
  completedAt: string;
  mode: "protocol-only" | "real";
  status: "passed" | "failed" | "blocked";
  passed: boolean;
  realMvpPassed: boolean;
  baseUrl: string;
  environment: Json;
  models: {
    planner?: Json;
    executor?: Json;
    verifier?: Json;
  };
  checks: Record<string, CheckResult>;
  scenarios: ScenarioResult[];
  metrics?: Json;
  errors: string[];
  reportPath: string;
}
const CONTROL_TOOLS = new Set(["submit_execution_plan", "finish_execution"]); const DEFAULT_TURN_TIMEOUT_MS = 180_000;
function parseArgs(): CliOptions {
  const args = process.argv.slice(2);
  const value = (name: string): string | undefined => {
    const index = args.indexOf(name);
    return index >= 0 ? args[index + 1] : undefined;
  };
  const has = (name: string): boolean => args.includes(name);
  if (has("--help")) {
    console.log(`用法: pnpm --dir backend-ts exec ts-node --transpile-only scripts/dual-model-mvp-smoke.ts [选项]
--protocol-only 只验证协议/SSE/取消/回放；--base-url URL；--planner-model-id ID；--executor-model-id ID
--turn-timeout-ms MS（默认 180000）；--include-timeout-scenario；--report-path PATH
环境变量: GUADA_TOKEN、GUADA_PLANNER_MODEL_ID、GUADA_EXECUTOR_MODEL_ID、GUADA_MVP_TIMEOUT_DELAY_MS（默认 125000）`);
    process.exit(0);
  }
  const root = path.resolve(__dirname, "..");
  return {
    baseUrl: normalizeBaseUrl(value("--base-url") || process.env.GUADA_BASE_URL || "http://127.0.0.1:3000"),
    protocolOnly: has("--protocol-only"),
    plannerModelId: value("--planner-model-id") || process.env.GUADA_PLANNER_MODEL_ID,
    executorModelId: value("--executor-model-id") || process.env.GUADA_EXECUTOR_MODEL_ID,
    turnTimeoutMs: parsePositiveInt(value("--turn-timeout-ms") || process.env.GUADA_MVP_TURN_TIMEOUT_MS, DEFAULT_TURN_TIMEOUT_MS),
    includeTimeoutScenario: has("--include-timeout-scenario") || process.env.GUADA_MVP_INCLUDE_TIMEOUT === "1",
    reportPath: path.resolve(value("--report-path") || process.env.GUADA_MVP_REPORT_PATH || path.join(root, "test-logs", "dual-model-mvp-smoke.json")),
  };
}
function parsePositiveInt(value: string | undefined, fallback: number): number {
  const parsed = Number(value);
  return Number.isInteger(parsed) && parsed > 0 ? parsed : fallback;
}
function normalizeBaseUrl(value: string): string {
  const trimmed = value.trim().replace(/\/+$/, "");
  return trimmed.endsWith("/api/v1") ? trimmed : `${trimmed}/api/v1`;
}
function safeUrl(value: unknown): string | undefined {
  if (typeof value !== "string" || !value.trim()) return undefined;
  try {
    const url = new URL(value);
    url.username = "";
    url.password = "";
    url.search = "";
    url.hash = "";
    return url.toString().replace(/\/$/, "");
  } catch {
    return "[invalid-url]";
  }
}
function sanitizeText(value: unknown): string {
  let text = value instanceof Error ? value.stack || value.message : typeof value === "string" ? value : JSON.stringify(value);
  text = text
    .replace(/Bearer\s+[A-Za-z0-9._~+/-]+=*/gi, "Bearer [REDACTED]")
    .replace(/(api[_-]?key|access[_-]?token|secret|password|authorization)(\s*[:=]\s*)[^\s,;}]+/gi, "$1$2[REDACTED]")
    .replace(/https?:\/\/[^\s"'<>]+/gi, (match) => safeUrl(match) || "[redacted-url]");
  return text.slice(0, 1200);
}
function isLocalProvider(provider: { type?: string; apiUrl?: string }): boolean {
  const type = String(provider.type || "").toLowerCase();
  if (type.includes("ollama")) return true;
  const url = String(provider.apiUrl || "").toLowerCase();
  return /(^|\/\/)(127\.0\.0\.1|localhost|0\.0\.0\.0)(:|\/|$)/.test(url);
}
function modelSummary(model: ModelInfo): Json {
  return {
    id: model.id,
    providerId: model.providerId,
    providerType: model.providerType,
    modelName: model.modelName,
    protocol: model.protocol,
    apiUrl: safeUrl(model.apiUrl),
    local: model.local,
    features: model.features,
    contextWindow: model.contextWindow,
    maxOutputTokens: model.maxOutputTokens,
  };
}
function hardwareSummary(): Json {
  const cpus = os.cpus();
  return {
    platform: process.platform,
    release: os.release(),
    arch: process.arch,
    node: process.version,
    cpu: cpus[0]?.model || "unknown",
    logicalCores: cpus.length,
    totalMemoryBytes: os.totalmem(),
    freeMemoryBytes: os.freemem(),
  };
}
class ApiClient {
  constructor(private readonly baseUrl: string, private token: string, private readonly clientId: string) {}
  getToken(): string {
    return this.token;
  }
  setToken(token: string): void {
    this.token = token;
  }
  async request<T = Json>(method: string, route: string, body?: unknown, timeoutMs = 30_000): Promise<T> {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), timeoutMs);
    try {
      const response = await fetch(`${this.baseUrl}${route}`, {
        method,
        headers: {
          "Content-Type": "application/json",
          Authorization: `Bearer ${this.token}`,
          "X-Client-Id": this.clientId,
        },
        ...(body === undefined ? {} : { body: JSON.stringify(body) }),
        signal: controller.signal,
      });
      const text = await response.text();
      if (!response.ok) {
        throw new Error(`${method} ${route} -> HTTP ${response.status}: ${sanitizeText(text)}`);
      }
      return (text ? JSON.parse(text) : {}) as T;
    } catch (error) {
      if (error instanceof Error && error.name === "AbortError") {
        throw new Error(`${method} ${route} timed out after ${timeoutMs}ms`);
      }
      throw error;
    } finally {
      clearTimeout(timer);
    }
  }
}
class SseCollector {
  private controller = new AbortController();
  private reader?: ReadableStreamDefaultReader<Uint8Array>;
  private buffer = "";
  private readError?: Error;
  constructor(
    private readonly baseUrl: string,
    private readonly token: string,
    private readonly clientId: string,
    private readonly onEvent: (event: SseEvent) => void,
  ) {}
  async connect(): Promise<void> {
    const response = await fetch(`${this.baseUrl}/events/sessions`, {
      headers: {
        Authorization: `Bearer ${this.token}`,
        "X-Client-Id": this.clientId,
        Accept: "text/event-stream",
      },
      signal: this.controller.signal,
    });
    if (!response.ok || !response.body) {
      throw new Error(`SSE connect failed: HTTP ${response.status}`);
    }
    this.reader = response.body.getReader();
    void this.readLoop();
  }
  private async readLoop(): Promise<void> {
    const decoder = new TextDecoder();
    try {
      while (true) {
        const { done, value } = await this.reader!.read();
        if (done) break;
        this.buffer += decoder.decode(value, { stream: true });
        let boundary = this.buffer.indexOf("\n\n");
        while (boundary >= 0) {
          const block = this.buffer.slice(0, boundary);
          this.buffer = this.buffer.slice(boundary + 2);
          this.consumeBlock(block);
          boundary = this.buffer.indexOf("\n\n");
        }
      }
    } catch (error) {
      if (!this.controller.signal.aborted) {
        this.readError = error instanceof Error ? error : new Error(String(error));
      }
    }
  }
  private consumeBlock(block: string): void {
    const data = block
      .split(/\r?\n/)
      .filter((line) => line.startsWith("data:"))
      .map((line) => line.slice(5).trimStart())
      .join("\n");
    if (!data || data === "[DONE]") return;
    try {
      this.onEvent(JSON.parse(data) as SseEvent);
    } catch {
      // 心跳或非 JSON 帧不参与验收；读取循环继续。
    }
  }
  async close(): Promise<void> {
    this.controller.abort();
    try {
      await this.reader?.cancel();
    } catch {
      // 已断开时 cancel 可能抛出，忽略。
    }
  }
  getError(): Error | undefined {
    return this.readError;
  }
}
class SessionEventMonitor {
  private collector?: SseCollector;
  readonly events: SseEvent[] = [];
  constructor(private readonly baseUrl: string, private token: string, private readonly clientId: string) {}
  setToken(token: string): void {
    this.token = token;
  }
  async connect(): Promise<void> {
    await this.close();
    this.collector = new SseCollector(this.baseUrl, this.token, this.clientId, (event) => {
      this.events.push(event);
      if (this.events.length > 10_000) this.events.splice(0, 1000);
    });
    await this.collector.connect();
    await this.waitFor((event) => event.type === "connected", 15_000);
  }
  async reconnect(): Promise<void> {
    await this.connect();
  }
  async close(): Promise<void> {
    await this.collector?.close();
    this.collector = undefined;
  }
  async waitFor(predicate: (event: SseEvent) => boolean, timeoutMs: number, fromIndex = 0): Promise<SseEvent> {
    const deadline = Date.now() + timeoutMs;
    while (Date.now() <= deadline) {
      for (let index = fromIndex; index < this.events.length; index += 1) {
        if (predicate(this.events[index])) return this.events[index];
      }
      if (this.collector?.getError()) throw this.collector.getError();
      await sleep(50);
    }
    throw new Error(`SSE wait timed out after ${timeoutMs}ms`);
  }
}
function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}
function eventSessionId(event: SseEvent): string | undefined {
  const value = event.payload?.sessionId ?? event.sessionId;
  return typeof value === "string" ? value : undefined;
}
function isTurnEnd(event: SseEvent, sessionId: string, turnId?: string): boolean {
  return event.method === "stream/turn_end" &&
    eventSessionId(event) === sessionId &&
    (!turnId || event.payload?.turnId === turnId);
}
async function discoverModels(api: ApiClient): Promise<ModelInfo[]> {
  const response = await api.request<Json>("GET", "/models");
  if (!Array.isArray(response.items)) throw new Error("GET /models 返回形状缺少 items");
  const models: ModelInfo[] = [];
  for (const provider of response.items as Json[]) {
    if (provider.enabled === false || !Array.isArray(provider.models)) continue;
    for (const raw of provider.models as Json[]) {
      if (raw.modelType !== "text" || raw.deleted === true || raw.isActive === false) continue;
      const providerType = String(provider.provider || "");
      const apiUrl = typeof provider.apiUrl === "string" ? provider.apiUrl : undefined;
      models.push({
        id: String(raw.id || `${provider.id}:${raw.modelName}`),
        providerId: String(provider.id),
        providerType,
        modelName: String(raw.modelName),
        modelType: String(raw.modelType),
        apiUrl,
        protocol: typeof provider.protocol === "string" ? provider.protocol : undefined,
        protocolAvailable: provider.protocolAvailable !== false,
        features: Array.isArray(raw.config?.features) ? raw.config.features.map(String) : [],
        contextWindow: typeof raw.config?.contextWindow === "number" ? raw.config.contextWindow : undefined,
        maxOutputTokens: typeof raw.config?.maxOutputTokens === "number" ? raw.config.maxOutputTokens : undefined,
        local: isLocalProvider({ type: providerType, apiUrl }),
      });
    }
  }
  return models;
}
function chooseModels(models: ModelInfo[], options: CliOptions): { executor: ModelInfo; planner?: ModelInfo } {
  const toolModels = models.filter((model) => model.protocolAvailable && model.features.includes("tools"));
  const executor = options.executorModelId
    ? toolModels.find((model) => model.id === options.executorModelId && model.local)
    : toolModels.find((model) => model.local && /qwen2[._-]?5.*7b/i.test(model.modelName)) ||
      toolModels.find((model) => model.local);
  if (!executor) throw new Error("未找到支持工具调用的本地执行模型（优先 qwen2.5:7b）");
  const planner = options.plannerModelId
    ? toolModels.find((model) => model.id === options.plannerModelId && !model.local)
    : toolModels.find((model) => !model.local);
  return { executor, planner };
}
async function authenticate(api: ApiClient, explicitToken?: string): Promise<"env" | "auto-login"> {
  if (explicitToken?.trim()) {
    api.setToken(explicitToken.trim());
    return "env";
  }
  const result = await api.request<Json>("POST", "/auth/auto-login", {});
  const token = result.accessToken || result.access_token || result.token;
  if (typeof token !== "string" || !token) throw new Error("auto-login 未返回 accessToken");
  api.setToken(token);
  return "auto-login";
}
async function createWorkspace(root: string, name: string): Promise<string> {
  const workspace = path.join(root, name);
  await fs.mkdir(path.join(workspace, "src"), { recursive: true });
  await fs.mkdir(path.join(workspace, "logs"), { recursive: true });
  await fs.mkdir(path.join(workspace, "out"), { recursive: true });
  await fs.writeFile(path.join(workspace, "src", "app.ts"), [
    "export function add(a: number, b: number): number {",
    "  return a + b;",
    "}",
    "",
    "export function broken(value: number): number {",
    "  return value + ;",
    "}",
    "",
  ].join("\n"), "utf8");
  await fs.writeFile(path.join(workspace, "src", "notes.ts"), "export const NOTE = 'GUADA_LOCAL_EXECUTOR';\n", "utf8");
  await fs.writeFile(path.join(workspace, "logs", "error.log"), "INFO startup\nERROR GUADA_NEEDLE_2026 module=worker\n", "utf8");
  await fs.writeFile(path.join(workspace, "README.md"), "# GuaDa MVP Smoke Workspace\n", "utf8");
  return workspace;
}
async function createSession(
  api: ApiClient, workspacePath: string, title: string, executor: ModelInfo, planner: ModelInfo | undefined, protocolOnly: boolean,
): Promise<Json> {
  return api.request<Json>("POST", "/sessions", {
    agentId: "assistant-agent",
    title,
    modelId: protocolOnly ? executor.id : planner!.id,
    workspacePath,
    settings: {
      sandboxMode: "workspace-write",
      sceneMode: "dev",
      modelRouting: protocolOnly
        ? { mode: "off" }
        : { mode: "on", plannerModelId: planner!.id, executorModelId: executor.id, maxExecutorSteps: 4 },
    },
  });
}
async function startTurn(api: ApiClient, sessionId: string, content: string): Promise<Json> {
  return api.request<Json>("POST", "/chat/stream", {
    sessionId,
    assistantMessageId: null,
    regenerationMode: null,
    stream: true,
    resumeData: null,
    userMessage: { id: `user-${randomUUID()}`, content },
  });
}
async function waitForTurnEnd(
  monitor: SessionEventMonitor,
  sessionId: string,
  turnId: string,
  timeoutMs: number,
  fromIndex: number,
): Promise<TurnResult> {
  const end = await monitor.waitFor((event) => isTurnEnd(event, sessionId, turnId), timeoutMs, fromIndex);
  const events = monitor.events.slice(fromIndex);
  const start = events.find((event) => event.method === "stream/turn_start" && eventSessionId(event) === sessionId && event.payload?.turnId === turnId);
  const firstOutput = events.find((event) =>
    eventSessionId(event) === sessionId &&
    ["stream/text_delta", "stream/reasoning_delta", "stream/tool_call_delta"].includes(event.method || ""));
  const ttftMs = start && firstOutput
    ? Math.max(0, Date.parse(firstOutput.timestamp || "") - Date.parse(start.timestamp || ""))
    : undefined;
  return {
    turnId,
    finishReason: end.payload?.finishReason,
    error: end.payload?.error,
    durationMs: end.payload?.totalDurationMs,
    ttftMs,
    usage: end.payload?.usage,
    routeSummary: end.payload?.routeSummary,
    stages: [...new Set(events
      .filter((event) => event.method === "stream/model_route" && eventSessionId(event) === sessionId)
      .map((event) => String(event.payload?.stage || ""))
      .filter(Boolean))],
    events,
  };
}
async function runTurn(
  api: ApiClient,
  monitor: SessionEventMonitor,
  sessionId: string,
  content: string,
  timeoutMs: number,
): Promise<TurnResult> {
  const fromIndex = monitor.events.length;
  const started = await startTurn(api, sessionId, content);
  if (started.started !== true && started.queued !== true) {
    throw new Error(`chat/stream 未启动: ${sanitizeText(started)}`);
  }
  const start = await monitor.waitFor((event) =>
    event.method === "stream/turn_start" && eventSessionId(event) === sessionId, timeoutMs, fromIndex);
  const turnId = String(start.payload?.turnId || "");
  if (!turnId) throw new Error("turn_start 缺少 turnId");
  return waitForTurnEnd(monitor, sessionId, turnId, timeoutMs, fromIndex);
}
async function cleanupSession(api: ApiClient, sessionId: string): Promise<void> {
  await api.request("POST", `/chat/stream/${encodeURIComponent(sessionId)}/stop`).catch(() => undefined);
  await sleep(200);
  await api.request("DELETE", `/sessions/${encodeURIComponent(sessionId)}?deleteWorkspace=false`).catch(() => undefined);
}
async function fetchHistory(api: ApiClient, sessionId: string): Promise<Json[]> {
  const page = await api.request<Json>("GET", `/sessions/${encodeURIComponent(sessionId)}/events?turns=20`);
  if (!Array.isArray(page.events)) throw new Error("历史回放返回形状缺少 events");
  return page.events as Json[];
}
function historyCalls(events: Json[]): { calls: Json[]; results: Json[] } {
  const calls: Json[] = [];
  const results: Json[] = [];
  const routeByRequestId = new Map<string, Json>();
  for (const event of events) {
    if (event.type === "step/start" && event.data?.requestId) {
      const route = event.data.route || {};
      routeByRequestId.set(String(event.data.requestId), {
        stage: String(route.stage || "unknown"),
        cycle: Number(route.cycle) || 1,
        allowedTools: Array.isArray(route.debug?.plan?.allowedTools) ? route.debug.plan.allowedTools.map(String) : [],
      });
    }
  }
  for (const event of events) {
    if (event.type === "assistant/message" && Array.isArray(event.data?.content)) {
      const route = routeByRequestId.get(String(event.data.messageId || "")) || {};
      const modelRoute = event.data.metadata?.modelRoute || {};
      const routeStage = String(route.stage || modelRoute.stage || "unknown");
      const routeCycle = Number(route.cycle || modelRoute.cycle) || 1;
      const routeAllowedTools = Array.isArray(route.allowedTools) ? route.allowedTools : [];
      for (const block of event.data.content) {
        if (block?.type === "tool-call") calls.push({ ...block, routeStage, routeCycle, routeAllowedTools });
      }
    }
    if (event.type === "tool/result") results.push(event.data || {});
  }
  return { calls, results };
}
function analyzeQuality(turn: TurnResult, history: Json[], expectedTools: string[]): Json {
  const { calls, results } = historyCalls(history);
  const realCalls = calls.filter((call) => call.routeStage === "executor" && !CONTROL_TOOLS.has(String(call.name || "")));
  const plannerCalls = calls.filter((call) => call.routeStage !== "executor" && !CONTROL_TOOLS.has(String(call.name || "")));
  const resultByCallId = new Map(results.map((result) => [String(result.toolCallId || ""), result]));
  const parameterLegal = realCalls.filter((call) => {
    const result = resultByCallId.get(String(call.toolCallId || ""));
    return result && result.isError !== true;
  }).length;
  const pairingGaps = realCalls.filter((call) => !resultByCallId.has(String(call.toolCallId || ""))).length;
  const unauthorized = realCalls.filter((call) => !(Array.isArray(call.routeAllowedTools) ? call.routeAllowedTools : turn.routeSummary?.plan?.allowedTools || []).includes(String(call.name || ""))).length;
  const controlErrors = results.filter((result) => CONTROL_TOOLS.has(String(result.name || "")) && result.isError === true).length;
  const selectedTools = new Set(realCalls.map((call) => String(call.name || "")));
  return {
    realToolCalls: realCalls.length,
    plannerReadOnlyCalls: plannerCalls.length,
    parameterLegal,
    parameterLegalRate: realCalls.length ? parameterLegal / realCalls.length : 0,
    expectedTools,
    selectedTools: [...selectedTools],
    toolSelectionHit: expectedTools.some((tool) => selectedTools.has(tool)),
    missingToolCall: realCalls.length === 0,
    pairingGaps,
    unauthorized,
    controlErrors,
  };
}
function emptyUsageTotals(): Json {
  return {
    promptTokens: 0,
    completionTokens: 0,
    totalTokens: 0,
    cachedTokens: { read: 0, written: 0, missed: 0 },
  };
}
function addUsageTotals(target: Json, usage: Json): void {
  target.promptTokens += Number(usage.promptTokens || 0);
  target.completionTokens += Number(usage.completionTokens || 0);
  target.totalTokens += Number(usage.totalTokens || 0);
  target.cachedTokens.read += Number(usage.cachedTokens?.read || 0);
  target.cachedTokens.written += Number(usage.cachedTokens?.written || 0);
  target.cachedTokens.missed += Number(usage.cachedTokens?.missed || 0);
}
function aggregateUsage(history: Json[]): Json {
  const totals = emptyUsageTotals();
  const byStage: Record<string, Json> = {};
  const byModel: Record<string, Json> = {};
  let assistantRequests = 0;
  let requestsWithUsage = 0;
  for (const event of history) {
    if (event.type !== "assistant/message") continue;
    assistantRequests++;
    const metadata = event.data?.metadata || {};
    const rawUsage = metadata.usage;
    if (!rawUsage || typeof rawUsage !== "object") continue;
    requestsWithUsage++;
    const promptTokens = Number(rawUsage.promptTokens || 0);
    const completionTokens = Number(rawUsage.completionTokens || 0);
    const usage = {
      promptTokens,
      completionTokens,
      totalTokens: Number(rawUsage.totalTokens) > 0 ? Number(rawUsage.totalTokens) : promptTokens + completionTokens,
      cachedTokens: {
        read: Number(rawUsage.cachedTokens?.read || 0),
        written: Number(rawUsage.cachedTokens?.written || 0),
        missed: Number(rawUsage.cachedTokens?.missed || 0),
      },
    };
    const stage = String(metadata.modelRoute?.stage || "single");
    const model = String(metadata.modelName || metadata.model || "unknown");
    addUsageTotals(totals, usage);
    addUsageTotals(byStage[stage] ??= emptyUsageTotals(), usage);
    addUsageTotals(byModel[model] ??= emptyUsageTotals(), usage);
  }
  return {
    ...totals,
    assistantRequests,
    requestsWithUsage,
    requestsMissingUsage: assistantRequests - requestsWithUsage,
    byStage,
    byModel,
  };
}
async function fileContains(filePath: string, text: string): Promise<boolean> {
  try {
    return (await fs.readFile(filePath, "utf8")).includes(text);
  } catch {
    return false;
  }
}
async function runQualityScenario(
  api: ApiClient,
  monitor: SessionEventMonitor,
  root: string,
  planner: ModelInfo,
  executor: ModelInfo,
  scenarioId: string,
  prompt: string,
  expectedTools: string[],
  verify: (workspace: string) => Promise<Record<string, CheckResult>>,
  turnTimeoutMs: number,
): Promise<ScenarioResult> {
  const workspace = await createWorkspace(root, scenarioId);
  const session = await createSession(api, workspace, `MVP ${scenarioId}`, executor, planner, false);
  try {
    const turn = await runTurn(api, monitor, session.id, prompt, turnTimeoutMs);
    const history = await fetchHistory(api, session.id);
    const quality = analyzeQuality(turn, history, expectedTools);
    const artifacts = await verify(workspace);
    const routeOk = turn.stages.includes("planner") && turn.stages.includes("executor") && turn.stages.includes("verifier");
    const checks: Record<string, CheckResult> = {
      routeStages: { passed: routeOk, details: turn.stages.join(" -> ") },
      noError: { passed: !turn.error, details: turn.error ? sanitizeText(turn.error) : undefined },
      toolSelection: { passed: quality.toolSelectionHit, details: quality.selectedTools.join(", ") },
      parameters: { passed: quality.parameterLegalRate >= 0.9, details: `${quality.parameterLegal}/${quality.realToolCalls}` },
      noPairingGaps: { passed: quality.pairingGaps === 0, details: String(quality.pairingGaps) },
      noUnauthorized: { passed: quality.unauthorized === 0, details: String(quality.unauthorized) },
      noControlErrors: { passed: quality.controlErrors === 0, details: String(quality.controlErrors) },
      ...artifacts,
    };
    return {
      id: scenarioId,
      kind: "quality",
      passed: Object.values(checks).every((check) => check.passed),
      durationMs: turn.durationMs,
      ttftMs: turn.ttftMs,
      usage: aggregateUsage(history),
      stages: turn.stages,
      routeSummary: turn.routeSummary,
      checks,
    };
  } catch (error) {
    return { id: scenarioId, kind: "quality", passed: false, error: sanitizeText(error) };
  } finally {
    await cleanupSession(api, session.id);
  }
}
interface EphemeralProvider {
  providerId: string;
  modelId: string;
}
async function createEphemeralProvider(api: ApiClient, name: string, apiUrl: string, modelName: string): Promise<EphemeralProvider> {
  const provider = await api.request<Json>("POST", "/providers", {
    name,
    apiKey: "guada-mvp-ephemeral-key",
    apiUrl,
    provider: "custom",
    protocol: "openai",
  });
  const providerId = String(provider.id || "");
  if (!providerId) throw new Error("创建临时供应商失败：响应缺少 id");
  await api.request("POST", "/models", {
    providerId,
    modelName,
    modelType: "text",
    name,
    config: {
      maxOutputTokens: 4096,
      outputCapabilities: ["text"],
      features: ["tools"],
      contextWindow: 32768,
      inputCapabilities: ["text"],
      temperature: 0.1,
      topP: 0.9,
      frequencyPenalty: 0,
    },
  });
  return { providerId, modelId: `${providerId}:${modelName}` };
}
async function deleteEphemeralProvider(api: ApiClient, provider: EphemeralProvider): Promise<void> {
  await api.request("DELETE", `/models/${encodeURIComponent(provider.modelId)}`).catch(() => undefined);
  await api.request("DELETE", `/providers/${encodeURIComponent(provider.providerId)}`).catch(() => undefined);
}
async function runCloudOfflineScenario(
  api: ApiClient,
  monitor: SessionEventMonitor,
  root: string,
  executor: ModelInfo,
  turnTimeoutMs: number,
): Promise<ScenarioResult> {
  const provider = await createEphemeralProvider(api, "MVP Cloud Offline", "https://guada-offline.invalid/v1", "offline-planner");
  const workspace = await createWorkspace(root, "cloud-offline");
  let session: Json | undefined;
  try {
    session = await createSession(api, workspace, "MVP cloud-offline", executor, {
      ...executor,
      id: provider.modelId,
      providerId: provider.providerId,
      providerType: "custom",
      modelName: "offline-planner",
      apiUrl: "https://guada-offline.invalid/v1",
      local: false,
      features: ["tools"],
    }, false);
    const turn = await runTurn(api, monitor, session.id, "修复 src/app.ts 的语法错误并说明修改。", turnTimeoutMs);
    const history = await fetchHistory(api, session.id);
    const { calls } = historyCalls(history);
    const realCalls = calls.filter((call) => !CONTROL_TOOLS.has(String(call.name || "")));
    const checks = {
      explicitFailure: { passed: Boolean(turn.error) || turn.finishReason === "error", details: turn.error || turn.finishReason },
      noExecutorFallback: { passed: !turn.stages.includes("executor"), details: turn.stages.join(" -> ") },
      noLocalToolExecution: { passed: realCalls.length === 0, details: String(realCalls.length) },
    };
    return {
      id: "cloud-offline",
      kind: "failure-injection",
      passed: Object.values(checks).every((check) => check.passed),
      durationMs: turn.durationMs,
      stages: turn.stages,
      routeSummary: turn.routeSummary,
      checks,
    };
  } catch (error) {
    return { id: "cloud-offline", kind: "failure-injection", passed: false, error: sanitizeText(error) };
  } finally {
    if (session?.id) await cleanupSession(api, session.id);
    await deleteEphemeralProvider(api, provider);
  }
}
async function startDelayedExecutor(delayMs: number): Promise<{ apiUrl: string; close: () => Promise<void> }> {
  const sockets = new Set<Socket>();
  const server = http.createServer((req, res) => {
    req.resume();
    if (req.method !== "POST" || !req.url?.includes("/chat/completions")) {
      res.writeHead(404).end();
      return;
    }
    const base = {
      id: "chatcmpl-guada-timeout",
      object: "chat.completion.chunk",
      created: Math.floor(Date.now() / 1000),
      model: "qwen2.5:7b",
    };
    const timer = setTimeout(() => {
      if (res.destroyed || res.writableEnded) return;
      res.writeHead(200, {
        "Content-Type": "text/event-stream",
        "Cache-Control": "no-cache",
        Connection: "close",
      });
      res.write(`data: ${JSON.stringify({ ...base, choices: [{ index: 0, delta: { tool_calls: [{ index: 0, id: "call_timeout", type: "function", function: { name: "read_file", arguments: JSON.stringify({ path: "src/app.ts" }) } }] }, finish_reason: null }] })}\n\n`);
      res.write(`data: ${JSON.stringify({ ...base, choices: [{ index: 0, delta: {}, finish_reason: "tool_calls" }] })}\n\n`);
      res.end("data: [DONE]\n\n");
    }, delayMs);
    res.on("close", () => clearTimeout(timer));
  });
  server.on("connection", (socket) => {
    sockets.add(socket);
    socket.on("close", () => sockets.delete(socket));
  });
  await new Promise<void>((resolve, reject) => {
    server.once("error", reject);
    server.listen(0, "127.0.0.1", resolve);
  });
  const address = server.address();
  if (!address || typeof address === "string") throw new Error("延迟执行器监听地址无效");
  return {
    apiUrl: `http://127.0.0.1:${address.port}/v1`,
    close: () => new Promise<void>((resolve) => {
      for (const socket of sockets) socket.destroy();
      server.close(() => resolve());
    }),
  };
}
async function runLocalTimeoutScenario(
  api: ApiClient,
  monitor: SessionEventMonitor,
  root: string,
  planner: ModelInfo,
  executor: ModelInfo,
  turnTimeoutMs: number,
): Promise<ScenarioResult> {
  const delayMs = parsePositiveInt(process.env.GUADA_MVP_TIMEOUT_DELAY_MS, 125_000);
  const delayed = await startDelayedExecutor(delayMs);
  const provider = await createEphemeralProvider(api, "MVP Delayed Local Executor", delayed.apiUrl, "qwen2.5:7b");
  const workspace = await createWorkspace(root, "local-timeout");
  let session: Json | undefined;
  try {
    const localExecutor: ModelInfo = {
      ...executor,
      id: provider.modelId,
      providerId: provider.providerId,
      providerType: "custom",
      modelName: "qwen2.5:7b",
      apiUrl: delayed.apiUrl,
      local: true,
      features: ["tools"],
    };
    session = await createSession(api, workspace, "MVP local-timeout", localExecutor, planner, false);
    const turn = await runTurn(api, monitor, session.id, "读取 src/app.ts 并逐步分析，不要省略任何细节。", Math.max(turnTimeoutMs, delayMs + 90_000));
    const timeoutStop = String(turn.routeSummary?.stopReason || "");
    const checks = {
      noError: { passed: !turn.error, details: turn.error ? sanitizeText(turn.error) : undefined },
      timeoutStop: { passed: ["executor_time_budget", "local_model_timeout"].includes(timeoutStop), details: timeoutStop },
      verifierReached: { passed: turn.stages.includes("verifier"), details: turn.stages.join(" -> ") },
      partialResult: { passed: turn.routeSummary?.result?.status === "partial", details: String(turn.routeSummary?.result?.status || "") },
    };
    return {
      id: "local-timeout",
      kind: "failure-injection",
      passed: Object.values(checks).every((check) => check.passed),
      durationMs: turn.durationMs,
      stages: turn.stages,
      routeSummary: turn.routeSummary,
      checks,
    };
  } catch (error) {
    return { id: "local-timeout", kind: "failure-injection", passed: false, error: sanitizeText(error) };
  } finally {
    if (session?.id) await cleanupSession(api, session.id);
    await deleteEphemeralProvider(api, provider);
    await delayed.close();
  }
}
async function runProtocolOnly(
  api: ApiClient, monitor: SessionEventMonitor, root: string, executor: ModelInfo, planner: ModelInfo | undefined, turnTimeoutMs: number,
): Promise<{ checks: Record<string, CheckResult>; scenarios: ScenarioResult[] }> {
  const checks: Record<string, CheckResult> = {};
  const scenarios: ScenarioResult[] = [];
  const workspace = await createWorkspace(root, "protocol");
  const session = await createSession(api, workspace, "MVP protocol lifecycle", executor, planner, true);
  try {
    const fromIndex = monitor.events.length;
    const started = await startTurn(api, session.id, "请读取 src/app.ts，然后写一份至少 300 行的详细分析报告到 out/long-report.md。");
    checks.chatStarted = { passed: started.started === true || started.queued === true };
    const start = await monitor.waitFor((event) => event.method === "stream/turn_start" && eventSessionId(event) === session.id, turnTimeoutMs, fromIndex);
    const turnId = String(start.payload?.turnId || "");
    checks.turnStarted = { passed: Boolean(turnId) };
    const reconnectFrom = monitor.events.length;
    await monitor.reconnect();
    const replayed = await monitor.waitFor((event) => event.method === "stream/turn_start" && eventSessionId(event) === session.id && event.payload?.turnId === turnId, 15_000, reconnectFrom);
    const running = await monitor.waitFor((event) => event.type === "stream_status_changed" && eventSessionId(event) === session.id && event.payload?.status === "running", 15_000, reconnectFrom);
    checks.sseReconnectCatchup = { passed: Boolean(replayed && running), details: "turn_start + running" };
    const stopped = await api.request<Json>("POST", `/chat/stream/${encodeURIComponent(session.id)}/stop`);
    checks.cancelAccepted = { passed: stopped.success === true, details: sanitizeText(stopped) };
    const end = await waitForTurnEnd(monitor, session.id, turnId, turnTimeoutMs, fromIndex);
    checks.turnFinished = { passed: Boolean(end.finishReason), details: end.finishReason };
    let status: Json = {};
    const deadline = Date.now() + 15_000;
    while (Date.now() <= deadline) {
      status = await api.request<Json>("GET", `/chat/stream/${encodeURIComponent(session.id)}/status`);
      if (status.isRunning === false) break;
      await sleep(100);
    }
    checks.streamStopped = { passed: status.isRunning === false };
    const history = await fetchHistory(api, session.id);
    const types = new Set(history.map((event) => event.type));
    checks.historyReplay = {
      passed: types.has("turn/start") && types.has("user/message") && types.has("turn/finish"),
      details: [...types].join(", "),
    };
    scenarios.push({
      id: "protocol-lifecycle",
      kind: "failure-injection",
      passed: Object.values(checks).every((check) => check.passed),
      durationMs: end.durationMs,
      ttftMs: end.ttftMs,
      usage: end.usage,
      stages: end.stages,
      routeSummary: end.routeSummary,
      checks,
    });
  } finally {
    await cleanupSession(api, session.id);
  }
  return { checks, scenarios };
}
function aggregateMetrics(scenarios: ScenarioResult[]): Json {
  const quality = scenarios.filter((scenario) => scenario.kind === "quality");
  const avg = (values: number[]): number | null => values.length
    ? values.reduce((sum, value) => sum + value, 0) / values.length
    : null;
  const usageTotals = quality.reduce((totals, scenario) => {
    const usage = scenario.usage || {};
    totals.promptTokens += Number(usage.promptTokens || 0);
    totals.completionTokens += Number(usage.completionTokens || 0);
    totals.totalTokens += Number(usage.totalTokens || 0);
    return totals;
  }, { promptTokens: 0, completionTokens: 0, totalTokens: 0 });
  const selectedChecks = quality.map((scenario) => scenario.checks?.toolSelection?.passed === true);
  const completedChecks = quality.map((scenario) => scenario.passed);
  const parameterRates = quality.map((scenario) => {
    const match = String(scenario.checks?.parameters?.details || "").match(/^(\d+)\/(\d+)$/);
    return match && Number(match[2]) > 0 ? Number(match[1]) / Number(match[2]) : 0;
  });
  return {
    qualityScenarioCount: quality.length,
    parameterLegalRate: avg(parameterRates),
    toolSelectionRate: avg(selectedChecks.map((value) => value ? 1 : 0)),
    taskCompletionRate: avg(completedChecks.map((value) => value ? 1 : 0)),
    missingToolCallRate: avg(quality.map((scenario) => scenario.checks?.toolSelection?.details === "" ? 1 : 0)),
    timeoutRate: 0,
    unauthorizedToolCalls: quality.reduce((sum, scenario) => sum + Number(scenario.checks?.noUnauthorized?.details || 0), 0),
    toolPairingGaps: quality.reduce((sum, scenario) => sum + Number(scenario.checks?.noPairingGaps?.details || 0), 0),
    controlProtocolErrors: quality.reduce((sum, scenario) => sum + Number(scenario.checks?.noControlErrors?.details || 0), 0),
    averageTtftMs: avg(quality.map((scenario) => scenario.ttftMs).filter((value): value is number => typeof value === "number")),
    averageDurationMs: avg(quality.map((scenario) => scenario.durationMs).filter((value): value is number => typeof value === "number")),
    ...usageTotals,
  };
}
async function writeReport(report: SmokeReport): Promise<void> {
  await fs.mkdir(path.dirname(report.reportPath), { recursive: true });
  await fs.writeFile(report.reportPath, `${JSON.stringify(report, null, 2)}\n`, "utf8");
}
async function main(): Promise<void> {
  const options = parseArgs();
  const runId = new Date().toISOString().replace(/[:.]/g, "-");
  const clientId = `dual-model-smoke-${runId}`;
  const token = process.env.GUADA_TOKEN || "";
  const api = new ApiClient(options.baseUrl, token, clientId);
  const monitor = new SessionEventMonitor(options.baseUrl, token, clientId);
  const tempBase = process.platform === "win32" && process.env.LOCALAPPDATA
    ? path.join(process.env.LOCALAPPDATA, "Temp")
    : os.tmpdir();
  const root = await fs.mkdtemp(path.join(tempBase, "guada-dual-model-mvp-"));
  const report: SmokeReport = {
    schemaVersion: 1,
    runId,
    startedAt: new Date().toISOString(),
    completedAt: "",
    mode: options.protocolOnly ? "protocol-only" : "real",
    status: "failed",
    passed: false,
    realMvpPassed: false,
    baseUrl: options.baseUrl,
    environment: hardwareSummary(),
    models: {},
    checks: {},
    scenarios: [],
    errors: [],
    reportPath: options.reportPath,
  };
  try {
    const authMode = await authenticate(api, token);
    monitor.setToken(api.getToken());
    report.checks.auth = { passed: true, details: authMode };
    await monitor.connect();
    report.checks.sseConnected = { passed: true };
    const models = await discoverModels(api);
    const { planner, executor } = chooseModels(models, options);
    report.models.executor = modelSummary(executor);
    if (planner) {
      report.models.planner = modelSummary(planner);
      report.models.verifier = modelSummary(planner);
    }
    report.checks.modelDiscovery = { passed: true, details: `${models.length} text models` };
    const preview = await api.request<Json>("POST", "/chat/model-route/preview", {
      content: "修改多个代码文件并修复测试，同时完成端到端验证。",
      modelId: planner?.id || executor.id,
    });
    report.checks.routePreview = {
      passed: options.protocolOnly ? typeof preview.enabled === "boolean" : preview.enabled === true,
      details: sanitizeText(preview.reason || ""),
    };
    if (options.protocolOnly) {
      const result = await runProtocolOnly(api, monitor, root, executor, planner, options.turnTimeoutMs);
      report.checks = { ...report.checks, ...result.checks };
      report.scenarios = result.scenarios;
      report.passed = Object.values(report.checks).every((check) => check.passed);
      report.status = report.passed ? "passed" : "failed";
      report.realMvpPassed = false;
    } else {
      if (!planner) {
        report.status = "blocked";
        report.errors.push("缺少云端 Planner/Verifier 模型；真实 MVP 未执行。");
      } else {
        report.scenarios.push(await runQualityScenario(
          api, monitor, root, planner, executor, "multi-file-modify",
          "请根据 src/app.ts 和 src/notes.ts 创建 out/multi-a.md 与 out/multi-b.txt。multi-a.md 第一行必须逐字为 GUADA_MULTI_A，multi-b.txt 第一行必须逐字为 GUADA_MULTI_B；其余内容依据这两个源文件生成。不要修改 src 目录。",
          ["write_file", "write", "py_file_write"],
          async (workspace) => ({
            artifactA: { passed: await fileContains(path.join(workspace, "out", "multi-a.md"), "GUADA_MULTI_A") },
            artifactB: { passed: await fileContains(path.join(workspace, "out", "multi-b.txt"), "GUADA_MULTI_B") },
          }),
          options.turnTimeoutMs,
        ));
        report.scenarios.push(await runQualityScenario(
          api, monitor, root, planner, executor, "troubleshoot",
          "修复 src/app.ts 中 broken 函数的语法错误，并创建 out/diagnosis.md，说明错误原因和修复结果，内容必须包含标记 GUADA_DIAGNOSIS。",
          ["replace_in_file", "edit", "py_file_replace"],
          async (workspace) => ({
            syntaxFixed: { passed: !(await fileContains(path.join(workspace, "src", "app.ts"), "return value + ;")) },
            diagnosis: { passed: await fileContains(path.join(workspace, "out", "diagnosis.md"), "GUADA_DIAGNOSIS") },
          }),
          options.turnTimeoutMs,
        ));
        report.scenarios.push(await runQualityScenario(
          api, monitor, root, planner, executor, "file-search",
          "在 logs/error.log 中检索 GUADA_NEEDLE_2026，并把命中文件路径写入 out/search.md，内容必须包含 GUADA_SEARCH_OK。",
          ["search_files", "grep", "py_search"],
          async (workspace) => ({
            searchArtifact: { passed: await fileContains(path.join(workspace, "out", "search.md"), "GUADA_SEARCH_OK") },
            pathEvidence: { passed: await fileContains(path.join(workspace, "out", "search.md"), "logs/error.log") },
          }),
          options.turnTimeoutMs,
        ));
        report.scenarios.push(await runCloudOfflineScenario(api, monitor, root, executor, options.turnTimeoutMs));
        if (options.includeTimeoutScenario) {
          report.scenarios.push(await runLocalTimeoutScenario(api, monitor, root, planner, executor, options.turnTimeoutMs));
        } else {
          report.scenarios.push({
            id: "local-timeout",
            kind: "failure-injection",
            passed: false,
            skipped: true,
            reason: "需要 --include-timeout-scenario；该场景会注入 120 秒本地执行超时。",
          });
        }
        report.metrics = aggregateMetrics(report.scenarios);
        const required = report.scenarios.filter((scenario) => !scenario.skipped);
        const quality = report.scenarios.filter((scenario) => scenario.kind === "quality");
        const metricsOk = report.metrics.parameterLegalRate >= 0.9 &&
          report.metrics.toolSelectionRate >= 0.8 &&
          report.metrics.taskCompletionRate >= 0.8 &&
          report.metrics.unauthorizedToolCalls === 0 &&
          report.metrics.toolPairingGaps === 0 &&
          report.metrics.controlProtocolErrors === 0;
        report.checks.realScenarios = { passed: required.length === 5 && required.every((scenario) => scenario.passed) };
        report.checks.qualityGate = { passed: quality.length === 3 && metricsOk, details: JSON.stringify(report.metrics) };
        report.passed = Object.values(report.checks).every((check) => check.passed);
        report.realMvpPassed = report.passed;
        report.status = report.passed ? "passed" : "failed";
      }
    }
  } catch (error) {
    report.errors.push(sanitizeText(error));
    report.status = "failed";
  } finally {
    await monitor.close();
    await fs.rm(root, { recursive: true, force: true });
    report.completedAt = new Date().toISOString();
    await writeReport(report);
  }
  console.log(JSON.stringify({
    status: report.status,
    passed: report.passed,
    realMvpPassed: report.realMvpPassed,
    mode: report.mode,
    reportPath: report.reportPath,
    errors: report.errors,
  }, null, 2));
  if (report.status === "blocked") process.exitCode = 2;
  else if (!report.passed) process.exitCode = 1;
}
main().catch((error) => {
  console.error(sanitizeText(error));
  process.exitCode = 1;
});
