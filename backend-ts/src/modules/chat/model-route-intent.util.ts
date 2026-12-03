// Copyright (c) 2026 Building Blocks (kinethefeng). All rights reserved.
import type { Message } from "../../common/types/conversation.types";
import type { ModelRouteIntent } from "./model-route.types";

const CODE_ACTION_RE =
  /(修改|实现|重构|修复|开发|编写|优化|调试|排查|新增|迁移|升级|部署|加一个|加个)/;
const CODE_TARGET_RE =
  /(代码|项目|函数|接口|测试|报错|bug|源码|模块|组件|脚本|程序|仓库|commit|branch|typescript|javascript|python|java|前端|后端|数据库)/i;
const COMPLEXITY_RE =
  /(并且|然后|同时|多个|整套|完整|端到端|集成|性能|安全|自动化|工作流|流程|并补|并实现|并修复)/;
const COMPLEX_TASK_RE =
  /(多表|跨表|多个文件|跨文件|多文件|数据分析|对比分析|关联分析|汇总分析|统计报表|销售分析|经营分析|异常分析|生成报告|制定方案|实施方案)/i;
const DATA_ANALYSIS_RE =
  /(?:分析|统计|汇总|对比).{0,12}(?:数据|表格|Excel|csv|销售|经营)|(?:数据|表格|Excel|csv|销售|经营).{0,12}(?:分析|统计|汇总|对比|报告)/i;

/** 复杂代码与数据任务统一走云端 Planner；规则可解释，不调用额外模型。 */
export function classifyComplexCodeIntent(input: string): ModelRouteIntent {
  const text = String(input ?? "").trim();
  if (!text) {
    return { matched: false, reason: "当前还没有任务内容，保持单模型模式。" };
  }

  const action = CODE_ACTION_RE.test(text);
  const target = CODE_TARGET_RE.test(text);
  const complex = COMPLEXITY_RE.test(text) || text.length >= 24;
  if ((action && target && complex) || COMPLEX_TASK_RE.test(text) || DATA_ANALYSIS_RE.test(text)) {
    return {
      matched: true,
      reason: "意图识别：检测到复杂代码或多文件/多表任务，已进入云端规划与本地执行链路。",
    };
  }

  return {
    matched: false,
    reason: "当前任务未命中复杂代码开发意图，保持单模型模式。",
  };
}

const FULL_CONTEXT_INTENT_RE =
  /(然后|并且|同时|多个|多表|跨表|多文件|跨文件|分析|对比|总结|归纳|统计|生成|编写|开发|实现|重构|修复|优化|调试|排查|迁移|部署|代码|项目|函数|接口|测试|源码|模块|组件|脚本|仓库|数据库|工作流|自动化|端到端|完整|整套)/i;

/** 简单交互才使用滑动窗口；复杂任务继续走完整上下文。 */
export function isSimpleInteraction(input: string): boolean {
  const text = String(input ?? "").trim();
  if (!text || text.length > 160) return false;
  return !FULL_CONTEXT_INTENT_RE.test(text) && !classifyComplexCodeIntent(text).matched;
}

export const LIGHTWEIGHT_TURN_LIMIT = 3;
export const LIGHTWEIGHT_TOOL_RESULT_MAX_CHARS = 1200;
export const LIGHTWEIGHT_TOOL_ARGS_MAX_CHARS = 1000;

/** 真实用户回合边界；插件注入的隐藏 user 消息不算新轮次。 */
export function isRealUserMessage(message: Message): boolean {
  return message.role === "user" && message.source?.kind === "user";
}

/** 只保留最近 N 个真实用户回合；没有回合边界时退回有限消息窗口。 */
export function selectRecentUserTurns(
  history: readonly Message[],
  maxTurns: number = LIGHTWEIGHT_TURN_LIMIT,
): Message[] {
  const all = [...history];
  const userIndexes: number[] = [];
  for (let index = 0; index < all.length; index += 1) {
    if (isRealUserMessage(all[index])) userIndexes.push(index);
  }
  if (userIndexes.length === 0) return all.slice(-Math.max(4, maxTurns * 4));
  if (userIndexes.length <= maxTurns) return all;
  return all.slice(userIndexes[userIndexes.length - maxTurns]);
}

/** 长工具结果只保留首尾证据，避免整张表/整份文件反复进入模型请求。 */
export function summarizeToolResultContent(
  content: string,
  maxChars: number = LIGHTWEIGHT_TOOL_RESULT_MAX_CHARS,
): string {
  if (content.length <= maxChars) return content;
  const headChars = Math.floor(maxChars * 0.75);
  const tailChars = Math.max(0, maxChars - headChars - 100);
  const lineCount = content.split("\n").length;
  return `${content.slice(0, headChars)}\n...[已裁剪：原文 ${content.length} 字符/${lineCount} 行，仅保留首尾]...\n${content.slice(-tailChars)}`;
}

/** 历史工具参数也可能包含整份写入内容；投影成可读摘要而非再次发送全文。 */
export function summarizeToolCallArguments(raw: string): string {
  if (raw.length <= LIGHTWEIGHT_TOOL_ARGS_MAX_CHARS) return raw;
  return JSON.stringify({
    summary: `历史工具参数已裁剪，原文 ${raw.length} 字符`,
    preview: raw.slice(0, LIGHTWEIGHT_TOOL_ARGS_MAX_CHARS - 120),
  });
}

/** 简单任务请求投影：最近 3 轮 + 长工具记录裁剪 + 不支持的图片占位。 */
export function projectLightweightHistory(
  history: readonly Message[],
  supportsImage: boolean,
): Message[] {
  return selectRecentUserTurns(history).map((message) => ({
    ...message,
    content: message.content
      .filter((block) => block.type !== "reasoning")
      .map((block) => {
        if (block.type === "tool-result") {
          return { ...block, content: summarizeToolResultContent(String(block.content || "")) };
        }
        if (block.type === "tool-call") {
          return { ...block, arguments: summarizeToolCallArguments(String(block.arguments || "")) };
        }
        if (block.type === "image" && !supportsImage) {
          return { type: "text" as const, text: "[图片已省略：当前模型不支持图片输入]" };
        }
        return block;
      }),
  })).filter((message) => message.content.length > 0);
}

/** 与 AgentEngine 的本地超时判定保持同一语义。 */
export function isLocalModelProvider(
  provider?: { type?: string; apiUrl?: string } | null,
): boolean {
  if (!provider) return false;
  const type = String(provider.type ?? "").toLowerCase();
  if (type.includes("ollama")) return true;
  const url = String(provider.apiUrl ?? "").toLowerCase();
  return /(^|\/\/)(127\.0\.0\.1|localhost|0\.0\.0\.0)(:|\/|$)/.test(url);
}
