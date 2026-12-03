// Copyright (c) 2026 Building Blocks (kinethefeng). All rights reserved.
import { Injectable } from "@nestjs/common";
import type { ISessionContext } from "./session-context";
import type { FileRef } from "../../common/types/conversation.types";
import { resolveRefPhysicalPath } from "../llm-core/utils/attachment.util";
import type { ModelConfig } from "./session-context";
import type { ModelRouteRuntime } from "./model-route.types";
import type { ResolvedPluginInfo } from "../plugins/types/plugin.types";
import type { DirectLaunchAction, DirectLaunchResult } from "./direct-launch.service";
import { DirectLaunchService } from "./direct-launch.service";
import {
  classifyComplexCodeIntent,
  isLocalModelProvider,
  isSimpleInteraction,
} from "./model-route-intent.util";
import {
  hasLocalToolIntent,
  narrowResolvedPluginsForDataPrep,
  narrowResolvedPluginsForLocalTurn,
} from "../tools/tool-subset.util";

export type TurnRoute =
  | { kind: "direct"; action: DirectLaunchAction; reason: string }
  | {
      kind: "local";
      runtime: ModelRouteRuntime;
      resolvedPlugins: ResolvedPluginInfo[];
      reason: string;
    }
  | {
      kind: "data";
      runtime: ModelRouteRuntime;
      resolvedPlugins: ResolvedPluginInfo[];
      sourcePaths: string[];
      reason: string;
    }
  | { kind: "complex"; reason: string }
  | { kind: "single"; reason: string }
  | { kind: "unavailable"; reason: string };

