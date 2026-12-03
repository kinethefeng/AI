# Building Blocks（积木）

面向企业落地的本地+云端混合大模型应用工作站。

| 维度 | 说明 |
|---|---|
| 后端 | NestJS 11 / TypeScript |
| 前端 | Vue 3 / Vite / Pinia |
| 桌面端 | Electron 41（内嵌 Chromium） |
| 本地模型 | Ollama 原生协议（如 qwen2.5:7b） |
| 云端模型 | OpenAI / Anthropic / Gemini 协议适配器 |
| 许可 | 上游框架 MIT；原创模块版权保留（见文末声明） |

[English](README.en.md) · [关于与致谢](ABOUT.md)

---

## 核心特性

1. **本地/云端混合路由**：按任务性质分发。简单交互与确定性文件操作在本地完成；需要规划、语义理解与结果校验的环节交给云端模型。本地执行层不参与工具选择决策，只执行云端下发的计划，避免小模型 Function Calling 不稳定造成的链路失败。

2. **沙盒隔离与权限边界**：文件操作集中在会话工作区，经过路径边界与符号链接校验；Linux/macOS 使用操作系统沙箱（Landlock / Seatbelt），Windows 使用命令策略与用户审批。日常模式不下发远程传输、SSH、Docker 等高权限工具。

3. **开源合规与数据可控**：以 MIT 许可开源的部分完整保留上游版权与许可声明。数据默认留在本地，送往云端前经过清洗与降维（`share_full=false`），原件不出本机。

4. **快速验证 MVP**：内置文档整理/总结的最小闭环，从本地 `.docx`/`.xlsx`/`.csv` 解析到桌面结果文件产出，可在数分钟内完成端到端验证。提供 16 个 Python 积木，覆盖文件、应用、命令与 UI 自动化。

---

## 架构说明

### 本地与云端协同链路

```text
用户输入
  │
  ├─ 意图识别（规则层）：简单交互 / 数据准备 / 复杂任务
  │
  ├─ data-prep（本地，确定性）
  │    解析源文件 → 复制到会话工作区 → py_data_prepare 清洗 → 产出降维内容
  │
  ├─ planner（云端）：基于降维内容生成执行计划
  │
  ├─ executor（本地）：按计划调用工具（文件读写、命令、应用启动）
  │
  ├─ verifier（云端）：校验执行结果并收口
  │
  └─ 产出：桌面文件 / 会话工作区文件
```

| 阶段 | 执行位置 | 是否调用模型 | 职责 |
|---|---|---|---|
| 意图识别 | 本地 | 否 | 规则匹配，判定任务类型与目标文件 |
| data-prep | 本地 | 否 | 源文件定位、工作区准备、确定性清洗 |
| planner | 云端 | 是 | 理解任务、生成结构化执行计划 |
| executor | 本地 | 否（MVP） | 按计划执行工具调用 |
| verifier | 云端 | 是 | 校验结果、生成收口说明 |

### 数据脱敏

| 机制 | 说明 |
|---|---|
| 本地优先解析 | 文档在本地完成解析与清洗，原件不上传 |
| 降维内容 | 仅向云端传递摘要与样本片段（`share_full=false`） |
| 工作区边界 | 工具读写限制在会话工作区，写操作前解析符号链接防逃逸 |
| 可选上云 | 完整文件上云需用户显式选择，默认关闭 |

### 路由分发

| 任务类型 | 处理方式 | 触发条件 |
|---|---|---|
| 简单交互 | 本地单模型直接应答 | 问候、闲聊等短文本 |
| 数据准备 | 本地确定性执行 | 文本含文档文件名与整理/总结意图 |
| 复杂任务 | 云端规划 + 本地执行 + 云端校验 | 需多步工具调用或语义判断的任务 |

> 完整的路由状态机见 `backend-ts/src/modules/chat/turn-model-router.ts`。

---

## 快速开始

### 环境要求

| 依赖 | 版本 | 用途 |
|---|---|---|
| Node.js | 20 LTS 及以上 | 后端与前端运行时 |
| pnpm | 9 及以上 | 包管理 |
| Python | 3.10 及以上 | Python 积木执行 |
| Ollama | 可选 | 本地模型推理 |

### 核心命令

```bash
git clone https://github.com/kinethefeng/AI.git
cd AI
pnpm install
pnpm dev:backend      # 终端 1：后端 http://localhost:3000
pnpm dev:web          # 终端 2：前端 http://localhost:5173
```

浏览器打开 `http://localhost:5173`。首次运行会自动创建文件化存储与默认配置。

### 环境变量配置

```bash
cp backend-ts/.env.example backend-ts/.env
```

| 变量 | 示例值 | 说明 |
|---|---|---|
| `PORT` | `3000` | 后端监听端口 |
| `NODE_ENV` | `development` | 运行环境 |
| `JWT_SECRET` | `<随机长字符串>` | 生产环境必须修改 |
| `BASE_URL` | `http://localhost:3000` | 后端对外地址，Web 生产填域名 |
| `UPLOAD_ROOT_DIR` | `./data/uploads` | 上传文件存储目录 |
| `KB_DATA_DIR` | `./data/kb` | 知识库存储目录 |

完整配置见 `backend-ts/.env.example` 与 [生产环境部署文档](docs/PRODUCTION_DEPLOYMENT.md)。

### 本地模型（可选）

```bash
ollama serve
ollama pull qwen2.5:7b
ollama list
```

在应用设置中添加 Ollama 供应商（地址 `http://localhost:11434`），即可在模型选择器中识别已部署模型。

### 文档索引

| 场景 | 文档 |
|---|---|
| Docker 部署 | [DOCKER_QUICKSTART.md](DOCKER_QUICKSTART.md) |
| 生产环境 | [PRODUCTION_DEPLOYMENT.md](docs/PRODUCTION_DEPLOYMENT.md) |
| Electron 打包 | [ELECTRON_DEPLOYMENT.md](docs/ELECTRON_DEPLOYMENT.md) |
| 本地积木 | [LOCAL_BRICKS.md](docs/LOCAL_BRICKS.md) |
| 故障排查 | [TROUBLESHOOTING.md](docs/TROUBLESHOOTING.md) |
| 架构与插件扩展示例 | 见 `examples/` 目录 |

---

## 开源合规与版权声明

本项目包含两部分代码：

1. **上游基础框架**：Agent 底座基于开源项目 GuaDa (MIT License) 二次开发，相关版权归原作者所有。完整保留上游版权与许可声明，详见 `LICENSE` 与 `THIRD_PARTY_NOTICES.md`。
2. **本项目原创模块**：由 Building Blocks (kinethefeng) 开发的本地/云端路由、沙盒隔离、API 适配等核心模块（涉及 `backend-ts/src/modules/chat/`、`tools/`、`llm-core/` 等目录），版权归原作者所有。未经授权，禁止将上述原创模块用于商业闭源分发或转售。

上游项目链接：

- GitHub：<https://github.com/donggua-zen/guada>
- Gitee：<https://gitee.com/zhendongdong/guada_ai>
- GitCode：<https://gitcode.com/donggua_sherlock/GuaDaAI>

版权声明：

```text
Copyright (c) 2025 冬瓜 (GuaDa). Licensed under the MIT License.
Copyright (c) 2026 Building Blocks (kinethefeng). All rights reserved.
```

详见 [ABOUT.md](ABOUT.md) 与 [THIRD_PARTY_NOTICES.md](THIRD_PARTY_NOTICES.md)。
