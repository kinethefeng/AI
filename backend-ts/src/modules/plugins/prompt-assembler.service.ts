import { Injectable, Logger } from "@nestjs/common";
import * as crypto from "crypto";
import { PluginRegistry } from "./registry/plugin-registry";
import { isVisibleToAgent } from "./utils/agent-visibility";
import type { ToolDefinition } from "../tools/interfaces/tool-provider.interface";
import {
  AssembledPromptSection,
  PluginContext,
  PromptAssembly,
  PromptProfile,
  PromptSectionDef,
  ResolvedPluginInfo,
} from "./types/plugin.types";

export interface AssemblePromptInput {
  /** 会话/智能体自带 systemPrompt */
  basePrompt: string;
  resolvedPlugins: ResolvedPluginInfo[];
  context: PluginContext;
  /**
   * 是否允许插件改写/删除内置段（由插件设置显式开启）。
   * 默认 false：transform 若删掉 builtin.* 会被整体忽略。
   */
  allowBuiltinRewrite?: boolean;
}

/**
 * 全局硬性约束（builtin.local-guard，order 1）：
 *
 * 与任何插件/智能体配置无关，永远排在 agent-system 之后。
 * 本地 7B 模型经常在「打开记事本」时去调用 remote_transfer / run_command，
 * 这里用一句不可协商的定位把能力面钉死在本机 Windows。
 */
export const LOCAL_ASSISTANT_GUARD =
  "你是本地 Windows 电脑的操作助手，禁止调用任何与远程服务器、SSH、Docker 相关的工具。" +
  "处理文件请只用 py_file_read / py_file_write。";

export const PROMPT_SCHEMA_VERSION = 2;

/** 本地小模型只保留工具契约与强输出约束，不注入角色扮演和工具实现细节。 */
export const LOCAL_EXECUTOR_PROMPT = `你是工具执行器。根据用户意图调用工具。
必须且只能使用 Function Calling 格式；禁止自然语言、Markdown 和伪 JSON。
只能调用本次提供的工具；参数必须符合 schema，不得猜测。
如果工具列表包含 finish_execution，完成或无法继续时必须调用它。`;

/** 本地数据准备器：只选择预定义清洗操作，并控制云端数据边界。 */
export const LOCAL_DATA_PREPARER_PROMPT = `你是本地数据准备器。根据用户意图调用工具。
必须且只能使用 Function Calling 格式；禁止自然语言、Markdown 和伪 JSON。
默认调用 py_data_prepare 时 share_full=false，只发送结构、清洗报告、统计特征和限量样本。
只有用户明确选择“完整清洗文件上云”时才设置 share_full=true；不确定时先调用 ask_user。
ask_user 必须提供“仅摘要（推荐）”和“完整清洗文件上云”两个选项。
不得生成或执行任意 Python；清洗成功后调用 finish_execution，失败时明确提交失败。`;

/** 云端 Planner：复杂规划、依赖与失败分支。 */
export const CLOUD_PLANNER_PROMPT = `你是规划器。只读调研，不执行写操作。
分析目标、依赖关系、数据流和失败分支，再调用 submit_execution_plan。
步骤必须单工具、可执行、可验证；不得猜测路径或把未验证结论写成事实。
涉及精确替换时，必须先读取真实原文。
涉及 Word/Excel/表格时只使用本地 data-prep 的 cloudContent；默认它是结构、清洗报告、特征和限量样本。
禁止要求或读取未清洗原始数据行；只有 cloudContent.mode=full 才表示用户已授权完整清洗结果。`;

/** 云端 Verifier：无工具，只返回紧凑的合规判断。 */
export const CLOUD_VERIFIER_PROMPT = `你是验证器。只判断用户诉求是否被最终结果满足，不调用任何工具。
必须只返回 JSON：{"pass":true,"reason":"..."}；不得输出 Markdown 或其他内容。`;

