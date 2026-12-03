"use strict";

/**
 * Python 积木桥接插件（零依赖 CommonJS）。
 *
 * 把 ）guada-python-bricks/runner.py 暴露的积木注册成 GuaDa 工具：
 *   - 工具名统一加 `py_` 前缀，避免与宿主内置 read/write/run_command 冲突；
 *   - 每次调用 spawn 一个短生命周期 Python 进程，JSON stdin/stdout 通信；
 *   - 后台作业由积木包自己的 job_manager 维护（job id 跨进程稳定）。
 */

const { execFileSync, spawn } = require("child_process");
const crypto = require("crypto");
const fs = require("fs");
const path = require("path");

const PLUGIN_ID = "python-bricks";
const TOOL_PREFIX = "py_";
/** 每个分组注册成独立工具包：python_bricks_<group> */
const KIT_PREFIX = "python_bricks_";
const MAX_OUTPUT_BYTES = 32 * 1024 * 1024;
const RUNTIME_MANIFEST = "runtime-manifest.json";

/**
 * 工具分组（与 brick_registry.py 的 TOOL_GROUPS 一一对应）。
 *
 * 拆包的目的不是分类美观，而是**让模型看不到不该用的工具**：
 * 日常模式下 `dev` 分组（py_run_command / py_job_*）整包 loadMode=none，
 * function list 里不存在命令行，本地 7B 模型就不会“找不到软件就去 start xxx.exe”。
 */
const GROUP_ORDER = ["core", "system", "file", "dev", "ui"];

const GROUP_META = {
  core: {
    name: "Python 积木 · 元能力",
    description: "技能学习等元能力（任何场景都可用）。",
    activator: "Use py_skill_learn to load a skill or the built-in workflow guide.",
  },
  system: {
    name: "Python 积木 · 应用启动",
    description: "启动本机应用程序、等待窗口出现。",
    activator:
      "Use py_app_launch when the user explicitly asks to open/launch/run a local app.",
  },
  file: {
    name: "Python 积木 · 文件",
    description: "文件读写、替换、复制、删除与文本检索。",
    activator: "Use file tools when the user asks to read/write/search files.",
  },
  dev: {
    name: "Python 积木 · 开发运维",
    description: "Shell 命令执行与后台作业管理（高级能力）。",
    activator:
      "Advanced: run shell commands and manage background jobs. Not available in daily mode.",
  },
  ui: {
    name: "Python 积木 · UI 自动化",
    description: "Windows 窗口 UI 自动化（输入、点击）。",
    activator: "Windows UI automation: type into or click inside a window.",
  },
};

/** 场景模式 → 允许下发的分组（daily 为缺省，且绝不包含 dev/ui） */
const SCENE_GROUPS = {
  daily: ["core", "system", "file"],
  analysis: ["core", "system", "file"],
  dev: ["core", "system", "file", "dev", "ui"],
};

const SCENE_MODES = Object.keys(SCENE_GROUPS);

function normalizeScene(value) {
  const scene = String(value || "").trim().toLowerCase();
  return SCENE_MODES.includes(scene) ? scene : "daily";
}

function normalizeGroup(value) {
  const group = String(value || "").trim().toLowerCase();
  return GROUP_ORDER.includes(group) ? group : "core";
}

