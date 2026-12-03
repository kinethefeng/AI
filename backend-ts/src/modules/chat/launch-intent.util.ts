// Copyright (c) 2026 Building Blocks (kinethefeng). All rights reserved.
/**
 * 启动意图「防抖」与降级提示（Level 2 兜底）
 *
 * 背景：Level 1 走 DirectLaunchService 的正则短路，稳定但只认「打开/启动 + 应用名」。
 * 模糊语义（“帮我开一下那个可以剪辑视频的软件”）交给本地/云端模型判断，模型应当调用
 * `py_app_launch`。但小模型常见两种翻车：
 *   1. 把闲聊也当启动意图（“你好” → 乱调工具）；
 *   2. 该调工具时反而回一段废话（“我无法直接打开软件，请你手动打开”）。
 *
 * 这里只处理第 2 种的兜底：判定「用户确实想启动软件」+「模型没调工具且回了拒绝式话术」时，
 * 在助手消息末尾追加一句可操作提示。**不改写模型原话、不伪造工具执行**，避免把不确定的
 * 模糊描述强行启动成错误应用（那个 >0.7 阈值语义仍由工具侧把关）。
 *
 * 第 1 种由工具描述（brick_registry / runner microPrompt）约束，不在这里用规则硬拦——
 * 拦错了会让“打开某文件”这类请求失去工具能力。
 */
import { randomUUID } from "crypto";
import type { ToolCallBlock } from "../../common/types/conversation.types";

/** 启动动词（覆盖“帮我开一下”这类口语） */
const LAUNCH_VERB_RE = /(打开|开启|启动|运行|唤起|调出|帮我开|给我开|开一下|开个)/;

/**
 * 非应用目标：文件 / 目录 / 具体路径。
 * 命中即判定「这不是启动应用」，交给文件类工具（读取、总结、写入）。
 */
const NON_APP_TARGET_RE = new RegExp(
  [
    // 带扩展名的具体文件（123.txt / report.docx / demo.mp4）
    String.raw`\.(?:txt|md|markdown|docx?|xlsx?|pptx?|pdf|csv|json|ya?ml|log|ini|zip|rar|7z|png|jpe?g|gif|webp|bmp|svg|mp3|wav|flac|mp4|avi|mkv|mov|py|js|ts|tsx|java|go|rs|c|cpp|h|html?|css|sql|sh|bat|ps1)\b`,
    // 文件/目录类名词与“桌面上的”这类定位
    String.raw`(文件|文件夹|目录|文档|表格|压缩包|路径|桌面上的|桌面的|下载里的|回收站)`,
  ].join("|"),
  "i",
);

/** 拒绝式话术：模型在说“我做不到/你自己来”（中英双语，小模型常中英混杂） */
const REFUSAL_RE = new RegExp(
  [
    String.raw`(?:无法|不能|没办法|没法|帮不了)(?:直接)?(?:帮你|为你)?(?:打开|启动|运行|操作)`,
    String.raw`不支持(?:打开|启动)`,
    String.raw`(?:没有|无)(?:权限|能力)(?:去)?(?:打开|启动|操作)`,
    String.raw`请(?:你|您)?(?:手动|自行)(?:打开|启动|点击)`,
    String.raw`无法(?:操作|访问)(?:你的?)?(?:电脑|设备|系统|桌面)`,
    String.raw`我只是(?:一个)?(?:AI|人工智能|语言模型)`,
    // 声称“工具里没有启动功能”（7B 模型最常见的假性能力缺失）
    String.raw`(?:没有|缺少|不具备)(?:直接)?(?:用于)?(?:启动|打开|运行)[^，。！？,.!?]{0,10}?(?:的)?(?:功能|工具|能力|权限)`,
    String.raw`(?:工具集|工具列表|能力集)(?:中|里|内)?(?:没有|不包含|未提供|缺少)`,
    // 英文推脱：I can't / I am unable to / please open it manually / as an AI …
    String.raw`(?:can'?t|cannot|can not|unable to|not able to)\s+(?:directly\s+)?(?:open|launch|run|start|execute)`,
    String.raw`(?:i'?m|i am)\s+(?:just\s+)?(?:an?\s+)?(?:ai|language model)`,
    String.raw`(?:as an ai|language model)[^。.!?]{0,40}(?:can'?t|cannot|unable)`,
    String.raw`please\s+(?:open|launch|run|start)\s+(?:it\s+)?(?:manually|yourself)`,
    String.raw`rather than\s+executing`,
    String.raw`instead of\s+executing`,
  ].join("|"),
  "i",
);

