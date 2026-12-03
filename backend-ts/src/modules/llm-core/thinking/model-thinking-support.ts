// Copyright (c) 2026 Building Blocks (kinethefeng). All rights reserved.
/**
 * 模型名级别的「思考字段」硬兜底（跨协议的最后一道防线）
 *
 * 背景：能不能思考由能力数据（thinkingEfforts 菜单）驱动，而能力数据来自
 * 目录 / 预设 / 实例覆盖三层合并——任一层误判，`thinkingEffort` 都会流到
 * 协议适配器，被拼成各家的思考字段：
 *   - openai 兼容 → 顶层 `reasoning_effort`（Ollama 的 /v1 会把它映射成 Think=true）
 *   - ollama 原生 → 顶层 `think`
 * 这些字段发给**确实不支持思考**的模型时，服务端直接 400：
 *   `LLM API Error: 400 - 400 "qwen2.5:7b" does not support thinking`
 *
 * 所以这里按模型名维护一份「已知不接受思考字段」的名单。命中后无论上层能力
 * 解析结果如何，都不发任何思考字段（档位置空、patch 丢弃、extraBody 清洗），
 * 宁可少一次思考，也不让整轮对话因 400 失败。
 *
 * 名单策略（保守）：只收录确认不支持的家族，未收录的模型维持原有能力解析。
 */

/** 已知不接受思考字段的模型家族（匹配小写、去命名空间后的模型名） */
const NON_THINKING_MODEL_PATTERNS: readonly RegExp[] = [
  // Qwen2 / Qwen2.5 全系（含 -coder / -vl / -math）：没有思考开关
  /^qwen-?2(?![0-9])/,
  // Llama / Gemma / Phi
  /^llama/,
  /^gemma/,
  /^phi-?\d/,
  // Mistral 系（magistral 为推理系，不在名单内）
  /^mistral/,
  /^mixtral/,
  /^pixtral/,
  /^codestral/,
  /^devstral/,
  // 中文开源
  /^yi-/,
  /^chatglm/,
  /^glm-?4/,
  /^internlm/,
  /^baichuan/,
  /^vicuna/,
  /^tinyllama/,
  // DeepSeek 非推理线
  /^deepseek-(?:coder|v2)/,
  // 向量模型
  /embed/,
];

/** 思考字段键名（顶层与 options / extraBody 内都按这套清理） */
const THINKING_WIRE_KEYS: ReadonlySet<string> = new Set([
  'think',
  'thinking',
  'reasoning',
  'reasoning_effort',
  'reasoning_content',
  'enable_thinking',
  'chat_template_kwargs',
  'chat_template_args',
]);

/** 需要一并检查内部键名的嵌套对象字段 */
const NESTED_CONTAINER_KEYS = ['options', 'extra_body', 'extraBody'] as const;

function normalizeModelName(modelName?: string): string {
  const lower = String(modelName ?? '').trim().toLowerCase();
  if (!lower) return '';
  // 聚合站/网关会返回 `vendor/model` 形式，只按裸名判断
  return lower.split('/').pop() || lower;
}

/**
 * 该模型是否「绝对不能携带思考字段」。
 *
 * true → 调用方必须把档位置空，并且不得下发 think / thinking /
 * reasoning / reasoning_effort / enable_thinking 等任何相关字段。
 */
export function modelRejectsThinkingFields(modelName?: string): boolean {
  const name = normalizeModelName(modelName);
  if (!name) return false;
  return NON_THINKING_MODEL_PATTERNS.some((re) => re.test(name));
}

function isThinkingKey(key: string): boolean {
  return THINKING_WIRE_KEYS.has(key.toLowerCase());
}

/**
 * 从请求体里剥掉思考字段（含 options / extraBody 等嵌套层），返回新对象。
 *
 * 仅用于命中黑名单的模型；正常模型不调用，避免误伤用户的思考配置。
 */
export function stripThinkingFields<T extends Record<string, any>>(body: T): T {
  if (!body || typeof body !== 'object' || Array.isArray(body)) return body;

  const out: Record<string, any> = { ...body };
  for (const key of Object.keys(out)) {
    if (isThinkingKey(key)) delete out[key];
  }

  for (const containerKey of NESTED_CONTAINER_KEYS) {
    const nested = out[containerKey];
    if (!nested || typeof nested !== 'object' || Array.isArray(nested)) continue;
    const cleaned = { ...(nested as Record<string, any>) };
    for (const key of Object.keys(cleaned)) {
      if (isThinkingKey(key)) delete cleaned[key];
    }
    out[containerKey] = cleaned;
  }

  return out as T;
}