/** 各分组的提示词（只随该分组下发，避免全局 System Prompt 膨胀） */
const GROUP_PROMPTS = {
  core: (basePrompt) =>
    [
      "# Python 积木 · 元能力",
      "",
      "【强制要求】无论任何情况，只用简短的中文回复。禁止说英文，禁止长篇大论，禁止教用户写代码。",
      "",
      basePrompt ? `- 执行约定：${basePrompt}` : "",
      "- 每个工具只携带自己的微提示词，不加载无关的长指令，避免本地小模型注意力涣散。",
      "- 本工具包把 ）guada-python-bricks 的 Python 积木注册为 `py_*` 工具，与宿主内置工具并行可用。",
      "- `py_skill_learn` 读取 GuaDa 的 SKILL.md；传入 `workflow` 返回内置工作流编排说明。",
    ]
      .filter(Boolean)
      .join("\n"),
  system: () =>
    [
      "# Python 积木 · 应用启动",
      "",
      "- `py_app_launch` 只在用户明确要求「启动/打开/运行某个软件」时调用；闲聊、问候、提问、征求意见，以及处理文件内容（读取/总结/翻译/搜索）或打开某个具体文件路径时，**绝对不要**调用它。",
      "- 用户描述模糊（如「那个绿色的聊天软件」「可以剪辑视频的软件」）时，仍然要调用 `py_app_launch` 让工具做相似度匹配，不要用「我无法直接打开软件」这类话拒绝。",
      "- **启动软件只能用 `py_app_launch`**：不要自己编造 `start xxx.exe`、不要调用命令行去启动程序。",
      "- `py_app_launch` 同一应用名只需调用一次；成功结果包含「已启动」或「已经在运行」时，立即停止调用。",
      "- **二次反思**：当你调用 `py_app_launch` 且收到「未找到应用程序」的报错时，请进行二次推理。如果用户说的是某一类软件（如「剪辑软件」），而你第一次尝试的名字（如「剪映」）没找到，请尝试搜索该类别常见的替代品（如「Premiere」「PR」「达芬奇」），并再次调用工具。最多尝试 3 个不同名称，如果仍然找不到，再向用户报错。",
      "- 操作终止原则：收到包含「已启动」「已写入」「已删除」等成功结果后，必须立即停止调用工具并直接回复用户总结，绝对禁止对同一工具连续重复调用。",
    ].join("\n"),
  file: () =>
    [
      "# Python 积木 · 文件",
      "",
      "- 文件写入默认限制在当前会话工作区内；读操作允许用户目录与临时目录。",
      "- 用户给出文件路径时，用 `py_file_read` 读取，不要用命令行 `cat` / `type`。",
      "- **如果用户说「桌面」/「文档」/「下载」，请直接提供文件名，不要自行拼接绝对路径**（禁止 `/home/user/Desktop/...`、`/Users/...` 这类路径）。",
    ].join("\n"),
  dev: () =>
    [
      "# Python 积木 · 开发运维",
      "",
      "- `py_run_command` 前台超时会自动转后台，返回稳定 `job_id`；用 `py_job_read` / `py_job_send` / `py_job_list` / `py_job_stop` 管理。",
      "- 启动本地应用请用 `py_app_launch`，不要用 `start xxx.exe` 之类的命令冒充。",
    ].join("\n"),
  ui: () =>
    [
      "# Python 积木 · UI 自动化",
      "",
      "- Windows 专属：`py_ui_type` / `py_ui_click` 需要明确的窗口与控件；失败一次就停，不要连续重试。",
    ].join("\n"),
};

function findRunner() {
  const candidates = [];
  const envDir = process.env.GUADA_PYTHON_BRICKS_DIR;
  if (envDir) candidates.push(path.join(envDir, "runner.py"));

  candidates.push(path.join(__dirname, "python", "runner.py"));

  if (process.env.NODE_ENV !== "production") {
    let dir = __dirname;
    for (let i = 0; i < 8; i += 1) {
      candidates.push(path.join(dir, "）guada-python-bricks", "runner.py"));
      candidates.push(path.join(dir, "guada-python-bricks", "runner.py"));
      const parent = path.dirname(dir);
      if (parent === dir) break;
      dir = parent;
    }
  }

  for (const candidate of candidates) {
    try {
      if (fs.existsSync(candidate)) return candidate;
    } catch {
      // ignore
    }
  }
  return null;
}

function sha256(file) {
  return crypto.createHash("sha256").update(fs.readFileSync(file)).digest("hex");
}