/**
 * 通用「能力否认」词 + 启动域词：两者同时出现即视为推脱。
 * 比逐句枚举更抗小模型的自由发挥（7B 每次措辞都不一样）。
 */
const DENIAL_RE =
  /(无法|不能|不可|没法|没办法|不支持|做不到|帮不了|cannot|can'?t|unable|not able)/i;
const LAUNCH_DOMAIN_RE =
  /(启动|打开|运行|唤起|调出|launch|open|run|start|execute|应用|程序|软件|客户端|application|program|software)/i;

/** 已经真的打开/启动了的表述：命中就不追加提示 */
const SUCCESS_RE = /(已(?:为你)?(?:启动|打开|运行)|已经(?:启动|打开|运行)|正在(?:启动|打开)|启动成功|成功打开|已在运行)/;

/**
 * 退化/失败输出（小模型工具调用失败后的残渣或失败报告）：出现即说明这轮没办成。
 * 例：`imonial <nil> <nil> [job_id] {"job_id": null}`、
 *     `'openshot' is not recognized as an internal or external command`、
 *     `the file VseEditor.exe is not found in the specified location`
 */
const DEGENERATE_RE =
  /(<nil>|\[\s*job_id\s*\]|is not recognized as|command not found|No such file or directory|(?:is|was) not found|could not be found|does not exist|failed to (?:start|launch|open|run|execute)|找不到|启动失败|打开失败|未能启动|无法找到)/i;

/** 追加给用户的降级提示 */
export const LAUNCH_HINT_TEXT =
  "提示：如果你想启动软件，直接对我说「打开XX」（例如「打开微信」）；描述得越具体，我匹配得越准。";

/** 从 userMessage（string 或 content blocks）里取出纯文本 */
export function userTextOf(userMessage: any): string {
  const content = userMessage?.content;
  if (typeof content === "string") return content;
  if (Array.isArray(content)) {
    return content
      .filter(
        (block: any) =>
          block && block.type === "text" && typeof block.text === "string",
      )
      .map((block: any) => block.text)
      .join("\n");
  }
  return "";
}

// ── 无意义输入拦截（1111 / ??? / 单字）──────────────────────────

/** 无意义输入的固定回执（不发给模型，直接落库返回） */
export const MEANINGLESS_INPUT_HINT =
  "请输入明确的操作指令，例如「打开微信」或「读取桌面文件」。";

/** 中文或连续两个以上字母：两者都没有说明这轮输入没有可执行语义 */
const MEANINGFUL_TEXT_RE = /[\u4e00-\u9fff]|[a-zA-Z]{2,}/;
const DIGITS_ONLY_RE = /^\d+$/;

/**
 * 判断用户输入是否「无意义」：1111、???、单个符号、纯数字。
 *
 * 这类输入发给模型只会换来一轮幻觉（甚至假死 JSON），必须在入口拦下。
 * 保守起见只拦「完全没有语义」的输入，任何含中文或单词的输入都放行。
 */
export function isMeaninglessInput(text?: string | null): boolean {
  const value = (text ?? "").trim();
  if (!value) return true;
  // 去掉空白/标点/符号后再看实质内容
  const core = value.replace(/[\s\p{P}\p{S}]/gu, "");
  if (core.length < 2) return true;
  if (DIGITS_ONLY_RE.test(core)) return true;
  return !MEANINGFUL_TEXT_RE.test(core);
}

// ── 「只吐 JSON 不调工具」拦截（空包弹）─────────────────────────

/** 纯文本工具调用的特征键：{"name": "...", "arguments": {...}} */
const FAKE_TOOL_CALL_JSON_RE =
  /["']?\s*(?:name|arguments|tool_calls?|tool_call_id)\s*["']?\s*[:：]/i;

/** 假工具 JSON 被丢弃后注入的纠正指令。 */
export const FAKE_TOOL_CALL_INSTRUCTION =
  "【系统指令】请使用标准的 Function Calling 格式调用工具，不要输出 JSON 文本。";

/** 重试预算耗尽后的可见占位，避免把空包 JSON 直接展示给用户。 */
export const EMPTY_OPERATION_TEXT = "执行完毕，但未产生有效操作。";

/** 本轮回复是否把工具调用写成了纯文本 JSON（真正的 tool-call 块不算） */
export function hasFakeToolCallJson(message: any): boolean {
  if (!message || !Array.isArray(message.content)) return false;
  if (message.content.some((block: any) => block?.type === "tool-call")) {
    return false;
  }
  const text = message.content
    .filter(
      (block: any) => block?.type === "text" && typeof block.text === "string",
    )
    .map((block: any) => block.text)
    .join("\n");
  if (!text.trim()) return false;
  // 必须像 JSON（含 { 或 [），避免把「文件名: a.txt」这类正常文本误伤
  return /[[{]/.test(text) && FAKE_TOOL_CALL_JSON_RE.test(text);
}

/** 抹掉假工具 JSON；若整条消息都被抹空，补一条不伪装成执行成功的占位。 */
export function blankFakeToolCallJson<M extends { content: any[] }>(message: M): M {
  const content = message.content
    .map((block) => {
      if (block?.type !== "text" || typeof block.text !== "string") return block;
      if (!/[[{]/.test(block.text) || !FAKE_TOOL_CALL_JSON_RE.test(block.text)) return block;
      return { ...block, text: "" };
    })
    .filter((block) => !(block?.type === "text" && String(block.text ?? "").length === 0));
  const hasText = content.some(
    (block) => block?.type === "text" && String(block.text ?? "").trim().length > 0,
  );
  if (!hasText) content.push({ type: "text", text: EMPTY_OPERATION_TEXT });
  return { ...message, content };
}

interface JsonCandidate {
  raw: string;
  value: unknown;
}

/** 提取文本中的完整 JSON 对象/数组，兼容 Markdown 代码块和前后说明文字。 */
function extractJsonCandidates(text: string): JsonCandidate[] {
  const candidates: JsonCandidate[] = [];
  for (let start = 0; start < text.length; start += 1) {
    const opening = text[start];
    if (opening !== "{" && opening !== "[") continue;
    let depth = 0;
    let inString = false;
    let escaped = false;
    for (let end = start; end < text.length; end += 1) {
      const char = text[end];
      if (inString) {
        if (escaped) escaped = false;
        else if (char === "\\") escaped = true;
        else if (char === '"') inString = false;
        continue;
      }
      if (char === '"') {
        inString = true;
        continue;
      }
      if (char === "{" || char === "[") depth += 1;
      if (char === "}" || char === "]") {
        depth -= 1;
        if (depth > 0) continue;
        const raw = text.slice(start, end + 1);
        try {
          candidates.push({ raw, value: JSON.parse(raw) });
          // 只保留顶层 JSON，避免把 function/arguments 的嵌套对象重复识别为第二次调用。
          start = end;
        } catch {
          // 普通文本里的花括号不是 JSON；继续扫描后续候选。
        }
        break;
      }
    }
  }
  return candidates;
}

function normalizeFakeToolCall(
  value: unknown,
  allowedTools: ReadonlySet<string>,
): { name: string; args: Record<string, unknown> } | null {
  let payload = value;
  if (payload && typeof payload === "object" && !Array.isArray(payload)) {
    const record = payload as Record<string, unknown>;
    if (Array.isArray(record.tool_calls)) payload = record.tool_calls;
    else if (Array.isArray(record.toolCalls)) payload = record.toolCalls;
  }
  if (Array.isArray(payload)) {
    if (payload.length !== 1) return null;
    payload = payload[0];
  }
  if (!payload || typeof payload !== "object" || Array.isArray(payload)) return null;
  const record = payload as Record<string, unknown>;
  const fn = record.function && typeof record.function === "object"
    ? record.function as Record<string, unknown>
    : undefined;
  const name = record.name ?? record.tool ?? fn?.name;
  if (typeof name !== "string" || !allowedTools.has(name)) return null;
  let args = record.arguments ?? record.input ?? fn?.arguments ?? {};
  if (typeof args === "string") {
    try {
      args = JSON.parse(args);
    } catch {
      return null;
    }
  }
  if (!args || typeof args !== "object" || Array.isArray(args)) return null;
  return { name, args: args as Record<string, unknown> };
}

/**
 * 把白名单内的单一假工具 JSON 恢复为真实 tool-call。
 * 仅做形状归一，不执行工具；后续仍由 Router 校验阶段权限、参数和审批。
 */
export function recoverFakeToolCallJson<M extends { content: any[] }>(
  message: M,
  allowedToolNames: readonly string[],
): { recovered: boolean; message: M } {
  if (!Array.isArray(message.content) || message.content.some((block) => block?.type === "tool-call")) {
    return { recovered: false, message };
  }
  const allowed = new Set(allowedToolNames);
  const recovered: Array<{
    name: string;
    args: Record<string, unknown>;
    blockIndex: number;
  }> = [];
  message.content.forEach((block, blockIndex) => {
    if (block?.type !== "text" || typeof block.text !== "string") return;
    for (const candidate of extractJsonCandidates(block.text)) {
      const call = normalizeFakeToolCall(candidate.value, allowed);
      if (call) recovered.push({ ...call, blockIndex });
    }
  });
  if (recovered.length !== 1) return { recovered: false, message };

  const selected = recovered[0];
  const content = message.content.filter((_, index) => index !== selected.blockIndex);
  const toolCall: ToolCallBlock = {
    type: "tool-call",
    toolCallId: `recovered_${randomUUID()}`,
    name: selected.name,
    arguments: JSON.stringify(selected.args),
  };
  content.push(toolCall);
  return { recovered: true, message: { ...message, content } };
}

/** 用户是否在“明确要求启动某个软件”（排除文件类目标与超长复杂任务） */
export function isAppLaunchIntent(text?: string | null): boolean {
  const value = (text ?? "").trim();
  if (!value) return false;
  // 超长输入通常是复合任务，不套用启动兜底（避免误导）
  if (value.length > 120) return false;
  if (!LAUNCH_VERB_RE.test(value)) return false;
  if (NON_APP_TARGET_RE.test(value)) return false;
  return true;
}

/**
 * 助手回复是否属于“没办成还讲了废话”。
 *
 * 判定顺序：已成功 → 不算；显式推脱话术 → 算；「否认词 + 启动域词」→ 算；
 * 工具失败残渣（`<nil>` 等）→ 算。
 */
export function looksLikeLaunchRefusal(reply?: string | null): boolean {
  const value = (reply ?? "").trim();
  if (!value) return false;
  if (SUCCESS_RE.test(value)) return false;
  if (REFUSAL_RE.test(value)) return true;
  if (DEGENERATE_RE.test(value)) return true;
  return DENIAL_RE.test(value) && LAUNCH_DOMAIN_RE.test(value);
}

/**
 * 按需给助手消息追加降级提示。
 *
 * 只在同时满足以下条件时改写：
 * - 本轮没有任何工具调用块（说明模型没试过 py_app_launch）；
 * - 用户输入是启动软件意图；
 * - 回复是拒绝式话术；
 * - 回复里还没有这句提示。
 */
export function withLaunchFallbackHint<M extends { content: any[] }>(
  message: M | null | undefined,
  userText?: string | null,
  options?: { launchToolInvoked?: boolean },
): M | null | undefined {
  if (!message || !Array.isArray(message.content)) return message;

  // 本轮已经真正调用过启动工具 → 不是“该调没调”的场景
  if (options?.launchToolInvoked) return message;

  // 本条消息本身带工具调用（中间迭代）→ 等最终回复再判
  if (message.content.some((block) => block?.type === "tool-call")) {
    return message;
  }

  if (!isAppLaunchIntent(userText)) return message;

  const textBlocks = message.content.filter(
    (block) => block?.type === "text" && typeof block.text === "string",
  );
  const replyText = textBlocks.map((block) => block.text).join("\n");
  if (!looksLikeLaunchRefusal(replyText)) return message;
  if (replyText.includes(LAUNCH_HINT_TEXT)) return message;

  // 追加到最后一段文本块，保持块结构与计时元数据不变
  const lastTextIndex = message.content
    .map((block) => block?.type)
    .lastIndexOf("text");
  if (lastTextIndex < 0) return message;

  const target = message.content[lastTextIndex];
  const original = String(target.text ?? "").trimEnd();
  message.content[lastTextIndex] = {
    ...target,
    text: `${original}\n\n${LAUNCH_HINT_TEXT}`,
  };
  return message;
}
