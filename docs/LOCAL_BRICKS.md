# Building Blocks Python Bricks — 本地化安全执行引擎

> 让 AI 真正“动手”的底层积木库。零云端依赖，全部在本机完成：自然语言 → 意图识别 → 积木执行 → 结果回执。
>
> 本文整理的是**当前实际运行链路**与近期新增的需求实现。源码权威目录为仓库根下的 `）guada-python-bricks/`，运行时加载的是插件安装副本。

---

## 1. 运行链路与目录职责

```text
用户输入
   │
   ├── Level 1：NestJS 正则短路（DirectLaunchService → runner.py handle）  ──┐
   │                                                                        │
   └── Level 2：Agent Loop → 模型 Function Calling → python-bricks 插件 ─────┤
                                                                            ▼
                                                      runner.py（stdin/stdout JSON 信封）
                                                      actions: list / call / prompt / sanitize / direct / handle / filter
                                                                            │
                                                      brick_registry.py → 具体积木 → security.py
                                                                            │
                                                                      本地 Windows 系统
```

| 位置 | 作用 |
|---|---|
| `）guada-python-bricks/` | 权威源码：`runner.py`、`brick_registry.py`、`app_launch.py`、`smart_file_searcher.py`、`security.py` 及各积木文件 |
| `plugins/python-bricks/` | 插件源码：`manifest.json` + `index.js`（分组元数据 `GROUP_META`、工具套件、系统提示词） |
| `backend-ts/data/plugins/python-bricks/` | 运行时安装副本；后端实际加载这里的文件，`.gd-source = local:../plugins/python-bricks` |
| `backend-ts/.env` | `PORT=3000`、`PLUGINS_USER_DIR=./data/plugins` |
| `frontend/src/components/debug/LocalDebugPage.vue` | 本地调试页：气泡渲染、快捷选项 chips、错误兜底、45s 看门狗 |

重要：后端**不会**自动同步本地源插件。修改 `plugins/python-bricks/` 或 Python 源码后，必须把文件复制到 `backend-ts/data/plugins/python-bricks/`，再触发重载：

```powershell
curl -X POST http://127.0.0.1:3000/api/v1/plugins/reload/python-bricks
```

或者从插件页重新安装 `local:../plugins/python-bricks` 源。只重启后端不解决副本过期问题。

---

## 2. 需求实现对照（近期新增）

