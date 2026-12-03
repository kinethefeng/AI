// Copyright (c) 2026 Building Blocks (kinethefeng). All rights reserved.
/**
 * 工具子集（Tool Subsetting）：按「场景模式 + 当轮意图」动态收窄工具面。
 *
 * 背景：本地 7B 模型一次看到 30+ 个工具会严重选择困难。最典型的翻车：
 * 用户说「打开剪映」，它找不到应用，就抓 `run_command` 去 `start VseEditor.exe`，
 * 报一堆「is not found」。给再多提示词都不如**让它看不到这条歪路**。
 *
 * 两层收窄（都在组装 LLM 请求时逐次执行，不落库）：
 * 1. 场景模式（session.settings.sceneMode，缺省 daily）：
 *    - daily / analysis：只下发 core + system + file 分组
 *    - dev：额外下发 dev（命令/作业）+ ui（Windows UI 自动化）
 * 2. 当轮意图：用户这轮明确在「打开某个软件」时，只留启动链路工具，
 *    其余（含 dev 与 file 的写操作）本轮一律不下发。
 *
 * 分组来源：Python 积木按 `python_bricks_<group>` 拆包注册；
 * 宿主内置的 shell 工具按工具名兜住（run_command/execute_command 归 dev）。
 */
import type { ResolvedPluginInfo, ToolHandlerDef } from '../plugins/types/plugin.types';
import { applyToolPolicy } from '../plugins/utils/tool-policy.util';
import { isAppLaunchIntent } from '../chat/launch-intent.util';
import type { ModelRouteStage } from '../chat/model-route.types';

/** 场景模式（与前端/会话设置一致） */
export const SCENE_MODES = ['daily', 'analysis', 'dev'] as const;
export type SceneMode = (typeof SCENE_MODES)[number];

/** 场景 → 允许的工具分组（null/未知分组不受场景限制） */
export const SCENE_GROUPS: Record<SceneMode, readonly string[]> = {
  daily: ['core', 'system', 'file'],
  analysis: ['core', 'system', 'file'],
  dev: ['core', 'system', 'file', 'dev', 'ui'],
};

/** Python 积木工具包 id：python_bricks_<group> */
const PY_KIT_GROUP_RE = /^python_bricks_(core|system|file|dev|ui)$/;

/** 宿主内置 shell 类工具（按名字兜底归入 dev） */
const SHELL_TOOL_NAMES = new Set([
  'run_command',
  'execute_command',
  'shell',
  'bash',
  'powershell',
]);

/**
 * 日常/分析模式绝对禁止下发的工具（远程服务器 / SSH / Docker 域）。
 *
 * 这些工具来自 remote-workspace 等插件，不属于 python 积木分组（group=null），
 * 原本不受「场景 → 分组」裁剪约束。用户说「打开记事本」时它们仍出现在
 * function list 里，本地小模型就会去调用 remote_transfer 之类的无关工具。
 */
const NON_LOCAL_DENIED_TOOLS = new Set([
  'remote_transfer',
  'ssh_exec',
  'ssh_shell',
  'ssh_command',
  'ssh_upload',
  'ssh_download',
  'sftp_upload',
  'sftp_download',
  'docker_exec',
  'docker_ps',
]);

/** 远程/容器域名前缀兜底：插件新增工具时无需再改白名单 */
const NON_LOCAL_TOOL_NAME_RE = /^(?:remote_|ssh_|sftp_|docker_)/i;

/**
 * 启动意图回合允许保留的工具（其余全部收起）。
 *
 * 只放行「启动 + 等待窗口 + 读文件/检索 + 技能学习」——
 * 这样模型即使想用命令行「帮忙」，function list 里也没有这个选项。
 */
const LAUNCH_TURN_ALLOWED_TOOLS = new Set([
  'py_app_launch',
  'py_wait_window',
  'py_file_read',
  'py_search',
  'py_skill_learn',
  'read_file',
  'read',
]);

export function normalizeSceneMode(value: unknown): SceneMode {
  const scene = String(value ?? '').trim().toLowerCase();
  return (SCENE_MODES as readonly string[]).includes(scene)
    ? (scene as SceneMode)
    : 'daily';
}

/** 推断工具分组：Python 积木看工具包 id，宿主 shell 看名字，其余返回 null（不参与场景裁剪） */
export function groupOfTool(tool: Pick<ToolHandlerDef, 'name' | 'toolSet'>): string | null {
  const kit = String(tool?.toolSet ?? '');
  const matched = PY_KIT_GROUP_RE.exec(kit);
  if (matched) return matched[1];
  const name = String(tool?.name ?? '').toLowerCase();
  if (SHELL_TOOL_NAMES.has(name)) return 'dev';
  return null;
}