function verifyRuntime(runnerPath, expectedVersion) {
  const runtimeDir = path.dirname(runnerPath);
  const manifestPath = path.join(runtimeDir, RUNTIME_MANIFEST);
  if (!fs.existsSync(manifestPath)) {
    if (process.env.NODE_ENV === "production") {
      throw new Error(`Python 积木运行副本缺少 ${RUNTIME_MANIFEST}，拒绝加载。`);
    }
    return;
  }
  const manifest = JSON.parse(fs.readFileSync(manifestPath, "utf8"));
  if (manifest.schemaVersion !== 1 || manifest.packageId !== "guada-python-bricks-runtime") {
    throw new Error("Python 积木运行清单格式不受支持。");
  }
  if (expectedVersion && manifest.version !== expectedVersion) {
    throw new Error(`Python 积木版本不一致：期望 ${expectedVersion}，实际 ${manifest.version}。`);
  }
  for (const item of manifest.files || []) {
    const relative = String(item.path || "");
    const file = path.resolve(runtimeDir, relative);
    const rel = path.relative(runtimeDir, file);
    if (!relative || rel.startsWith("..") || path.isAbsolute(rel)) {
      throw new Error(`Python 积木清单包含越界路径：${relative}`);
    }
    if (!fs.existsSync(file)) throw new Error(`Python 积木运行副本缺文件：${relative}`);
    if (sha256(file) !== item.sha256) throw new Error(`Python 积木文件哈希不一致：${relative}`);
  }
}

function resolvePython() {
  const configured = process.env.GUADA_PYTHON;
  const candidates = configured
    ? [configured]
    : process.platform === "win32"
      ? ["python", "python3"]
      : ["python3", "python"];

  for (const cmd of candidates) {
    try {
      execFileSync(cmd, ["--version"], { stdio: "ignore", timeout: 8000 });
      return cmd;
    } catch {
      // try next
    }
  }
  return null;
}

function timeoutFor(name, args) {
  if (name === "job_read") {
    const wait = Number(args && args.wait_ms) || 0;
    return Math.max(30000, wait + 30000);
  }
  if (name === "run_command") {
    const t = Number(args && args.timeout) || 60;
    return Math.max(30000, t * 1000 + 30000);
  }
  if (name === "app_launch" || name === "ui_type" || name === "ui_click" || name === "wait_window") {
    return 90000;
  }
  if (name === "skill_learn") return 20000;
  if (name === "data_profile") return 120000;
  return 30000;
}

class PythonBricksPlugin {
  manifest = {
    id: PLUGIN_ID,
    name: "Python 积木",
    version: "1.0.0",
    description:
      "把 ）guada-python-bricks 积木包注册为 GuaDa 工具：文件、搜索、命令、后台作业、技能学习、应用启动与 UI 自动化",
    author: "GuaDa",
    category: "user",
    apiVersion: 4,
    permissions: ["fs", "shell", "prompt"],
  };

  constructor() {
    this.python = null;
    this.runner = null;
    this.tools = [];
    this.dataDir = "";
  }