| 用户要求 | 实现位置 | 关键机制 | 状态 |
|---|---|---|---|
| 应用找不到时二次反思 | `runner.py` 的 `MICRO_PROMPTS["app_launch"]`、`brick_registry.py` 描述、`index.js` system 提示词 | 类别词（如“剪辑软件”）首次失败后改试 Premiere / PR / 达芬奇；最多 3 个不同名称；类别失败回交模型而非直接报错 | 已实现，运行时提示词已校验 |
| “PS”误匹配 UWP 示例程序 | `smart_file_searcher.py` | 黑名单 `sample / tools for / documentation / uwp / uninstall`；缩写别名 `PS → Photoshop` 得 1.0 且优先级置顶；注册表阈值 0.85；无可执行文件的条目丢弃 | 实测 PS 命中 `Photoshop.exe` |
| 崩溃报告被当成主程序 | `smart_file_searcher.is_launchable_exe()` + `app_launch.py` | 文件名含 `crash / report / update / uninstall / setup / help / readme` 全链路丢弃；目录内按目录名 token 选主 exe | 实测 `AdobeCrashReport.exe` 被拦截 |
| 模型给出 Linux 路径 | `smart_file_searcher.resolve_user_path()` / `resolve_model_path()`、`file_read.py` | `/home/<u>/Desktop/…`、`/Users/…`、`/Desktop/…` 统一映射到 `~/Desktop/…`；裸文件名在桌面/文档/下载兜底查找 | 实测映射正确 |
| 口语化应用名（`腾讯QQ呗`） | `app_launch.clean_app_name()` | 去 `呗/吧/呀/呢/哦/嘛/啦`、`帮我`、`一下`、`把X打开`；`帮我把微信打开一下吧 → 微信` | 7 组用例通过 |
| 只吐 JSON 不调工具 | `runner.py filter_model_output()` + `agent-engine.service.ts` | 识别 `{"name":` / `"arguments":`，丢弃该条消息、注入隐藏系统指令要求标准 Function Calling；重跑限 10s | 桩函数与正则校验通过 |
| 本地模型长时间无响应 | `agent-engine.service.ts` | Ollama / 本机地址供应商 20s 硬超时；`abort()` 上游流；`turn_end(finishReason=timeout)` + 明确兜底消息 | 包装器实测 513ms 收口；端到端未复现（模型已恢复） |
| 前端“执行中”卡死 | `LocalDebugPage.vue` | 45s 看门狗 + `waitUntilIdle` 45s；超时后灰字提示并调用 `cancelResponse()` 中止后端回合 | lint / vue-tsc 通过 |
| 流中断留下半截气泡 | `LocalDebugPage.vue` | 无 `turn/finish` 即判异常中断：正文置灰、追加“（模型输出异常中断，未产生最终结果）” | 逻辑校验通过 |
| 半截单词垃圾输出 | `LocalDebugPage.vue isGarbageText()` | 单个无标点英文单词、且无工具调用卡片 → 丢弃，显示灰色“【系统拦截】…”占位 | 8 组用例通过 |
| daily 模式出现远程工具 | `tool-subset.util.ts` + `prompt-assembler.service.ts` | daily/analysis 显式拒绝 `remote_transfer`、`ssh_*`、`docker_*`；全局 System Prompt 注入“本地 Windows 助手”硬约束 | 27/27 单测通过 |
| `1111` / `???` 无意义输入 | `launch-intent.util.ts`、`DirectLaunchService`、`chat.controller.ts` | 入口直接落固定回执，不建流、不调模型 | HTTP 端到端通过 |
| 多匹配只能看纯文本 | `runner.py`、`DirectLaunchService`、`LocalDebugPage.vue` | 回执附 `options` 数组 + `【可选项】` 标记；输入框上方渲染可点击 chips，点击补“打开 X” | 桩信封与前端解析验证 |
| 中英混杂 / 长篇解释 | `brick_registry.py REPLY_LANGUAGE_RULE`、`runner.py BASE_PROMPT`、`index.js` core | 工具描述与微提示词最顶部强制：“只用简短的中文回复，禁止英文/长篇/教写代码” | 运行时 16 个工具均已校验 |
| 工具分组与场景加载 | `plugins/python-bricks/index.js` | 5 个套件：`python_bricks_core / system / file / dev / ui`；daily 只下发 core/system/file，dev 才放开 dev/ui | 运行时 5 个 kit 已校验 |

---

## 3. 内置工具清单（16 个）

| 工具 | 功能 | 主要安全约束 |
|---|---|---|
| `py_app_launch` | 智能查找并启动本地应用 | 进程防抖、物理 exe 黑名单、多匹配反问、缩写优先 |
| `py_file_read` / `py_file_write` / `py_file_replace` | 读写与替换文本 | 路径符号链接校验、用户目录限制、100MB 上限 |
| `py_file_copy` / `py_file_delete` | 复制与删除文件 | 路径边界校验 |
| `py_search` | 本机文件/应用搜索 | 阈值过滤、黑名单 |
| `py_run_command` | 执行系统命令 | 命令白名单；仅 dev 场景下发 |
| `py_wait_window` / `py_ui_click` / `py_ui_type` | 窗口等待与 UI 自动化 | 字段/按钮白名单；仅 dev 场景下发 |
| `py_job_read` / `py_job_list` / `py_job_stop` / `py_job_send` | 后台作业管理 | 隔离运行、审计日志 |
| `py_skill_learn` | 从本地资料学习技能 | 本地目录限制 |

---

## 4. 开发与调试流程

### 启动服务（项目根目录）

PowerShell 5.1 不支持 `&&`，使用以下任一方式：

