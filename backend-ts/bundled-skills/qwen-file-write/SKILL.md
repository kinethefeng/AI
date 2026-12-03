---
name: qwen-file-write
description: Create, append, or precisely replace local file content with Qwen using mutually exclusive write intents and string-only parameters
version: 1.0.0
author: guada
tags: [qwen, executor, file-write, replace, capability-pack]
capability:
  id: qwen-file-write
  version: 1.0.0
  scenarios:
    - 新建文件或直接追加已知内容
    - 对已知文本执行精确替换
  prerequisites:
    - 当前执行计划允许 write_file 或 replace_in_file
    - 目标路径位于已授权工作区
  permissions:
    - write_file
    - replace_in_file
  failure_semantics:
    - 写入或替换失败时保留真实错误并提交 partial
    - 不得先读取再写入，除非执行计划明确要求
    - 不得覆盖无关代码或伪造成功证据
  golden_examples:
    - input: 新建 notes.md 并写入本次计划摘要
      expected_tools: [write_file]
      expected_status: completed
    - input: 把 src/app.ts 中的旧模型名替换为新模型名
      expected_tools: [replace_in_file]
      expected_status: completed
---

# Qwen File Write

## Mutually exclusive intents

- New file or direct append: use `write_file`.
- Exact replacement of known text: use `replace_in_file`.
- Do not call `read_file` first for a write or replace task unless the plan explicitly requires it.
- Never combine write and replace intents in one step.

## Parameter discipline

- `content` must be a JSON string. Arrays or objects must be serialized into JSON text before being passed.
- `path`, `old_text`, and `new_text` must be JSON strings.
- Replacement text must match exactly; do not guess missing context.
- Keep all paths inside the authorized workspace.

## Evidence and completion

- Use actual tool results as evidence. Never claim a write succeeded when the tool returned an error.
- On success, call `finish_execution` with `status="completed"`.
- On partial completion, permission denial, or failed replacement, use `status="partial"` and list unfinished work.
- If no permitted write tool is available, use `status="failed"` with an empty evidence array.
