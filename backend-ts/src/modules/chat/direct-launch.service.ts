// Copyright (c) 2026 Building Blocks (kinethefeng). All rights reserved.
/**
 * Level 1 直连短路服务：把「打开/启动 + 应用名」这类确定性指令
 * 交给 Python 积木（runner.py handle）物理执行，全程不进入 Agent Loop。
 *
 * 设计要点：
 * - fail-open：任何一步（找不到积木目录 / Python 不可用 / 超时 / JSON 解析失败）
 *   都返回 null，调用方继续走正常对话链路，绝不因为短路把消息吞掉。
 * - 先入库后发事件（与全局流契约一致）：先 importEvents 落 JSONL，
 *   再用一个极短的伪流把领域事件推给在线客户端。
 * - 子进程唯一入口是 runner.py 的 stdin/stdout JSON 信封，不解析人类可读文本。
 */
import { Inject, Injectable, Logger } from "@nestjs/common";
import { spawn } from "child_process";
import * as crypto from "crypto";
import * as fs from "fs";
import * as os from "os";
import * as path from "path";
import {
  IMessageStore,
  MESSAGE_STORE_TOKEN,
} from "../../common/persistence/message-store.interface";
import { generateOrderedMessageId } from "../../common/utils/ordered-id.util";
import { isMeaninglessInput, MEANINGLESS_INPUT_HINT } from "./launch-intent.util";
import { SessionStreamManager } from "./session-stream.manager";

/** 纯匹配结果：不执行脚本、不落库、不发事件。 */
export interface DirectLaunchAction {
  appName: string;
  /** 统一发送给 Python 的启动指令。 */
  input: string;
}

/** 短路结果：只有拿到可展示的自然语言回执才算命中 */
export interface DirectLaunchResult {
  /** 应用名（正则提取） */
  appName: string;
  /** 自然语言回执（作为 assistant 消息正文） */
  text: string;
  /** 多匹配时的快捷选项（前端渲染为可点击 chips） */
  options?: string[];
  /** 持久化后的回合/消息 id */
  turnId: string;
  userMessageId: string;
  assistantMessageId: string;
}

@Injectable()
export class DirectLaunchService {
  private readonly logger = new Logger(DirectLaunchService.name);

  /** Level 1 正则：与 runner.py 的 DIRECT_LAUNCH_RE 保持完全一致 */
  private static readonly LAUNCH_RE = /^(?:帮我)?(?:打开|启动)\s*(.+)$/;
  /** 分句符：把「好的，帮我打开微信」切成 ["好的", "帮我打开微信"]（与 runner.py 一致） */
  private static readonly CLAUSE_SPLIT_RE = /[，,。；;！!？?\n]+/;
  /** 启动指令前后允许出现的口语垫词长度上限（超过就交回模型理解） */
  private static readonly MAX_LAUNCH_FILLER_CHARS = 12;
  /** 出现这些词说明是"句子"而非"应用名"，交回模型 */
  private static readonly COMPLEX_RE =
    /(然后|并且|顺便|之后再|帮我整理|整理|总结|归纳|为什么|怎么|如何|搜索|查询|删除|创建|写一份|写一|对比|分析)/;
  /** 应用名里不可能出现的句读符号 */
  private static readonly PUNCT_RE = /[，。！？；：、,.!?;:\n\r\t]/;
  private static readonly MAX_APP_NAME_CHARS = 24;
  /**
   * 裸应用名白名单：只对高置信度常见应用启用零模型直启。
   * 任意短文本（如「你好」「Python」）仍交回正常对话，避免把闲聊误判成启动。
   */
  private static readonly BARE_APP_NAMES = new Set([
    "qq", "腾讯qq", "qq游戏", "qq音乐", "微信", "企业微信", "钉钉", "飞书",
    "腾讯会议", "slack", "telegram", "discord", "记事本", "计算器", "画图",
    "资源管理器", "任务管理器", "终端", "powershell", "cmd", "vscode", "vs code",
    "pycharm", "idea", "chrome", "edge", "firefox", "wps", "剪映", "premiere",
    "photoshop", "illustrator", "obs", "vlc", "potplayer", "网易云音乐", "steam",
  ]);
  /** 子进程超时：超时即放弃短路（fail-open），不影响正常对话 */
  private static readonly TIMEOUT_MS = 10_000;

