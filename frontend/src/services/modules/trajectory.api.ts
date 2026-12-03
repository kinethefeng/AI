/**
 * 模型调用轨迹 API（GET /sessions/:sessionId/trajectory）
 *
 * 台账 = 共享时间线（timeline）+ 调用卡（steps）。类型与后端
 * backend-ts/src/modules/trajectory/trajectory.types.ts 逐字段同构。
 */
import type { ApiContext } from "./api-context";
import type { ContentBlock } from "@/types/stream/content-block.types";
import type { ModelRouteCycleStage } from "@/types/model-route";

// ─── 与后端 DTO 同构的视图类型 ───

/** 时间线节点（后端 MessageNode IS-A Message + seq/turnId） */
export interface TrajectoryMessageNode {
  id: string;
  role: "user" | "assistant" | "tool" | "event";
  kind: string;
  source: Record<string, unknown>;
  metadata: Record<string, unknown> & {
    usage?: TrajectoryTokenUsage;
    finishReason?: string;
    [key: string]: unknown;
  };
  content: ContentBlock[];
  createdAt?: number;
  seq: number;
  turnId: string | null;
}

export interface TrajectoryTokenUsage {
  promptTokens: number;
  completionTokens: number;
  cachedTokens?: { read?: number; written?: number; missed?: number };
  totalTokens: number;
  reasoningTokens?: number;
}

export interface TrajectoryMediaOverlayEntry {
  messageId: string;
  blockIndex: number;
  placeholder: string;
}

export interface TrajectoryStepInput {
  fromSeq: number;
  toSeq: number;
  transient?: TrajectoryMessageNode[];
  fullInput?: TrajectoryMessageNode[];
}

export interface TrajectoryStepOutput {
  fromSeq: number;
  toSeq: number;
  assistantMessageId?: string;
}

export type TrajectoryStepStatus = "complete" | "error" | "unclosed";

export interface TrajectoryStepRouteDebug {
  schemaVersion: 1;
  modelRevision?: string;
  systemPrompt?: string;
  tools?: Array<{ name: string; description: string; parameters: Record<string, unknown> }>;
  plan?: Record<string, unknown>;
  result?: Record<string, unknown>;
  dataPrep?: {
    status: 'pending' | 'completed' | 'failed';
    artifacts?: Array<Record<string, unknown>>;
    cloudShare?: 'summary' | 'full';
    reason?: string;
  };
  toolCount?: number;
  hashes?: { prompt?: string; tools?: string; plan?: string; result?: string };
  truncated?: boolean;
}

export interface TrajectoryStepRoute {
  stage: ModelRouteCycleStage;
  cycle: number;
  intent: string;
  executorStep?: number;
  debug?: TrajectoryStepRouteDebug;
}

/** 一次模型调用的轨迹卡 */
export interface TrajectoryStepView {
  turnId: string | null;
  step: number;
  source: string;
  model?: string;
  provider?: string;
  route?: TrajectoryStepRoute;
  requestId: string;
  status: TrajectoryStepStatus;
  startedAt: number;
  completedAt: number | null;
  durationMs: number | null;
  usage?: TrajectoryTokenUsage;
  finishReason?: string;
  attemptIndex?: number;
  error?: { name: string; message: string };
  mediaOverlay?: TrajectoryMediaOverlayEntry[];
  startSeq: number;
  endSeq: number | null;
  input: TrajectoryStepInput;
  output: TrajectoryStepOutput;
}

/** envelope 载荷（请求侧快照） */
export interface TrajectoryEnvelope {
  reason: string;
  system?: string;
  tools?: Array<{ name: string; description: string; parameters: Record<string, unknown> }>;
  model?: string;
  provider?: string;
}

/** envelope 快照 + 落盘位置（SYSTEM 行按 seq 插进台账流） */
export interface TrajectoryEnvelopeSnapshot extends TrajectoryEnvelope {
  seq: number;
  time: number;
}

/**
 * 审计事件（日志全量一事件一行）：surface 消息带归一化节点（含已删除轮次），
 * envelope 载荷走 envelopes，step/start 的 transient/fullInput 走 steps[].input。
 */