export interface ToolSubsetOptions {
  /** 本轮用户输入（用于启动意图判定） */
  userText?: string | null;
  /** 场景模式（session.settings.sceneMode） */
  sceneMode?: unknown;
}

/**
 * 按场景与意图收窄已决议的插件工具面。
 *
 * 返回新的 ResolvedPluginInfo[]（不修改入参）；无变化时原样返回。
 * 走 `applyToolPolicy` 而不是自己过滤：它同时收窄 enabledTools / allTools /
 * enabledToolKits，避免 tool_use 懒加载通道把已下线的工具重新调出来。
 */
export function narrowResolvedPluginsForTurn(
  resolved: ResolvedPluginInfo[],
  options: ToolSubsetOptions = {},
): ResolvedPluginInfo[] {
  if (!Array.isArray(resolved) || resolved.length === 0) return resolved;

  const scene = normalizeSceneMode(options.sceneMode);
  const allowedGroups = SCENE_GROUPS[scene];
  const launchTurn = isAppLaunchIntent(options.userText);
  // 只有 dev 模式才允许远程/SSH/Docker 域工具（daily / analysis 一律封锁）
  const allowRemoteTools = scene === 'dev';

  const allowed = new Set<string>();
  let removed = false;

  for (const rp of resolved) {
    // 用 allTools（含 lazy 包）构建白名单，否则会把懒加载工具一并误删
    for (const tool of rp.allTools ?? []) {
      const group = groupOfTool(tool);
      const name = String(tool?.name ?? '').toLowerCase();
      const sceneOk = group === null || allowedGroups.includes(group);
      const intentOk = !launchTurn || LAUNCH_TURN_ALLOWED_TOOLS.has(tool.name);
      const localOk =
        allowRemoteTools ||
        (!NON_LOCAL_DENIED_TOOLS.has(name) && !NON_LOCAL_TOOL_NAME_RE.test(name));
      if (sceneOk && intentOk && localOk) {
        allowed.add(tool.name);
      } else {
        removed = true;
      }
    }
  }

  if (!removed) return resolved;
  return applyToolPolicy(resolved, { allowedTools: [...allowed] });
}

const LOCAL_LAUNCH_TOOLS = ["py_app_launch", "py_wait_window"];
const LOCAL_READ_TOOLS = ["py_file_read", "read_file", "read"];
const LOCAL_WRITE_TOOLS = ["py_file_write", "write_file", "write"];
const LOCAL_EDIT_TOOLS = ["py_file_read", "read_file", "read", "py_file_replace", "replace_in_file", "edit"];
const LOCAL_SEARCH_TOOLS = ["py_search", "search_files", "grep", "py_file_read", "read_file", "read"];
const LOCAL_DATA_TOOLS = ["py_data_profile", "py_data_prepare", "py_file_read", "read_file", "read"];
export const LOCAL_DATA_PREP_TOOLS = ["py_data_prepare", "ask_user"] as const;
const LOCAL_COMMAND_TOOLS = ["py_run_command", "run_command", "py_job_read", "job_read"];

/** 简单任务是否明确需要本地工具；普通聊天仍走单模型，不强制 Function Calling。 */
export function hasLocalToolIntent(input: string): boolean {
  const text = String(input ?? "").trim();
  if (!text) return false;
  return (
    isAppLaunchIntent(text) ||
    /(读取|读一下|查看.*文件|打开.*文件|写入|写一个|写份|保存到|替换|修改.*文件|编辑.*文件|搜索|检索|查找.*文件|执行.*命令|运行.*脚本|数据|表格|Word|word|DOCX|docx|Excel|excel|XLSX|xlsx|CSV|csv|TSV|tsv)/i.test(text)
  );
}