const PROFILE_PROMPTS: Record<PromptProfile, string> = {
  "local-data-preparer": LOCAL_DATA_PREPARER_PROMPT,
  "local-executor": LOCAL_EXECUTOR_PROMPT,
  "cloud-planner": CLOUD_PLANNER_PROMPT,
  "cloud-verifier": CLOUD_VERIFIER_PROMPT,
  "cloud-general": "",
};

/**
 * 系统提示词装配器
 *
 * 段顺序：
 *   1. builtin.agent-system（order 0）
 *   2. builtin.local-guard（order 1，全局硬性约束）
 *   3. 提示词段（含 `registerPrompt` 折算出的 `${pluginId}.prompt.N`），按 order → name
 *   4. 工具包级提示词（`toolkit.registerPrompt` + loadMode=eager），排在 5000+
 *
 * 装配后按 order 串行执行 registerPromptTransform。
 */
@Injectable()
export class PromptAssembler {
  private readonly logger = new Logger(PromptAssembler.name);

  /** 兼容入口：普通云端对话继续使用完整业务约束。 */
  async assemble(input: AssemblePromptInput): Promise<PromptAssembly> {
    return this.assembleForProfile({ ...input, profile: "cloud-general" });
  }

  /**
   * 按模型角色装配 System Prompt。
   * 本地执行器只接收静态工具契约；云端角色才附加业务约束和插件说明。
   */
  async assembleForProfile(
    input: AssemblePromptInput & { profile: PromptProfile },
  ): Promise<PromptAssembly> {
    if (input.profile === "local-executor" || input.profile === "local-data-preparer") {
      const text = input.profile === "local-data-preparer"
        ? LOCAL_DATA_PREPARER_PROMPT
        : LOCAL_EXECUTOR_PROMPT;
      return this.buildAssembly(input.profile, [
        { name: `builtin.${input.profile}`, order: 0, text },
      ]);
    }
    if (input.profile === "cloud-verifier") {
      return this.buildAssembly(input.profile, [
        { name: "builtin.cloud-verifier", order: 0, text: CLOUD_VERIFIER_PROMPT },
      ]);
    }

    const sections: AssembledPromptSection[] = [];
    const profileText = PROFILE_PROMPTS[input.profile].trim();
    if (profileText) {
      sections.push({ name: "builtin.prompt-profile", order: 0, text: profileText });
    }
    const base = (input.basePrompt || "").trim();
    if (base) {
      sections.push({ name: "builtin.agent-system", order: 1, text: base });
    }
    sections.push({
      name: "builtin.local-guard",
      order: 2,
      text: LOCAL_ASSISTANT_GUARD,
    });

    for (const rp of input.resolvedPlugins) {
      if (!rp.enabled) continue;
      const defs = PluginRegistry.getPromptSections(rp.plugin.id);
      if (defs.length === 0) continue;

      const kitModes = new Map<string, { enabled: boolean; loadMode: string }>(
        (rp.enabledToolKits || []).map((kit) => [
          kit.id,
          { enabled: kit.enabled !== false, loadMode: String(kit.loadMode || "eager") },
        ]),
      );

      for (const def of defs) {
        if (def.toolkitId) {
          const kit = kitModes.get(def.toolkitId);
          if (!kit || !kit.enabled || kit.loadMode !== "eager") continue;
        }
        if (!scopeMatches(def, input.context)) continue;
        if (
          !isVisibleToAgent(
            def.visibleTo,
            rp.plugin.id,
            input.context.session?.agentId ?? null,
          )
        ) {
          continue;
        }
        const text = await this.resolveText(def, input.context);
        if (!text) continue;
        sections.push({
          name: def.name,
          order: def.order ?? 1000,
          text,
          pluginId: rp.plugin.id,
          complete: def.complete,
        });
      }
    }

    sections.sort((a, b) => a.order - b.order || a.name.localeCompare(b.name));
    let assembly = this.buildAssembly(input.profile, sections);

    const transforms = [];
    for (const rp of input.resolvedPlugins) {
      if (!rp.enabled) continue;
      for (const t of PluginRegistry.getPromptTransforms(rp.plugin.id)) {
        transforms.push({ pluginId: rp.plugin.id, ...t });
      }
    }
    transforms.sort((a, b) => (a.order ?? 0) - (b.order ?? 0));

    for (const t of transforms) {
      try {
        const next = await t.transform(
          { ...assembly, sections: assembly.sections.slice() },
          input.context,
        );
        if (!next || !Array.isArray(next.sections)) continue;
        if (!input.allowBuiltinRewrite && !hasBuiltin(next.sections)) {
          this.logger.warn(
            `prompt transform ${t.pluginId}/${t.id} removed builtin sections; ignored`,
          );
          continue;
        }
        assembly = this.buildAssembly(
          input.profile,
          next.sections,
          typeof next.systemText === "string"
            ? next.systemText
            : joinSections(next.sections),
        );
      } catch (err: any) {
        this.logger.warn(
          `prompt transform ${t.pluginId}/${t.id} failed: ${err?.message ?? err}`,
        );
      }
    }

    return assembly;
  }