export interface TrajectoryEventView {
  seq: number;
  time: number;
  type: string;
  node?: TrajectoryMessageNode;
  data?: Record<string, unknown>;
}

export interface TrajectoryView {
  envelope: TrajectoryEnvelope | null;
  /** 全部 envelope 快照（事件序；SYSTEM 行按 seq 插进台账流，变更行带 diff） */
  envelopes: TrajectoryEnvelopeSnapshot[];
  timeline: TrajectoryMessageNode[];
  steps: TrajectoryStepView[];
  /** 审计事件流：日志全量事件（含已删除轮次的 surface 消息与 turn/delete 标记） */
  events: TrajectoryEventView[];
  /** false = 会话创建于轨迹功能上线前（无 step 事件），不伪造空卡 */
  available: boolean;
  totalSteps: number;
}

export interface TrajectoryDebugSelection {
  turnId?: string;
  step?: number;
  requestId?: string;
}

export interface TrajectoryDebugExportOptions extends TrajectoryDebugSelection {
  includeContent?: boolean;
}

export interface TrajectoryDebugPackage {
  schemaVersion: 1;
  kind: "guada-trajectory-debug";
  generatedAt: string;
  sessionId: string;
  selection: TrajectoryDebugSelection;
  redaction: { secrets: true; paths: true; content: boolean };
  trajectory: TrajectoryView;
}

export interface TrajectoryRunRef extends TrajectoryDebugSelection {
  sessionId: string;
}

export interface TrajectoryComparableStep {
  stage: string;
  cycle: number;
  executorStep?: number;
  step: number;
  model?: string;
  provider?: string;
  status: TrajectoryStepStatus;
  finishReason?: string;
  durationMs: number | null;
  usage?: TrajectoryTokenUsage;
  error?: { name: string; message: string };
  toolNames: string[];
  promptHash?: string;
  toolsHash?: string;
  inputHash?: string;
  outputHash?: string;
}

export interface TrajectoryCompareDifference {
  field: string;
  left: unknown;
  right: unknown;
}

export interface TrajectoryCompareRow {
  key: string;
  stage: string;
  cycle: number;
  step: number;
  left?: TrajectoryComparableStep;
  right?: TrajectoryComparableStep;
  differences: TrajectoryCompareDifference[];
}

export interface TrajectoryRunComparison {
  schemaVersion: 1;
  generatedAt: string;
  left: TrajectoryRunRef;
  right: TrajectoryRunRef;
  rows: TrajectoryCompareRow[];
  summary: { added: number; removed: number; changed: number; unchanged: number };
}

// ─── API ───

export interface TrajectoryApi {
  /** 拉取会话轨迹（limit 截取最近 N 个调用卡，后端缺省 200） */
  fetchTrajectory(
    this: ApiContext,
    sessionId: string,
    options?: { limit?: number },
  ): Promise<TrajectoryView>;
  exportDebugPackage(
    this: ApiContext,
    sessionId: string,
    options?: TrajectoryDebugExportOptions,
  ): Promise<TrajectoryDebugPackage>;
  compareRuns(
    this: ApiContext,
    left: TrajectoryRunRef,
    right: TrajectoryRunRef,
  ): Promise<TrajectoryRunComparison>;
}

export const trajectoryApi: TrajectoryApi = {
  async fetchTrajectory(this: ApiContext, sessionId, options) {
    const query = options?.limit !== undefined ? `?limit=${options.limit}` : "";
    return await this._request<TrajectoryView>(`/sessions/${encodeURIComponent(sessionId)}/trajectory${query}`);
  },
  async exportDebugPackage(this: ApiContext, sessionId, options = {}) {
    return await this._request<TrajectoryDebugPackage>(
      `/sessions/${encodeURIComponent(sessionId)}/trajectory/debug-export`,
      { method: "POST", data: options },
    );
  },
  async compareRuns(this: ApiContext, left, right) {
    return await this._request<TrajectoryRunComparison>("/trajectory/compare", {
      method: "POST",
      data: { left, right },
    });
  },
};