  /** 积木目录只解析一次（失败也记住，避免每条消息都扫盘） */
  private brickDirCache: string | null | undefined;

  constructor(
    @Inject(MESSAGE_STORE_TOKEN) private readonly messageStore: IMessageStore,
    private readonly streamManager: SessionStreamManager,
  ) {}

  /** 纯正则匹配；分类阶段可安全与本地意图分类并发，不产生副作用。 */
  matchDirectLaunch(content?: string): DirectLaunchAction | null {
    const appName = this.extractAppName(content ?? "");
    return appName ? { appName, input: `打开${appName}` } : null;
  }

  /**
   * 尝试短路处理一条用户消息。
   *
   * @returns 命中并已落库/广播时返回结果；任何不确定情况返回 null（交给 Agent Loop）
   */
  async tryHandle(params: {
    sessionId: string;
    content?: string;
    source?: Record<string, unknown>;
  }): Promise<DirectLaunchResult | null> {
    const action = this.matchDirectLaunch(params.content);
    return action ? this.executeDirectLaunch(action, params) : null;
  }

  /** 唯一直启执行入口；只有路由胜者允许调用。 */
  async executeDirectLaunch(
    action: DirectLaunchAction,
    params: { sessionId: string; content?: string; source?: Record<string, unknown> },
  ): Promise<DirectLaunchResult | null> {
    const content = (params.content ?? "").trim();
    if (!content) return null;
    const { appName, input } = action;

    const brickDir = this.resolveBrickDir();
    if (!brickDir) return null;

    let payload: any;
    try {
      payload = await this.runRunner(brickDir, input);
    } catch (error: any) {
      this.logger.warn(
        `[direct] runner.py 调用失败，回落正常对话: ${error?.message ?? error}`,
      );
      return null;
    }

    // 只认「短路命中」：Python 侧可能因为语义复杂而拒绝短路（mode=llm）
    if (!payload || payload.mode !== "direct" || payload.skipped_llm !== true) {
      return null;
    }

    const text = String(
      payload?.message?.content ?? payload?.result ?? "",
    ).trim();
    if (!text) {
      this.logger.warn(`[direct] runner.py 命中但回执为空: ${appName}`);
      return null;
    }

    // 多匹配回执：runner.py 会同时给出结构化 options（带【可选项】标记的正文见下）
    const options = this.normalizeOptions(payload);

    const turnId = generateOrderedMessageId("m");
    const userMessageId = generateOrderedMessageId("m");
    const assistantMessageId = generateOrderedMessageId("m");

    try {
      await this.persistTurn({
        sessionId: params.sessionId,
        turnId,
        userMessageId,
        assistantMessageId,
        userText: content,
        assistantText: text,
        options,
        source: params.source,
      });
    } catch (error: any) {
      // 落库失败还继续推事件会造成"刷新即消失"，直接放弃短路
      this.logger.error(
        `[direct] 落库失败，回落正常对话: ${error?.message ?? error}`,
      );
      return null;
    }

    this.broadcast({
      sessionId: params.sessionId,
      turnId,
      userMessageId,
      assistantMessageId,
      userText: content,
      assistantText: text,
      options,
    });

    this.logger.log(`[direct] 短路命中：${appName} (session=${params.sessionId})`);
    return { appName, text, options, turnId, userMessageId, assistantMessageId };
  }

  /**
   * 规整多匹配选项：去空、去重、截断到 5 个。
   *
   * runner.py 在 `payload.options` 和 `payload.message.options` 两处都可能给出，
   * 兼容旧版（只有正文标记）时返回空数组，前端会退化为从正文解析。
   */
  private normalizeOptions(payload: any): string[] {
    const raw = payload?.options ?? payload?.message?.options;
    if (!Array.isArray(raw)) return [];
    const seen = new Set<string>();
    const options: string[] = [];
    for (const item of raw) {
      const label = String(item ?? "").trim();
      if (!label || seen.has(label)) continue;
      seen.add(label);
      options.push(label);
      if (options.length >= 5) break;
    }
    return options;
  }

