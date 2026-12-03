# Building Blocks

An enterprise-ready workstation for hybrid local and cloud large model applications.

| Dimension | Description |
|---|---|
| Backend | NestJS 11 / TypeScript |
| Frontend | Vue 3 / Vite / Pinia |
| Desktop | Electron 41 (embedded Chromium) |
| Local models | Ollama native protocol (e.g. qwen2.5:7b) |
| Cloud models | OpenAI / Anthropic / Gemini protocol adapters |
| License | Upstream framework under MIT; original modules rights reserved (see notice below) |

[中文](README.md) · [About & Attribution](ABOUT.md)

---

## Core Features

1. **Hybrid local/cloud routing**: Tasks are dispatched by nature. Simple interactions and deterministic file operations run locally; planning, semantic understanding and result verification are delegated to cloud models. The local execution layer does not decide which tools to call — it executes the plan issued by the cloud, avoiding chain failures caused by unreliable Function Calling in small models.

2. **Sandbox isolation and permission boundaries**: File operations are confined to the session workspace and validated against path boundaries and symbolic links. Linux/macOS use OS-level sandboxes (Landlock / Seatbelt); Windows uses command policies and user approval. High-privilege tools such as remote transfer, SSH and Docker are withheld in daily mode.

3. **Open source compliance and data control**: Portions released under the MIT license retain full upstream copyright and license notices. Data stays on the local machine by default; before being sent to the cloud it is cleaned and reduced (`share_full=false`), so original files never leave the host.

4. **Fast MVP validation**: A built-in document summarization loop covers the full path from parsing local `.docx`/`.xlsx`/`.csv` files to producing a result file on the desktop, enabling end-to-end verification within minutes. Sixteen Python bricks cover files, applications, commands and UI automation.

---

## Architecture

### Local and Cloud Collaboration Pipeline

```text
User input
  │
  ├─ Intent recognition (rule layer): simple interaction / data prep / complex task
  │
  ├─ data-prep (local, deterministic)
  │    Locate source → copy into session workspace → py_data_prepare cleaning → reduced content
  │
  ├─ planner (cloud): generate an execution plan from reduced content
  │
  ├─ executor (local): invoke tools per plan (file I/O, commands, application launch)
  │
  ├─ verifier (cloud): validate results and finalize
  │
  └─ Output: desktop file / session workspace file
```

| Stage | Location | Model call | Responsibility |
|---|---|---|---|
| Intent recognition | Local | No | Rule matching; determine task type and target file |
| data-prep | Local | No | Source location, workspace staging, deterministic cleaning |
| planner | Cloud | Yes | Understand the task and produce a structured execution plan |
| executor | Local | No (MVP) | Execute tool calls according to the plan |
| verifier | Cloud | Yes | Validate results and produce the closing statement |

### Data Minimization

| Mechanism | Description |
|---|---|
| Local-first parsing | Documents are parsed and cleaned locally; originals are not uploaded |
| Reduced content | Only summaries and sample fragments are sent to the cloud (`share_full=false`) |
| Workspace boundary | Tool reads/writes are restricted to the session workspace; symbolic links are resolved before writes to prevent escape |
| Opt-in cloud upload | Uploading full files requires explicit user consent and is off by default |

### Routing

| Task type | Handling | Trigger |
|---|---|---|
| Simple interaction | Local single-model reply | Greetings, small talk and other short text |
| Data preparation | Local deterministic execution | Text contains a document filename with an organize/summarize intent |
| Complex task | Cloud planning + local execution + cloud verification | Tasks requiring multiple tool calls or semantic judgment |

> The full routing state machine is implemented in `backend-ts/src/modules/chat/turn-model-router.ts`.

---

## Quick Start

### Requirements

| Dependency | Version | Purpose |
|---|---|---|
| Node.js | 20 LTS or later | Backend and frontend runtime |
| pnpm | 9 or later | Package manager |
| Python | 3.10 or later | Python brick execution |
| Ollama | Optional | Local model inference |

### Core Commands

```bash
git clone https://github.com/kinethefeng/AI.git
cd AI
pnpm install
pnpm dev:backend      # Terminal 1: backend http://localhost:3000
pnpm dev:web          # Terminal 2: frontend http://localhost:5173
```

Open `http://localhost:5173` in a browser. On first run, file-based storage and default configuration are created automatically.

### Environment Configuration

```bash
cp backend-ts/.env.example backend-ts/.env
```

| Variable | Example | Description |
|---|---|---|
| `PORT` | `3000` | Backend listening port |
| `NODE_ENV` | `development` | Runtime environment |
| `JWT_SECRET` | `<random long string>` | Must be changed in production |
| `BASE_URL` | `http://localhost:3000` | Public backend address; use a domain in web production |
| `UPLOAD_ROOT_DIR` | `./data/uploads` | Upload storage directory |
| `KB_DATA_DIR` | `./data/kb` | Knowledge base storage directory |

See `backend-ts/.env.example` and the [Production Deployment Guide](docs/PRODUCTION_DEPLOYMENT.md) for the full configuration.

### Local Models (Optional)

```bash
ollama serve
ollama pull qwen2.5:7b
ollama list
```

Add an Ollama provider in application settings (address `http://localhost:11434`) to have deployed models detected in the model selector.

### Documentation Index

| Scenario | Document |
|---|---|
| Docker deployment | [DOCKER_QUICKSTART.md](DOCKER_QUICKSTART.md) |
| Production environment | [PRODUCTION_DEPLOYMENT.md](docs/PRODUCTION_DEPLOYMENT.md) |
| Electron packaging | [ELECTRON_DEPLOYMENT.md](docs/ELECTRON_DEPLOYMENT.md) |
| Local bricks | [LOCAL_BRICKS.md](docs/LOCAL_BRICKS.md) |
| Troubleshooting | [TROUBLESHOOTING.md](docs/TROUBLESHOOTING.md) |
| Architecture & plugin extension examples | See the `examples/` directory |

---

## Open Source Compliance and Copyright Notice

This project contains two parts:

1. **Upstream framework**: The Agent foundation is a derivative work of the open-source project GuaDa (MIT License). All related copyrights belong to the original authors. The upstream copyright and license notices are preserved in full; see `LICENSE` and `THIRD_PARTY_NOTICES.md`.
2. **Original modules of this project**: Core modules developed by Building Blocks (kinethefeng), including local/cloud routing, sandbox isolation and API adaptation (under `backend-ts/src/modules/chat/`, `tools/`, `llm-core/`, etc.), are copyrighted by their author. Without authorization, these original modules may not be used for commercial closed-source distribution or resale.

Upstream project links:

- GitHub: <https://github.com/donggua-zen/guada>
- Gitee: <https://gitee.com/zhendongdong/guada_ai>
- GitCode: <https://gitcode.com/donggua_sherlock/GuaDaAI>

Copyright notice:

```text
Copyright (c) 2025 冬瓜 (GuaDa). Licensed under the MIT License.
Copyright (c) 2026 Building Blocks (kinethefeng). All rights reserved.
```

See [ABOUT.md](ABOUT.md) and [THIRD_PARTY_NOTICES.md](THIRD_PARTY_NOTICES.md).
