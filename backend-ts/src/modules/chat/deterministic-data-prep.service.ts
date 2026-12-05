// Copyright (c) 2026 Building Blocks (kinethefeng). All rights reserved.
import { Injectable, Logger } from "@nestjs/common";
import * as fs from "fs";
import * as os from "os";
import * as path from "path";
import { ToolExecutor } from "../tools/tool-executor.service";
import { AskService } from "../../common/services/ask.service";
import type { ISessionContext } from "./session-context";
import type { ToolCallResponse } from "../tools/interfaces/tool-provider.interface";

const SUPPORTED_EXT = /\.(?:docx|xlsx|csv|tsv)$/i;
const TEXT_FILE_EXT = /\.(?:docx|xlsx|csv|tsv)$/i;
const NAME_RE = /([^\s"'「」『』《》,，。;；:：]{1,120}\.(?:docx|xlsx|csv|tsv))/gi;

/** 各清洗模式对应的 py_data_prepare cleaning 参数（基于 DEFAULT_CLEANING 调整）。 */
const CLEANING_PRESETS: Record<CleaningMode, Record<string, unknown>> = {
  // 安全模式：脱敏由 Python 侧 pii_mode 处理；cleaning 走温和参数，避免改写原文。
  safe: { trim_strings: true, normalize_headers: false, drop_empty_rows: false, drop_duplicate_rows: false, missing_value_policy: "keep", fill_value: "", normalize_dates: false },
  // 温和模式：高保真还原，只去噪声，不合并段落、不改措辞。
  gentle: { trim_strings: true, normalize_headers: false, drop_empty_rows: true, drop_duplicate_rows: false, missing_value_policy: "keep", fill_value: "", normalize_dates: false },
  // 激进模式：确定性代码做标准化清洗后，云端基于摘要生成总结文字。
  aggressive: { trim_strings: true, normalize_headers: true, drop_empty_rows: true, drop_duplicate_rows: true, missing_value_policy: "keep", fill_value: "", normalize_dates: true },
};

/** 模式的中文标签与优缺点说明（用于询问卡片）。 */
const MODE_OPTIONS = [
  {
    label: "安全（脱敏）",
    key: "safe",
    description: "本地识别并替换姓名/电话/邮箱/身份证/地址/银行卡为占位符，映射表留本地。适合敏感文档。",
  },
  {
    label: "温和（高保真）",
    key: "gentle",
    description: "只去掉页码、控制字符、多余空行，不改措辞、不合并段落。适合证据留存、逐字比对。",
  },
  {
    label: "激进（AI总结）",
    key: "aggressive",
    description: "标准化清洗后由云端基于摘要生成总结文字（聊天回复，不写入文件）。适合快速阅读。",
  },
] as const;

/** 清洗模式：safe=隐私脱敏 / gentle=高保真还原 / aggressive=AI总结重输出。 */
export type CleaningMode = "safe" | "gentle" | "aggressive";

/** 确定性数据准备结果：源文件、清洗产物、以及给云端的降维内容。 */
export interface DeterministicDataPrepResult {
  sourceName: string;
  sourcePathInWorkspace: string;
  targetName?: string;
  toolResponse: ToolCallResponse;
  detectedFormat: string;
  cleaningMode: CleaningMode;
  uploadToCloud: boolean;
  saveLocally: boolean;
  saveDir?: string;
}

/**
 * 确定性数据准备：完全不经过 LLM。
 * 1. 从用户文本解析出源文件名与目标文件名；
 * 2. 在用户目录（桌面/文档/下载）定位源文件；
 * 3. 复制到会话工作区 inbox/；
 * 4. 直接调用 py_data_prepare。
 *
 * 对应设计：云端只决策，本地只执行；本地模型不参与任何工具/参数决策。
 */
@Injectable()
export class DeterministicDataPrepService {
  private readonly logger = new Logger(DeterministicDataPrepService.name);

  constructor(
    private readonly toolExecutor: ToolExecutor,
    private readonly askService: AskService,
  ) {}

  /** 判断用户文本是否包含可解析的源文件与目标文件名。 */
  hasDeterministicTarget(userText: string): boolean {
    return this.parseNames(userText).targetName !== undefined;
  }

  /**
   * 执行确定性数据准备。解析失败、源文件找不到或工具失败时返回 null，
   * 由调用方决定是否回退到原有 LLM 链路。
   */
  async prepare(
    userText: string,
    sourcePaths: readonly string[],
    sessionContext: ISessionContext,
    abortSignal?: AbortSignal,
  ): Promise<DeterministicDataPrepResult | null> {
    const { sourceName, targetName } = this.parseNames(userText, sourcePaths);
    if (!sourceName) return null;

    const workspace = sessionContext.getWorkspacePath?.();
    if (!workspace) return null;

    const source = await this.locateSource(sourceName, sourcePaths, workspace);
    if (!source) {
      this.logger.warn(`[DETERMINISTIC-PREP] 源文件未找到: ${sourceName}`);
      return null;
    }

    const inboxDir = path.join(workspace, "inbox");
    await fs.promises.mkdir(inboxDir, { recursive: true });
    const dest = path.join(inboxDir, path.basename(source));
    await fs.promises.copyFile(source, dest);
    const relativePath = path.relative(workspace, dest).split(path.sep).join("/");

    this.logger.log(
      `[DETERMINISTIC-PREP] ${source} -> ${relativePath} (target=${targetName ?? "none"})`,
    );

    // 1. 自动识别格式
    const detectedFormat = path.extname(source).slice(1).toUpperCase();

    // 2. 询问用户清洗方案（模式 / 是否保存本地 / 是否上传云端）
    let cleaningMode: CleaningMode = "gentle";
    let uploadToCloud = false;
    let saveLocally = true;
    let saveDir: string | undefined;
    try {
      const formatLabel = { DOCX: "Word 文档", XLSX: "Excel 表格", CSV: "CSV 表格", TSV: "TSV 表格" }[detectedFormat] ?? detectedFormat;
      const answers = await this.askService.ask(
        sessionContext as any,
        {
          kind: "ask",
          cardKind: "question",
          title: `清洗方案 · ${formatLabel} (${detectedFormat})`,
          questions: [
            {
              id: "mode",
              question: `已识别文件格式为 ${detectedFormat}，请选择清洗方式：`,
              detail: MODE_OPTIONS.map((m) => `${m.label}：${m.description}`).join("\n\n"),
              options: MODE_OPTIONS.map((m) => ({ label: m.label, description: m.description })),
            },
            {
              id: "save",
              question: "清洗结果保存在哪里？",
              detail: "选择目录后直接保存；选“不保存”则仅在会话内使用清洗产物。",
              options: [
                { label: "桌面", description: path.join(os.homedir(), "Desktop") },
                { label: "文档", description: path.join(os.homedir(), "Documents") },
                { label: "不保存", description: "仅在会话内使用" },
              ],
            },
            {
              id: "upload",
              question: "是否上传云端做进一步分析？",
              detail: "上传的是清洗后的摘要+样本，默认不含原始文件。安全模式下为脱敏内容。",
              options: [
                { label: "否", description: "仅本地清洗，数据不出本机" },
                { label: "是", description: "上传清洗摘要供云端分析" },
              ],
            },
          ],
        },
        abortSignal,
      );

      const modeAnswer = answers.find((a) => a.id === "mode");
      const saveAnswer = answers.find((a) => a.id === "save");
      const uploadAnswer = answers.find((a) => a.id === "upload");
      const selectedMode = modeAnswer?.selected?.[0] ?? "";
      if (selectedMode.includes("安全")) cleaningMode = "safe";
      else if (selectedMode.includes("激进")) cleaningMode = "aggressive";
      else cleaningMode = "gentle";
      const saveSelection = saveAnswer?.selected?.[0] ?? "桌面";
      if (saveAnswer?.custom?.trim()) {
        const custom = saveAnswer.custom.trim();
        saveDir = custom.startsWith("~") ? path.join(os.homedir(), custom.slice(1)) : path.resolve(custom);
        saveLocally = true;
      } else if (saveSelection === "不保存") {
        saveLocally = false;
      } else {
        saveDir = saveSelection === "文档" ? path.join(os.homedir(), "Documents") : path.join(os.homedir(), "Desktop");
        saveLocally = true;
      }
      uploadToCloud = uploadAnswer?.selected?.[0] === "是";
    } catch (error: any) {
      if (error?.name === "AskDeniedError") {
        this.logger.log("[DETERMINISTIC-PREP] 用户取消清洗方案选择");
        return null;
      }
      this.logger.warn(`[DETERMINISTIC-PREP] 询问清洗方案失败，使用默认温和模式: ${error?.message ?? error}`);
    }

    // 3. 执行清洗：按模式传 cleaning 参数。
    // PII 脱敏在 TS 层对清洗产物做（不传给 Python，避免触发其参数白名单）。
    const cleaningArgs: Record<string, unknown> = { path: relativePath, share_full: uploadToCloud };
    cleaningArgs.cleaning = CLEANING_PRESETS[cleaningMode];

    let toolResponse: ToolCallResponse;
    try {
      toolResponse = await this.toolExecutor.executeTool(
        "py_data_prepare",
        cleaningArgs,
        sessionContext.generateMessageId(),
        sessionContext,
        abortSignal,
      );
    } catch (error: any) {
      this.logger.warn(`[DETERMINISTIC-PREP] py_data_prepare 失败: ${error?.message ?? error}`);
      return null;
    }
    if (toolResponse.isError) {
      this.logger.warn(`[DETERMINISTIC-PREP] py_data_prepare 返回错误: ${toolResponse.content}`);
      return null;
    }

    return {
      sourceName: path.basename(source),
      sourcePathInWorkspace: relativePath,
      targetName,
      toolResponse,
      detectedFormat,
      cleaningMode,
      uploadToCloud,
      saveLocally,
      saveDir,
    };
  }

  /** 从用户文本解析源/目标文件名。源=第一个，目标=最后一个且不同于源。 */
  private parseNames(userText: string, sourcePaths: readonly string[] = []): {
    sourceName?: string;
    targetName?: string;
  } {
    const text = String(userText ?? "");
    const names = Array.from(text.matchAll(NAME_RE), (m) => m[1]).filter((n) => TEXT_FILE_EXT.test(n));
    if (!names.length) return {};

    const known = new Set(sourcePaths.map((p) => path.basename(p).toLowerCase()));
    const unknown = names.filter((n) => !known.has(n.toLowerCase()));
    const sourceName = unknown[0] ?? names[0];
    const candidates = unknown.filter((n) => n.toLowerCase() !== sourceName.toLowerCase());
    const targetName = candidates.length > 0 ? candidates[candidates.length - 1] : undefined;
    return { sourceName, targetName };
  }

  /** 在附件路径、桌面/文档/下载、工作区中定位源文件。 */
  private async locateSource(
    sourceName: string,
    sourcePaths: readonly string[],
    workspace: string,
  ): Promise<string | null> {
    const basename = path.basename(sourceName).toLowerCase();

    for (const candidate of sourcePaths) {
      if (path.basename(candidate).toLowerCase() === basename && fs.existsSync(candidate)) {
        return candidate;
      }
    }

    const home = os.homedir();
    const roots = [
      path.join(home, "Desktop"),
      path.join(home, "OneDrive", "Desktop"),
      path.join(home, "Documents"),
      path.join(home, "Downloads"),
      workspace,
    ];
    for (const root of roots) {
      const direct = path.join(root, path.basename(sourceName));
      if (fs.existsSync(direct)) return direct;
    }

    for (const root of roots.slice(0, 4)) {
      const found = await this.walk(root, basename, 0);
      if (found) return found;
    }
    return null;
  }

  /** 限深递归查找（最多 3 层），避免扫描整个用户目录。 */
  private async walk(dir: string, basename: string, depth: number): Promise<string | null> {
    if (depth > 3 || !fs.existsSync(dir)) return null;
    try {
      const entries = await fs.promises.readdir(dir, { withFileTypes: true });
      for (const entry of entries) {
        if (entry.name.toLowerCase() === basename && entry.isFile()) {
          return path.join(dir, entry.name);
        }
      }
      for (const entry of entries) {
        if (entry.isDirectory() && !entry.name.startsWith(".")) {
          const found = await this.walk(path.join(dir, entry.name), basename, depth + 1);
          if (found) return found;
        }
      }
    } catch {
      // 无权限目录直接跳过
    }
    return null;
  }
}