  /**
   * 无意义输入拦截：`1111` / `???` / 单个符号。
   *
   * 这类输入发给模型只会换来一轮幻觉（甚至「只吐 JSON 不调工具」的假死），
   * 在入口直接落一条固定回执，模型一次都不用调。
   *
   * @returns 命中并已落库/广播时返回结果；输入有语义时返回 null
   */
  async tryHandleMeaningless(params: {
    sessionId: string;
    content?: string;
    source?: Record<string, unknown>;
  }): Promise<{
    text: string;
    turnId: string;
    userMessageId: string;
    assistantMessageId: string;
  } | null> {
    const content = (params.content ?? "").trim();
    if (!isMeaninglessInput(content)) return null;

    const turnId = generateOrderedMessageId("m");
    const userMessageId = generateOrderedMessageId("m");
    const assistantMessageId = generateOrderedMessageId("m");

    try {
      await this.persistTurn({
        sessionId: params.sessionId,
        turnId,
        userMessageId,
        assistantMessageId,
        userText: content,
        assistantText: MEANINGLESS_INPUT_HINT,
        origin: "input_guard",
        source: params.source,
      });
    } catch (error: any) {
      // 落库失败 → 放弃拦截，交回正常链路（fail-open）
      this.logger.error(
        `[guard] 落库失败，回落正常对话: ${error?.message ?? error}`,
      );
      return null;
    }

    this.broadcast({
      sessionId: params.sessionId,
      turnId,
      userMessageId,
      assistantMessageId,
      userText: content,
      assistantText: MEANINGLESS_INPUT_HINT,
      origin: "input_guard",
    });

    this.logger.log(
      `[guard] 拦截无意义输入「${content.slice(0, 20)}」 (session=${params.sessionId})`,
    );
    return {
      text: MEANINGLESS_INPUT_HINT,
      turnId,
      userMessageId,
      assistantMessageId,
    };
  }

  /**
   * 从整句话里截出真正的启动指令片段（与 runner.py 的
   * `_extract_launch_phrase` 逻辑保持一致）：
   * - 整句就是指令 → 原样返回；
   * - 「好的，帮我打开微信」→ 取后半句「帮我打开微信」；
   * - 前后夹着复杂语义（总结/如何/然后…）→ 返回 null，交回模型。
   */
  private extractLaunchPhrase(content: string): string | null {
    const value = content
      .trim()
      .replace(/^[。.！!～~，,、；;：:\s]+/, "")
      .replace(/[。.！!～~，,、；;：:\s]+$/, "");
    if (!value) return null;
    if (DirectLaunchService.LAUNCH_RE.test(value)) return value;

    const segments = value
      .split(DirectLaunchService.CLAUSE_SPLIT_RE)
      .map((segment) => segment.trim());
    if (segments.length < 2) return null;

    // 从最后一段往前找：越靠后的指令片段越可能是用户真正的意图
    for (let index = segments.length - 1; index > 0; index -= 1) {
      const segment = segments[index];
      if (!segment || !DirectLaunchService.LAUNCH_RE.test(segment)) continue;
      const prefix = segments.slice(0, index).join("");
      const suffix = segments.slice(index + 1).join("");
      if (
        prefix.length > DirectLaunchService.MAX_LAUNCH_FILLER_CHARS ||
        DirectLaunchService.COMPLEX_RE.test(prefix)
      ) {
        continue;
      }
      if (
        suffix.length > DirectLaunchService.MAX_LAUNCH_FILLER_CHARS ||
        DirectLaunchService.COMPLEX_RE.test(suffix)
      ) {
        continue;
      }
      return segment;
    }
    return null;
  }