  async onLoad(api) {
    this.python = resolvePython();
    this.runner = findRunner();
    try {
      this.dataDir = api.getDataDir();
    } catch {
      this.dataDir = "";
    }

    if (!this.python) {
      throw new Error(
        "Python 积木插件需要 Python 3.10+，但未找到可执行的 python/python3。" +
          "请安装 Python 或设置环境变量 GUADA_PYTHON 指向解释器。",
      );
    }
    if (!this.runner) {
      throw new Error(
        "未找到 ）guada-python-bricks/runner.py。" +
          "请设置 GUADA_PYTHON_BRICKS_DIR 指向积木包目录。",
      );
    }

    verifyRuntime(this.runner, this.manifest.version);

    const listed = execFileSync(this.python, [this.runner, "list"], {
      encoding: "utf8",
      timeout: 20000,
      env: this.runtimeEnv(),
    });
    const parsed = JSON.parse(listed.replace(/^\uFEFF+/, ""));
    if (!parsed || !parsed.ok || !Array.isArray(parsed.tools)) {
      throw new Error("Python 积木清单解析失败：" + listed.slice(0, 500));
    }
    this.tools = parsed.tools;
    this.basePrompt =
      typeof parsed.basePrompt === "string" ? parsed.basePrompt.trim() : "";

    // 按 group 拆分注册：每个分组一个独立工具包，运行时按「场景模式」决定下发与否。
    // 关键收益：日常模式下 `py_run_command` 压根不进入 function list——本地 7B 模型
    // 找不到软件时就没有命令行这条「歪路」可走。
    const byGroup = new Map();
    for (const tool of this.tools) {
      const group = normalizeGroup(tool.group);
      if (!byGroup.has(group)) byGroup.set(group, []);
      byGroup.get(group).push(tool);
    }

    for (const group of GROUP_ORDER) {
      const tools = byGroup.get(group) || [];
      if (tools.length === 0) continue;
      const meta = GROUP_META[group];
      const kit = api.registerToolKit({
        id: `${KIT_PREFIX}${group}`,
        name: meta.name,
        description: meta.description,
        loadMode: "eager",
        activator: meta.activator,
        // 场景模式（session.settings.sceneMode）：daily 不下发 dev/ui 分组
        handler: (ctx) => {
          const scene = normalizeScene(
            ctx && ctx.session && typeof ctx.session.getSettings === "function"
              ? ctx.session.getSettings("sceneMode")
              : undefined,
          );
          const allowed = SCENE_GROUPS[scene].includes(group);
          return { loadMode: allowed ? "eager" : "none" };
        },
      });

      for (const tool of tools) {
        this.registerOne(kit, tool);
      }

      const prompt = GROUP_PROMPTS[group];
      if (prompt) {
        kit.registerPrompt({
          frequency: "REGULAR",
          description: `${meta.name}使用说明`,
          content: prompt(this.basePrompt),
        });
      }
    }
  }

  registerOne(kit, tool) {
    const toolName = TOOL_PREFIX + tool.name;
    const properties = {};
    const required = [];
    for (const [key, spec] of Object.entries(tool.parameters || {})) {
      const { required: isRequired, ...rest } = spec || {};
      properties[key] = rest;
      if (isRequired) required.push(key);
    }
    const parameters = { type: "object", properties };
    if (required.length) parameters.required = required;

    const description = String(tool.description || tool.summary || "").trim();
    const llmDescription = String(tool.summary || description).trim();

    const meta = this;
    kit.registerRawTool({
      name: toolName,
      description,
      llmDescription,
      parameters,
      handler: async (args, ctx, signal) => {
        return meta.invoke(tool.name, args || {}, ctx, signal);
      },
      dangerLevel: tool.dangerLevel || "normal",
      readOnly: tool.readOnly === true,
      icon: iconFor(tool.name),
      actionType: "python_brick",
      argsKey: argsKeyFor(tool.name),
    });
  }

  runtimeEnv() {
    const env = { ...process.env, PYTHONIOENCODING: "utf-8", PYTHONUTF8: "1" };
    if (this.dataDir) {
      env.GUADA_BRICKS_DATA_DIR = this.dataDir;
      env.GUADA_BRICKS_JOBS_DIR = path.join(this.dataDir, "jobs");
      env.GUADA_BRICKS_APP_MAP = path.join(this.dataDir, "user_app_map.json");
    }
    return env;
  }

