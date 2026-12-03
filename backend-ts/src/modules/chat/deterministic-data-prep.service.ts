// Copyright (c) 2026 Building Blocks (kinethefeng). All rights reserved.
import { Injectable, Logger } from "@nestjs/common";
import * as fs from "fs";
import * as os from "os";
import * as path from "path";
import { ToolExecutor } from "../tools/tool-executor.service";
import type { ISessionContext } from "./session-context";
import type { ToolCallResponse } from "../tools/interfaces/tool-provider.interface";

const SUPPORTED_EXT = /\.(?:docx|xlsx|csv|tsv)$/i;
const TEXT_FILE_EXT = /\.(?:docx|xlsx|csv|tsv)$/i;
const NAME_RE = /([^\s"'「」『』《》,，。;；:：]{1,120}\.(?:docx|xlsx|csv|tsv))/gi;

/** 确定性数据准备结果：源文件、清洗产物、以及给云端的降维内容。 */
export interface DeterministicDataPrepResult {
  sourceName: string;
  sourcePathInWorkspace: string;
  targetName?: string;
  toolResponse: ToolCallResponse;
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

  constructor(private readonly toolExecutor: ToolExecutor) {}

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

    let toolResponse: ToolCallResponse;
    try {
      toolResponse = await this.toolExecutor.executeTool(
        "py_data_prepare",
        { path: relativePath, share_full: false },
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

    return { sourceName: path.basename(source), sourcePathInWorkspace: relativePath, targetName, toolResponse };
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
