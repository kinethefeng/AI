/** 双模型协作的前端共享协议（与 backend model-route.types.ts 同构）。 */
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

export interface ModelRouteStepRecord {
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
  steps?: ModelRouteStepRecord[];
}

export interface ModelRoutePreview {
  enabled: boolean;
  reason: string;
  intent: "complex_code" | "data_prepare" | "none";
  plannerModelId?: string;
  executorModelId?: string;
  maxExecutorSteps: number;
}