const SUPPORTED_DATA_FILE_RE = /\.(?:docx|xlsx|csv|tsv)(?:$|[?#])/i;
const DATA_PREP_ACTION_RE = /(清洗|整理|去重|规范化|补缺|缺失|空值|重复|分析|统计|汇总|对比|报告|处理)/;
const DATA_FORMAT_RE = /(word|docx|excel|xlsx|csv|tsv|表格)/i;

export function isDataPreparationIntent(userText: string, files: readonly FileRef[] = []): boolean {
  const text = String(userText ?? "").trim();
  const hasSupportedFile = files.some((file) => {
    const candidate = `${file?.name || ""} ${file?.url || ""} ${file?.fileExtension || ""}`;
    return SUPPORTED_DATA_FILE_RE.test(candidate);
  });
  return DATA_PREP_ACTION_RE.test(text) && (DATA_FORMAT_RE.test(text) || hasSupportedFile);
}

export interface TurnRouteInput {
  userText: string;
  files?: FileRef[];
  resolvedPlugins: ResolvedPluginInfo[];
  sessionContext?: ISessionContext;
  /** AgentEngine 已收到用户消息，禁止再次走会独立落库的直启分支。 */
  allowDirect?: boolean;
}

@Injectable()
export class TurnOrchestrator {
  constructor(private readonly directLaunch: DirectLaunchService) {}

  /** 正则与本地意图规则并发分类；两者都无副作用，最终只返回一个胜者。 */
  async decide(input: TurnRouteInput): Promise<TurnRoute> {
    const [direct, fallback] = await Promise.all([
      Promise.resolve(
        input.allowDirect === false
          ? null
          : this.directLaunch.matchDirectLaunch(input.userText),
      ),
      Promise.resolve(this.classifyNonDirect(input)),
    ]);
    return direct
      ? { kind: "direct", action: direct, reason: "正则直启命中。" }
      : fallback;
  }

  /** 直启唯一执行入口；路由分类完成后才允许调用。 */
  executeDirect(
    action: DirectLaunchAction,
    params: { sessionId: string; content?: string; source?: Record<string, unknown> },
  ): Promise<DirectLaunchResult | null> {
    return this.directLaunch.executeDirectLaunch(action, params);
  }

  private classifyNonDirect(input: TurnRouteInput): TurnRoute {
    if (isDataPreparationIntent(input.userText, input.files)) {
      return this.classifyDataPreparation(input);
    }

    const complex = classifyComplexCodeIntent(input.userText);
    if (complex.matched) return { kind: "complex", reason: complex.reason };

    if (!isSimpleInteraction(input.userText) || !hasLocalToolIntent(input.userText)) {
      return { kind: "single", reason: "普通对话保持单模型链路。" };
    }

    const configured = input.sessionContext?.getModelRouting?.();
    const current = input.sessionContext?.getModelConfig?.();
    const executor = this.resolveLocalExecutor(configured?.executor, current);
    if (!executor) {
      return {
        kind: "unavailable",
        reason: "简单任务需要本地执行模型，但当前未配置可用的本地工具模型；不会静默改调云端大模型。",
      };
    }

    const resolvedPlugins = narrowResolvedPluginsForLocalTurn(
      input.resolvedPlugins,
      input.userText,
      input.sessionContext?.getSettings?.("sceneMode"),
    );
    if (!resolvedPlugins.some((plugin) => plugin.enabledTools.length > 0)) {
      return {
        kind: "unavailable",
        reason: "当前没有与简单任务匹配的本地工具，未执行任何操作。",
      };
    }

    return {
      kind: "local",
      reason: "本地 Executor 负责意图落地与 Tool Call，最多使用 3 个工具。",
      resolvedPlugins,
      runtime: {
        mode: "on",
        plannerModelId: configured?.plannerModelId,
        executorModelId: executor.id,
        maxExecutorSteps: Math.min(3, configured?.maxExecutorSteps ?? 3),
        executor,
      },
    };
  }

  private classifyDataPreparation(input: TurnRouteInput): TurnRoute {
    const configured = input.sessionContext?.getModelRouting?.();
    const current = input.sessionContext?.getModelConfig?.();
    const executor = this.resolveLocalExecutor(configured?.executor, current);
    const planner = configured?.planner;
    if (!executor || !planner) {
      return {
        kind: "unavailable",
        reason: "数据清洗与云端协作需要同时配置云端 Planner 和本地 Executor；当前未满足，未上传或读取原始文件。",
      };
    }
    if (isLocalModelProvider(planner.provider)) {
      return {
        kind: "unavailable",
        reason: "数据清洗后的云端 Planner 必须是云端模型；当前配置不满足。",
      };
    }
    if (
      executor.config.features?.includes("tools") !== true ||
      planner.config.features?.includes("tools") !== true
    ) {
      return {
        kind: "unavailable",
        reason: "数据清洗链路要求本地 Executor 与云端 Planner 都支持工具调用。",
      };
    }
    const resolvedPlugins = narrowResolvedPluginsForDataPrep(
      input.resolvedPlugins,
      input.sessionContext?.getSettings?.("sceneMode"),
    );
    if (!resolvedPlugins.some((plugin) => plugin.enabledTools.length > 0)) {
      return {
        kind: "unavailable",
        reason: "当前没有可用的本地数据清洗工具，未进入云端链路。",
      };
    }
    const workspaceDir = input.sessionContext?.getWorkspacePath?.();
    const sourcePaths = (input.files || [])
      .map((file) => resolveRefPhysicalPath(file, { workspaceDir }))
      .filter((value): value is string => !!value);
    return {
      kind: "data",
      reason: "Office/表格任务先本地清洗，再把 cloudContent 交给云端 Planner。",
      resolvedPlugins,
      sourcePaths,
      runtime: {
        mode: "on",
        plannerModelId: planner.id,
        executorModelId: executor.id,
        maxExecutorSteps: Math.max(1, configured?.maxExecutorSteps ?? 4),
        planner,
        executor,
      },
    };
  }

  private resolveLocalExecutor(
    configured: ModelConfig | undefined,
    current: ModelConfig | undefined,
  ): ModelConfig | undefined {
    if (
      configured &&
      isLocalModelProvider(configured.provider) &&
      configured.config.features?.includes("tools")
    ) {
      return configured;
    }
    if (
      current &&
      isLocalModelProvider(current.provider) &&
      current.config.features?.includes("tools")
    ) {
      return current;
    }
    return undefined;
  }
}
