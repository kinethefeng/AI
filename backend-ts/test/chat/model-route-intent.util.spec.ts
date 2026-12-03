/// <reference types="jest" />

import { describe, expect, it } from "@jest/globals";
import type { Message } from "../../src/common/types/conversation.types";
import { TokenizerService } from "../../src/common/utils/tokenizer.service";
import { TokenMeterService } from "../../src/modules/chat/token-meter.service";
import {
  isSimpleInteraction,
  projectLightweightHistory,
  selectRecentUserTurns,
} from "../../src/modules/chat/model-route-intent.util";

function user(id: string, text: string): Message {
  return {
    id,
    role: "user",
    kind: "user",
    source: { kind: "user" },
    metadata: {},
    content: [{ type: "text", text }],
  };
}

function assistant(id: string, text: string): Message {
  return {
    id,
    role: "assistant",
    kind: "model",
    source: { kind: "model", provider: "test", model: "test" },
    metadata: {},
    content: [{ type: "text", text }],
  };
}

function turns(count: number): Message[] {
  const history: Message[] = [];
  for (let turn = 1; turn <= count; turn += 1) {
    history.push(user(`u-${turn}`, `query-${turn}-${"x".repeat(200)}`));
    history.push(assistant(`a-${turn}`, `reply-${turn}-${"y".repeat(200)}`));
  }
  return history;
}

describe("简单任务上下文滑动窗口", () => {
  it("只对简单交互启用裁剪，复杂代码和多表分析保持完整上下文", () => {
    expect(isSimpleInteraction("打开腾讯QQ")).toBe(true);
    expect(isSimpleInteraction("你好")).toBe(true);
    expect(isSimpleInteraction("今天天气怎么样")).toBe(true);
    expect(isSimpleInteraction("请重构项目代码并补充测试")).toBe(false);
    expect(isSimpleInteraction("读取多个表格并进行数据分析")).toBe(false);
    expect(isSimpleInteraction("x".repeat(161))).toBe(false);
  });

  it("只保留最近 3 轮且始终包含当前 Query", () => {
    const history = turns(7);
    const selected = selectRecentUserTurns(history, 3);
    const serialized = JSON.stringify(selected);
    expect(serialized).toContain("query-5");
    expect(serialized).toContain("query-7");
    expect(serialized).not.toContain("query-4");
    expect(selected[selected.length - 2].id).toBe("u-7");
  });

  it("长工具结果保留表头和尾状态，工具参数只保留预览", () => {
    const longResult = `TABLE_HEADER\n${"row-data\n".repeat(1000)}TABLE_FOOTER`;
    const longArgs = JSON.stringify({ content: "z".repeat(5000), path: "large.txt" });
    const history: Message[] = [
      user("u-1", "读取 large.txt"),
      {
        id: "a-1",
        role: "assistant",
        kind: "model",
        source: { kind: "model", provider: "test", model: "test" },
        metadata: {},
        content: [{ type: "tool-call", toolCallId: "c-1", name: "read_file", arguments: longArgs }],
      },
      {
        id: "t-1",
        role: "tool",
        kind: "model",
        source: { kind: "tool", toolCallId: "c-1" },
        metadata: {},
        content: [{ type: "tool-result", toolCallId: "c-1", name: "read_file", content: longResult }],
      },
    ];

    const projected = projectLightweightHistory(history, false);
    const serialized = JSON.stringify(projected);
    expect(serialized).toContain("TABLE_HEADER");
    expect(serialized).toContain("TABLE_FOOTER");
    expect(serialized).toContain("已裁剪");
    expect(serialized).not.toContain("row-data\n".repeat(100));
    expect(serialized).not.toContain("z".repeat(2000));
    expect(serialized.length).toBeLessThan(6000);
  });

  it("5 轮与 20 轮的请求 Token 不随历史轮数线性增长", async () => {
    const tokenizer = new TokenizerService({
      generateKey: () => "test",
      get: () => null,
      set: () => undefined,
    } as any);
    const meter = new TokenMeterService(tokenizer);
    const fiveTurns = projectLightweightHistory(turns(5), false);
    const twentyTurns = projectLightweightHistory(turns(20), false);
    const fiveTokens = await meter.estimateMessages("s1", "qwen3.5-35b-a3b", fiveTurns);
    const twentyTokens = await meter.estimateMessages("s1", "qwen3.5-35b-a3b", twentyTurns);

    expect(fiveTokens).toBeLessThan(2000);
    expect(twentyTokens).toBeLessThanOrEqual(Math.ceil(fiveTokens * 1.05));
  });
});