  /** 正则提取应用名；明确启动指令或高置信度裸应用名均返回名称 */
  extractAppName(content: string): string | null {
    const text = this.extractLaunchPhrase(content);
    if (text) {
      const match = DirectLaunchService.LAUNCH_RE.exec(text);
      if (match) return this.normalizeAppName(match[1] ?? "");
    }

    const bare = (content ?? "")
      .trim()
      .replace(/^[。.！!～~，,、；;：:\s]+/, "")
      .replace(/[。.！!～~，,、；;：:\s]+$/, "");
    const key = bare.toLowerCase().replace(/\s+/g, " ");
    return DirectLaunchService.BARE_APP_NAMES.has(key) ? bare : null;
  }

  private normalizeAppName(value: string): string | null {
    let appName = (value ?? "").trim();
    appName = appName.replace(/^(一下|下)\s*/, "").trim();
    appName = appName.replace(/^["'“”「」『』]+|["'“”「」『』]+$/g, "").trim();
    if (!appName) return null;
    if (appName.length > DirectLaunchService.MAX_APP_NAME_CHARS) return null;
    if (DirectLaunchService.PUNCT_RE.test(appName)) return null;
    if (DirectLaunchService.COMPLEX_RE.test(appName)) return null;
    return appName;
  }

  // ────────────────────────── Python 子进程 ──────────────────────────

  /** 定位 ）guada-python-bricks 目录（含 runner.py） */
  private resolveBrickDir(): string | null {
    if (this.brickDirCache !== undefined) return this.brickDirCache;

    const envDirs = [process.env.GUADA_BRICKS_DIR, process.env.GUADA_PYTHON_BRICKS_DIR]
      .map((value) => value?.trim())
      .filter((value): value is string => Boolean(value));
    const builtin = process.env.PLUGINS_BUILTIN_DIR?.trim();
    if (builtin) envDirs.push(path.join(builtin, "python-bricks", "python"));

    const roots: string[] = [];
    let dir = __dirname;
    for (let i = 0; i < 7; i += 1) {
      roots.push(dir);
      const parent = path.dirname(dir);
      if (parent === dir) break;
      dir = parent;
    }
    roots.push(process.cwd());
    for (const root of roots) envDirs.push(path.join(root, "plugins", "python-bricks", "python"));

    if (process.env.NODE_ENV !== "production") {
      const names = ["）guada-python-bricks", "guada-python-bricks"];
      for (const root of roots) {
        for (const name of names) envDirs.push(path.join(root, name));
      }
    }

    for (const candidate of envDirs) {
      try {
        if (fs.existsSync(path.join(candidate, "runner.py"))) {
          this.verifyBrickRuntime(candidate);
          this.brickDirCache = candidate;
          return candidate;
        }
      } catch (error) {
        this.logger.warn(`[direct] 积木运行副本校验失败：${error instanceof Error ? error.message : String(error)}`);
      }
    }

    this.logger.warn(
      "[direct] 未找到 ）guada-python-bricks/runner.py，短路通道关闭（可设置 GUADA_BRICKS_DIR）",
    );
    this.brickDirCache = null;
    return null;
  }

  private verifyBrickRuntime(brickDir: string): void {
    const manifestPath = path.join(brickDir, "runtime-manifest.json");
    if (!fs.existsSync(manifestPath)) {
      if (process.env.NODE_ENV === "production") throw new Error("缺少 runtime-manifest.json");
      return;
    }
    const manifest = JSON.parse(fs.readFileSync(manifestPath, "utf8"));
    if (manifest.schemaVersion !== 1 || manifest.packageId !== "guada-python-bricks-runtime") {
      throw new Error("运行清单格式不受支持");
    }
    for (const item of manifest.files || []) {
      const relative = String(item.path || "");
      const file = path.resolve(brickDir, relative);
      const rel = path.relative(brickDir, file);
      if (!relative || rel.startsWith("..") || path.isAbsolute(rel)) throw new Error(`清单路径越界：${relative}`);
      const actual = crypto.createHash("sha256").update(fs.readFileSync(file)).digest("hex");
      if (actual !== item.sha256) throw new Error(`文件哈希不一致：${relative}`);
    }
  }

  /**
   * 以 `runner.py handle` 执行一次短路。
   *
   * - JSON 经 stdin 传入（避免命令行引号/全角字符的转义问题）
   * - stdout 一律按 UTF-8 解码（Windows 默认 GBK 会乱码）
   * - 10s 超时后强杀子进程
   */
  private runRunner(brickDir: string, userInput: string): Promise<any> {
    return new Promise((resolve, reject) => {
      const python =
        process.env.GUADA_PYTHON?.trim() ||
        (process.platform === "win32" ? "python" : "python3");

      const userData = process.env.USERDATA_DIR || process.env.SETTINGS_DIR || path.join(os.homedir(), ".guada");
      const dataDir = path.join(userData, "plugins-data", "python-bricks");
      const child = spawn(python, ["runner.py", "handle"], {
        cwd: brickDir,
        windowsHide: true,
        env: {
          ...process.env,
          PYTHONUTF8: "1",
          PYTHONIOENCODING: "utf-8",
          GUADA_BRICKS_DATA_DIR: dataDir,
          GUADA_BRICKS_JOBS_DIR: path.join(dataDir, "jobs"),
          GUADA_BRICKS_APP_MAP: path.join(dataDir, "user_app_map.json"),
        },
      });

      const stdoutChunks: Buffer[] = [];
      const stderrChunks: Buffer[] = [];
      let settled = false;

      const finish = (fn: () => void) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        fn();
      };

      const timer = setTimeout(() => {
        try {
          child.kill();
        } catch {
          /* ignore */
        }
        finish(() =>
          reject(
            new Error(`runner.py 执行超时（${DirectLaunchService.TIMEOUT_MS}ms）`),
          ),
        );
      }, DirectLaunchService.TIMEOUT_MS);

      child.stdout?.on("data", (chunk: Buffer) => stdoutChunks.push(chunk));
      child.stderr?.on("data", (chunk: Buffer) => stderrChunks.push(chunk));

      child.on("error", (error) => {
        finish(() =>
          reject(
            new Error(
              `无法启动 Python（${python}）：${error.message}。可用 GUADA_PYTHON 指定解释器路径`,
            ),
          ),
        );
      });

      child.on("close", (code) => {
        finish(() => {
          const stdout = Buffer.concat(stdoutChunks).toString("utf8");
          const stderr = Buffer.concat(stderrChunks).toString("utf8").trim();

          if (!stdout.trim()) {
            reject(
              new Error(
                `runner.py 无输出（exit=${code}）${stderr ? `: ${stderr.slice(0, 300)}` : ""}`,
              ),
            );
            return;
          }

          const parsed = parseRunnerJson(stdout);
          if (!parsed) {
            reject(new Error(`runner.py 输出不是合法 JSON: ${stdout.slice(0, 300)}`));
            return;
          }
          if (parsed.ok === false) {
            reject(new Error(String(parsed.error ?? "runner.py 返回失败")));
            return;
          }
          resolve(parsed);
        });
      });

      // stdin 写 JSON 后立即关闭，Python 侧 read() 才会返回
      child.stdin?.on("error", () => {
        /* 子进程提前退出时忽略 EPIPE */
      });
      child.stdin?.write(JSON.stringify({ user_input: userInput }), "utf8");
      child.stdin?.end();
    });
  }

  // ────────────────────────── 落库 + 推送 ──────────────────────────

  /** 写出一条完整回合：turn/start → user/message → assistant/message → turn/finish */
  private async persistTurn(params: {
    sessionId: string;
    turnId: string;
    userMessageId: string;
    assistantMessageId: string;
    userText: string;
    assistantText: string;
    /** 多匹配快捷选项（渲染为可点击 chips） */
    options?: string[];
    /** 回执来源：direct_shortcut（物理启动）/ input_guard（无意义输入拦截） */
    origin?: string;
    source?: Record<string, unknown>;
  }): Promise<void> {
    const origin = params.origin ?? "direct_shortcut";
    const now = Date.now();
    await this.messageStore.ensureSession(params.sessionId);
    await this.messageStore.importEvents(params.sessionId, [
      {
        type: "turn/start",
        time: now,
        data: { turnId: params.turnId, kind: "turn" },
      },
      {
        type: "user/message",
        time: now + 1,
        data: {
          messageId: params.userMessageId,
          kind: "user",
          blocks: [{ type: "text", text: params.userText }],
          ...(params.source ? { source: params.source } : {}),
          metadata: {},
        },
      },
      {
        type: "assistant/message",
        time: now + 2,
        data: {
          messageId: params.assistantMessageId,
          content: [{ type: "text", text: params.assistantText }],
          metadata: {
            origin,
            // 让前端/轨迹能识别这是物理执行回执，而非模型生成
            directShortcut: origin === "direct_shortcut",
            // 结构化快捷选项：多匹配时前端渲染 Quick Reply Chips
            ...(params.options?.length ? { options: params.options } : {}),
          },
        },
      },
      {
        type: "turn/finish",
        time: now + 3,
        data: { turnId: params.turnId, finishReason: "stop" },
      },
    ] as any);
  }

  /**
   * 用一个极短的伪流把领域事件推给在线客户端。
   *
   * 失败无所谓：事件已经落库，前端（尤其是本地调试页）会在空闲后按 REST 事件页折叠重建。
   */
  private broadcast(params: {
    sessionId: string;
    turnId: string;
    userMessageId: string;
    assistantMessageId: string;
    userText: string;
    assistantText: string;
    /** 多匹配快捷选项 */
    options?: string[];
    /** 回执来源（与 persistTurn 保持一致） */
    origin?: string;
  }): void {
    const origin = params.origin ?? "direct_shortcut";
    const { sessionId } = params;
    const abortController = new AbortController();
    if (!this.streamManager.startStream(sessionId, abortController)) {
      // 会话已有活跃流：不抢通道，交给 REST 折叠兜底
      return;
    }
    try {
      const now = Date.now();
      this.streamManager.publish(sessionId, {
        type: "turn/start",
        data: { turnId: params.turnId, kind: "turn" },
      } as any);
      this.streamManager.publish(sessionId, {
        type: "user/message",
        data: {
          messageId: params.userMessageId,
          kind: "user",
          blocks: [{ type: "text", text: params.userText }],
        },
      } as any);
      this.streamManager.publish(sessionId, {
        type: "assistant/message",
        data: {
          messageId: params.assistantMessageId,
          content: [{ type: "text", text: params.assistantText }],
          metadata: {
            origin,
            directShortcut: origin === "direct_shortcut",
            ...(params.options?.length ? { options: params.options } : {}),
          },
        },
      } as any);
      this.streamManager.publish(sessionId, {
        type: "turn/finish",
        data: { turnId: params.turnId, finishReason: "stop" },
      } as any);
      this.logger.debug(`[direct] 已推送短路回执 (${sessionId}, +${Date.now() - now}ms)`);
    } catch (error: any) {
      this.logger.warn(`[direct] 推送短路回执失败（已落库）: ${error?.message ?? error}`);
    } finally {
      this.streamManager.stopStream(sessionId, "completed");
    }
  }
}

/**
 * 宽容解析 runner.py 输出：优先整体 JSON，其次逐行倒序找可解析的 `{...}`。
 * 子进程偶尔会带 BOM 或前置日志，这里一律兜住。
 */
function parseRunnerJson(raw: string): any | null {
  const text = raw.replace(/^\uFEFF/, "").trim();
  if (!text) return null;

  try {
    return JSON.parse(text);
  } catch {
    /* fallthrough */
  }

  const lines = text.split(/\r?\n/);
  for (let i = lines.length - 1; i >= 0; i -= 1) {
    const line = lines[i].trim();
    if (!line.startsWith("{")) continue;
    try {
      return JSON.parse(line);
    } catch {
      /* 继续向上找 */
    }
  }

  const start = text.indexOf("{");
  const end = text.lastIndexOf("}");
  if (start >= 0 && end > start) {
    try {
      return JSON.parse(text.slice(start, end + 1));
    } catch {
      /* ignore */
    }
  }
  return null;
}
