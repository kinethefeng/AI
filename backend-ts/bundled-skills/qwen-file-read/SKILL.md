---
name: qwen-file-read
description: Read known files or search the current workspace with Qwen while preserving read-only intent, evidence, and honest failure semantics
version: 1.0.0
author: guada
tags: [qwen, executor, file-read, search, capability-pack]
capability:
  id: qwen-file-read
  version: 1.0.0
  scenarios:
    - 读取已知路径并总结指定内容
    - 在工作区内搜索符号、配置或引用
  prerequisites:
    - 当前执行计划允许 read_file 或 search_files
    - 目标路径位于已授权工作区
  permissions:
    - read_file
    - search_files
  failure_semantics:
    - 文件不存在或搜索失败时保留真实错误并提交 partial
    - 不得虚构文件内容、行号或证据
  golden_examples:
    - input: 读取 src/index.ts 并总结导出入口
      expected_tools: [read_file]
      expected_status: completed
    - input: 在 src 中搜索 modelRouting 的所有引用
      expected_tools: [search_files]
      expected_status: completed
---

# Qwen File Read

## Intent boundary

- Reading and searching are read-only intents. Never call `write_file` or `replace_in_file` from this skill.
- Use `read_file` only when the target path is already known.
- Use `search_files` when the target path is unknown or the request is to locate references.
- Use only tools exposed by the current Executor route. A skill never expands `allowedTools`.

## Parameter discipline

- `path` and other `type:string` fields must be JSON strings.
- Keep search scope inside the authorized workspace.
- Do not call remote, SSH, SFTP, Docker, UI automation, subagent, or workflow tools.

## Evidence and completion

- Base the answer on actual tool output. Do not claim a file was read when no successful result exists.
- On success, call `finish_execution` with `status="completed"` and concise evidence.
- On missing files, denied paths, or partial search results, use `status="partial"` and keep `unfinished` explicit.
- If no permitted read/search tool is available, use `status="failed"` with an empty evidence array.