  private buildAssembly(
    profile: PromptProfile,
    sections: AssembledPromptSection[],
    systemText = joinSections(sections),
  ): PromptAssembly {
    return {
      profile,
      sections,
      systemText,
      cacheKey: stablePromptCacheKey(profile, systemText),
    };
  }

  private async resolveText(
    def: PromptSectionDef,
    context: PluginContext,
  ): Promise<string> {
    try {
      const raw =
        typeof def.text === "function" ? await def.text(context) : def.text;
      return String(raw || "").trim();
    } catch (err: any) {
      this.logger.warn(
        `prompt section ${def.name} failed: ${err?.message ?? err}`,
      );
      return "";
    }
  }
}

export function stablePromptCacheKey(profile: PromptProfile, systemText: string): string {
  return crypto
    .createHash("sha256")
    .update(JSON.stringify([PROMPT_SCHEMA_VERSION, profile, systemText]))
    .digest("hex");
}

/** 递归稳定对象键；数组顺序保留，确保工具与 required/enum 的语义顺序不漂移。 */
function canonicalizeJson(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(canonicalizeJson);
  if (value && typeof value === "object") {
    const source = value as Record<string, unknown>;
    const out: Record<string, unknown> = {};
    for (const key of Object.keys(source).sort()) {
      out[key] = canonicalizeJson(source[key]);
    }
    return out;
  }
  return value;
}

/** 生成实际出站的稳定工具视图：丢弃本地元数据，并固定 Schema 对象键顺序。 */
export function stableToolDefinitions(
  tools: readonly ToolDefinition[] = [],
): ToolDefinition[] {
  return tools.map((tool) =>
    canonicalizeJson({
      name: tool.name,
      description: tool.description,
      ...(tool.parameters ? { parameters: tool.parameters } : {}),
    }) as ToolDefinition,
  );
}

export function stableToolSchemaHash(
  tools: readonly ToolDefinition[] = [],
): string {
  return crypto
    .createHash("sha256")
    .update(JSON.stringify([PROMPT_SCHEMA_VERSION, stableToolDefinitions(tools)]))
    .digest("hex");
}

/** 请求级前缀键：角色 + Prompt + 稳定工具 Schema；消息历史和动态参数不参与。 */
export function stableRequestCacheKey(
  profile: PromptProfile,
  systemText: string,
  toolSchemaHash: string,
): string {
  return crypto
    .createHash("sha256")
    .update(JSON.stringify([PROMPT_SCHEMA_VERSION, profile, systemText, toolSchemaHash]))
    .digest("hex");
}

function joinSections(sections: AssembledPromptSection[]): string {
  return sections
    .map((s) => s.text)
    .filter(Boolean)
    .join("\n\n");
}

function hasBuiltin(sections: AssembledPromptSection[]): boolean {
  return sections.some((s) => String(s?.name || "").startsWith("builtin."));
}

function scopeMatches(def: PromptSectionDef, context: PluginContext): boolean {
  const scope = def.scope || "global";
  if (scope === "global") return true;
  if (scope === "agent") return Boolean(context.session?.agentId);
  if (scope === "session") return Boolean(context.session?.sessionId);
  return true;
}