/** 本地简单任务只保留意图相关工具，再由 ToolExecutor 稳定截断到最多 3 个。 */
export function narrowResolvedPluginsForLocalTurn(
  resolved: ResolvedPluginInfo[],
  userText: string,
  sceneMode?: unknown,
): ResolvedPluginInfo[] {
  const text = String(userText ?? "");
  let names: readonly string[] = [];
  if (isAppLaunchIntent(text)) names = LOCAL_LAUNCH_TOOLS;
  else if (/(替换|修改.*文件|编辑.*文件)/i.test(text)) names = LOCAL_EDIT_TOOLS;
  else if (/(写入|写一个|写份|保存到)/i.test(text)) names = LOCAL_WRITE_TOOLS;
  else if (/(搜索|检索|查找.*文件)/i.test(text)) names = LOCAL_SEARCH_TOOLS;
  else if (/(数据|表格|Word|word|DOCX|docx|Excel|excel|XLSX|xlsx|CSV|csv|TSV|tsv)/i.test(text)) names = LOCAL_DATA_TOOLS;
  else if (/(执行.*命令|运行.*脚本)/i.test(text)) names = LOCAL_COMMAND_TOOLS;
  else names = LOCAL_READ_TOOLS;

  const sceneResolved = narrowResolvedPluginsForTurn(resolved, { sceneMode });
  const allowed = new Set(names);
  return applyToolPolicy(sceneResolved, { allowedTools: [...allowed] });
}

/** data-prep 只保留清洗与用户确认，finish_execution 由路由控制工具补充。 */
export function narrowResolvedPluginsForDataPrep(
  resolved: ResolvedPluginInfo[],
  sceneMode?: unknown,
): ResolvedPluginInfo[] {
  const sceneResolved = narrowResolvedPluginsForTurn(resolved, { sceneMode });
  return applyToolPolicy(sceneResolved, { allowedTools: [...LOCAL_DATA_PREP_TOOLS] });
}

const ROUTE_FORBIDDEN_TOOLS = new Set([
  'tool_use',
  'skill_learn',
  'subagent_spawn',
  'ask_user',
  'ExitPlanMode',
  'workflow_run',
]);
const ROUTE_FORBIDDEN_TOOL_RE = /^(?:subagent_|workflow_)/i;

export interface RouteToolSubsetOptions {
  stage: ModelRouteStage;
  sceneMode?: unknown;
  allowedTools?: readonly string[];
}

/**
 * 双模型路由的阶段工具面。
 * - Planner/Verifier 只保留声明为只读的工具。
 * - Executor 只保留计划白名单与场景组的交集。
 * - 所有阶段都封锁懒加载逃逸、远程/容器工具和用户审批类工具。
 */
export function narrowResolvedPluginsForRoute(
  resolved: ResolvedPluginInfo[],
  options: RouteToolSubsetOptions,
): ResolvedPluginInfo[] {
  if (!Array.isArray(resolved) || resolved.length === 0) return resolved;

  const scene = normalizeSceneMode(options.sceneMode);
  const sceneResolved = narrowResolvedPluginsForTurn(resolved, { sceneMode: scene });
  const planned = new Set(options.allowedTools ?? []);
  const dataPrep = options.stage === "data-prep";
  const dataPrepTools = new Set<string>(LOCAL_DATA_PREP_TOOLS);
  const allowed = new Set<string>();

  for (const rp of sceneResolved) {
    for (const tool of rp.allTools ?? []) {
      const name = String(tool.name ?? '');
      const lower = name.toLowerCase();
      const group = groupOfTool(tool);
      const readOnlyOk = options.stage === 'executor' || dataPrep || tool.readOnly === true;
      const planOk = options.stage !== 'executor' || planned.has(name);
      const dataPrepOk = !dataPrep || dataPrepTools.has(name);
      const localOk =
        !NON_LOCAL_DENIED_TOOLS.has(lower) && !NON_LOCAL_TOOL_NAME_RE.test(name);
      // 双模型路由不允许 UI 自动化逃逸；Executor 也只能执行计划授权的本地文件/命令工具。
      const uiOk = group !== 'ui';
      if (
        readOnlyOk &&
        planOk &&
        dataPrepOk &&
        localOk &&
        uiOk &&
        !(ROUTE_FORBIDDEN_TOOLS.has(name) && !(dataPrep && name === 'ask_user')) &&
        !ROUTE_FORBIDDEN_TOOL_RE.test(name)
      ) {
        allowed.add(name);
      }
    }
  }

  return applyToolPolicy(sceneResolved, { allowedTools: [...allowed] });
}

/** 取最后一条用户消息的纯文本（用于意图判定） */
export function lastUserText(messages: any[] | undefined): string {
  if (!Array.isArray(messages)) return '';
  for (let index = messages.length - 1; index >= 0; index -= 1) {
    const message = messages[index];
    if (!message || message.role !== 'user') continue;
    const content = message.content;
    if (typeof content === 'string' && content.trim()) return content;
    if (Array.isArray(content)) {
      const text = content
        .filter(
          (block: any) =>
            block && block.type === 'text' && typeof block.text === 'string',
        )
        .map((block: any) => block.text)
        .join('\n');
      if (text.trim()) return text;
    }
  }
  return '';
}