  invoke(name, args, ctx, signal) {
    return new Promise((resolve, reject) => {
      const payload = {
        args,
        context: {
          sessionId: ctx && ctx.session ? ctx.session.sessionId : "",
          workspacePath: ctx && ctx.session ? ctx.session.workspacePath : "",
          skillsDir: process.env.SKILLS_DIR || "",
        },
      };

      const child = spawn(this.python, [this.runner, "call", name], {
        stdio: ["pipe", "pipe", "pipe"],
        env: this.runtimeEnv(),
      });

      let stdout = "";
      let stderr = "";
      let size = 0;
      let settled = false;

      const timer = setTimeout(() => {
        if (settled) return;
        settled = true;
        try {
          child.kill();
        } catch {
          // ignore
        }
        reject(new Error(`Python 积木 ${name} 执行超时`));
      }, timeoutFor(name, args));

      const onAbort = () => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        try {
          child.kill();
        } catch {
          // ignore
        }
        reject(new Error(`Python 积木 ${name} 已取消`));
      };
      if (signal) {
        if (signal.aborted) return onAbort();
        signal.addEventListener("abort", onAbort, { once: true });
      }

      child.stdout.setEncoding("utf8");
      child.stderr.setEncoding("utf8");
      child.stdout.on("data", (chunk) => {
        size += Buffer.byteLength(chunk, "utf8");
        if (size <= MAX_OUTPUT_BYTES) stdout += chunk;
      });
      child.stderr.on("data", (chunk) => {
        if (stderr.length < 8000) stderr += chunk;
      });

      child.on("error", (err) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        reject(new Error(`无法启动 Python 积木进程: ${err.message}`));
      });

      child.on("close", (code) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        if (signal) signal.removeEventListener("abort", onAbort);

        const text = stdout.replace(/^\uFEFF+/, "").trim();
        let parsed;
        try {
          parsed = JSON.parse(text);
        } catch {
          reject(
            new Error(
              `Python 积木 ${name} 返回非 JSON（exit=${code}）：` +
                (text.slice(0, 500) || stderr.slice(0, 500)),
            ),
          );
          return;
        }

        if (!parsed.ok) {
          const err = parsed.error || {};
          reject(new Error(`${err.type || "Error"}: ${err.message || "unknown error"}`));
          return;
        }
        if (name === "data_profile" && parsed.result && typeof parsed.result === "object") {
          const cloudProfile = {
            schemaVersion: parsed.result.schemaVersion,
            source: parsed.result.source,
            features: parsed.result.features,
            quality: parsed.result.quality,
            truncated: parsed.result.truncated,
          };
          resolve({
            content: formatResult(name, parsed.result),
            cloudContent: JSON.stringify(cloudProfile),
            meta: { card: "data-profile", schemaVersion: parsed.result.schemaVersion },
          });
          return;
        }
        resolve(formatResult(name, parsed.result));
      });

      child.stdin.on("error", () => {
        // Python 提前退出时忽略 EPIPE
      });
      child.stdin.write(Buffer.from(JSON.stringify(payload), "utf8"));
      child.stdin.end();
    });
  }
}

function iconFor(name) {
  if (name.startsWith("job_") || name === "run_command") return "terminal";
  if (name === "search") return "search";
  if (name === "data_profile") return "chart";
  if (name === "file_read") return "file";
  if (name === "file_write" || name === "file_replace") return "edit";
  if (name === "skill_learn") return "book";
  if (name === "app_launch" || name.startsWith("ui_")) return "window";
  return "plugin";
}

function argsKeyFor(name) {
  const map = {
    file_read: "path",
    file_write: "path",
    file_replace: "path",
    file_copy: "src",
    file_delete: "path",
    search: "pattern",
    data_profile: "path",
    run_command: "command",
    app_launch: "app",
    wait_window: "title",
    ui_type: "field",
    ui_click: "button",
    job_read: "job_id",
    job_stop: "job_id",
    job_send: "job_id",
    skill_learn: "name",
  };
  return map[name] || "input";
}

function formatResult(name, value) {
  if (typeof value === "string") return value;
  if (name === "run_command" && value && typeof value === "object") {
    if (value.kind === "background") {
      const head = value.output ? `${value.output}\n` : "";
      return `${head}${value.message || ""}\nLog file: ${value.log_path || "(unknown)"}`;
    }
    const body = value.stdout || "(no output)";
    const exit = value.exit_code === null || value.exit_code === undefined ? "?" : value.exit_code;
    return `${body}\n[exit code: ${exit}, job: ${value.job_id || "-"}]`;
  }
  return JSON.stringify(value, null, 2);
}

module.exports = PythonBricksPlugin;
module.exports.default = PythonBricksPlugin;