```powershell
# 方式一：根目录现成脚本（推荐）
pnpm dev:backend
pnpm dev:web

# 方式二：分两步
cd frontend
pnpm dev

# 方式三：分号连接
cd frontend; pnpm dev
```

前端默认 `http://127.0.0.1:5173`，后端 `http://127.0.0.1:3000`（`/api` 由 Vite 代理）。本地模型需要 Ollama 常驻：

```powershell
ollama serve
ollama list     # 确认 qwen2.5:7b 已拉取
```

### 改代码后如何生效

1. 改 `）guada-python-bricks/*.py`：插件每次调用 `runner.py` 都会读最新文件；但**工具描述/微提示词**在插件加载时缓存，需要重载插件。
2. 改 `plugins/python-bricks/index.js`：先复制到 `backend-ts/data/plugins/python-bricks/index.js`，再重载。
3. 重载：`POST /api/v1/plugins/reload/python-bricks`。
4. `backend-ts/src/**/*.ts` 由 ts-node-dev 监听，保存后自动重启。

### 常用校验

```powershell
# Python 语法
cd ）guada-python-bricks
python -m py_compile runner.py app_launch.py smart_file_searcher.py brick_registry.py file_read.py

# 后端
cd ..\backend-ts
npx tsc --noEmit -p tsconfig.json
npx jest --runTestsByPath src/modules/plugins/prompt-assembler.service.spec.ts

# 前端
cd ..\frontend
npx eslint src/components/debug/LocalDebugPage.vue
npx vue-tsc --noEmit
```

验证插件运行时状态：

```powershell
curl http://127.0.0.1:3000/api/v1/plugins/python-bricks/contributions?lang=zh
curl http://127.0.0.1:3000/api/v1/plugins/tool-displays?lang=zh
```

---

## 5. 安全约束

- 所有文件操作经过 `security.py`：路径边界、符号链接、大小写、单文件大小限制。
- 命令执行走白名单；`run_command` 与 UI 工具只在日常模式之外（dev）下发。
- 日常模式绝对不下发 `remote_transfer`、`ssh_*`、`docker_*`；System Prompt 明确声明“你是本地 Windows 电脑的操作助手”。
- 可执行文件物理黑名单：`crash / report / update / uninstall / setup / help / readme`，即使唯一命中也丢弃。
- 引擎默认只在本机运行，不要暴露到公网。

---

## 6. 常见问题

| 现象 | 原因与处理 |
|---|---|
| 新增 kit / 提示词不生效 | 后端加载的是 `backend-ts/data/plugins/python-bricks` 的副本。复制源码过去并调用 reload。 |
| “打开 PS”拉起崩溃报告 | 确认 `is_launchable_exe()` 生效；目录内应选中 `Photoshop.exe`。 |
| 一直“执行中” | 前端 45s 会强制收口；后端本地模型 20s 超时。若仍卡住，检查 Ollama 是否监听 `11434`，以及 `pnpm dev:backend` 进程是否存活。 |
| `cd frontend && pnpm dev` 报 `ParserError` | PowerShell 5.1 不支持 `&&`。改用分号、两步执行，或根目录 `pnpm dev:web`。 |
| 模型输出 `nostalgianlp_launch_app {"app": "QQ"}` 之类乱码 | `filter_model_output` 与 Agent 空包弹拦截会截断；重跑仍失败会落“本地模型响应超时”提示。 |

---

## 7. 验收记录（最近一轮）

| 检查项 | 结果 |
|---|---|
| `python -m py_compile`（5 个 Python 文件） | 通过 |
| `tsc --noEmit`（backend-ts） | 通过 |
| `vue-tsc --noEmit`（frontend） | 通过 |
| `eslint LocalDebugPage.vue` | 通过 |
| `jest`：`prompt-assembler` / `launch-intent` / `tool-subset` | 通过（9/9、27/27） |
| 插件贡献接口 | 16 个工具、5 个 kit、语言死命令与二次反思提示词均在线 |
| 真实对话回归 | Ollama 恢复后 4s 返回 `finishReason: stop` |
