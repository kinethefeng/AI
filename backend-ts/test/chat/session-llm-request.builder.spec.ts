/// <reference types="jest" />

import { afterEach, describe, expect, it } from "@jest/globals";
import type {
  ContentBlock,
  FileRef,
  Message,
} from "../../src/common/types/conversation.types";
import type { ISessionContext } from "../../src/modules/chat/session-context";
import type { ModelRouteRequestOptions } from "../../src/modules/chat/model-route.types";
import { buildSessionLlmParams } from "../../src/modules/chat/session-llm-request.builder";
import { clearMediaBudgetPressure } from "../../src/modules/llm-core/media-budget";

/**
 * 请求组装器集成契约：ensureToolPairing → 工具图片派生 → 媒体字节预算。
 * 这里只验证请求视图的可观察结果（哪些图还在、占位是否存在）。
 */

function imageRef(name: string, bytes = 150 * 1024): FileRef {
  return {
    mediaType: "image/jpeg",
    bytes,
    name,
    url: `sessions/s1/images/${name}`,
    refType: "session",
  };
}

function toolMessage(id: string, callId: string, name: string, refs: FileRef[]): Message {
  return {
    id,
    role: "tool",
    kind: "model",
    source: { kind: "tool", toolCallId: callId },
    metadata: {},
    content: [
      {
        type: "tool-result",
        toolCallId: callId,
        name,
        content: "ok",
        images: refs,
      },
    ],
  };
}

function assistantMessage(id: string): Message {
  return {
    id,
    role: "assistant",
    kind: "model",
    source: { kind: "model", provider: "p", model: "m" },
    metadata: {},
    content: [{ type: "text", text: "done" }],
  };
}

/** 带 tool-call 的 assistant 消息（配对兜底要求 tool 结果必须有对应调用） */
function assistantWithCall(id: string, callId: string, name: string): Message {
  return {
    id,
    role: "assistant",
    kind: "model",
    source: { kind: "model", provider: "p", model: "m" },
    metadata: {},
    content: [
      {
        type: "tool-call",
        toolCallId: callId,
        name,
        arguments: "{}",
      },
    ],
  };
}

function userMessage(id: string, text: string): Message {
  return {
    id,
    role: "user",
    kind: "user",
    source: { kind: "user" },
    metadata: {},
    content: [{ type: "text", text }],
  };
}

function createContext(
  messages: Message[],
  opts: {
    inputCapabilities?: string[];
    stopSequences?: string[];
    supportsPromptCacheKey?: boolean;
    protocol?: string;
  } = {},
): ISessionContext {
  const modelConfig = {
    id: "m1",
    modelName: "test-model",
    name: "test",
    provider: {
      id: "p1",
      type: "openai",
      protocol: opts.protocol ?? "openai",
      supportsPromptCacheKey: opts.supportsPromptCacheKey,
    },
    modelType: "chat",
    thinkingEfforts: [],
    config: {
      temperature: 0.7,
      topP: 1,
      frequencyPenalty: 0,
      inputCapabilities: opts.inputCapabilities ?? ["image"],
      stopSequences: opts.stopSequences,
    },
  };
  return {
    sessionId: "s1",
    sessionType: "web",
    getModelConfig: () => modelConfig as any,
    getSystemText: () => "system",
    getResolvedPlugins: () => [],
    getThinkingEffort: () => undefined,
    getWorkspacePath: () => null,
  } as unknown as ISessionContext;
}

function imageBlocks(messages: Message[]): number {
  return messages.reduce(
    (sum, m) => sum + m.content.filter((b) => b.type === "image").length,
    0,
  );
}

/** 与 media-budget 的 base64 口径一致：字节数 → 编码后字符数 */
function base64Bytes(bytes: number): number {
  return Math.ceil(bytes / 3) * 4;
}

describe("buildSessionLlmParams 模型执行参数", () => {
  it("将模型配置中的停止词透传给适配器", () => {
    const messages = [userMessage("u1", "go")];
    const params = buildSessionLlmParams(
      createContext(messages, { stopSequences: ["STOP"] }),
      { messages },
    );
    expect(params.stopSequences).toEqual(["STOP"]);
  });

  it("透传路由阶段的工具选择策略", () => {
    const messages = [userMessage("u1", "go")];
    const params = buildSessionLlmParams(createContext(messages), {
      messages,
      route: {
        stage: "executor",
        promptProfile: "local-executor",
        modelConfig: createContext(messages).getModelConfig(),
        systemPrompt: "executor",
        messages,
        tools: [],
        toolChoice: { type: "function", function: { name: "finish_execution" } },
        allowedToolNames: [],
        controlToolName: "finish_execution",
        cycle: 1,
        intent: "test",
      },
    });
    expect(params.toolChoice).toEqual({
      type: "function",
      function: { name: "finish_execution" },
    });
  });
});

describe("buildSessionLlmParams 稳定前缀缓存", () => {
  const tool = {
    name: "app_launch",
    description: "启动应用",
    parameters: {
      type: "object" as const,
      properties: {
        wait: { type: "boolean" as const, default: false },
        name: { type: "string" as const, description: "应用名" },
      },
      required: ["name"],
      additionalProperties: false,
    },
  };

  function route(
    messages: Message[],
    tools = [tool],
    providerOpts: { supportsPromptCacheKey?: boolean; protocol?: string } = {},
  ): ModelRouteRequestOptions {
    const ctx = createContext(messages, { supportsPromptCacheKey: true, ...providerOpts });
    return {
      stage: "executor",
      promptProfile: "local-executor",
      modelConfig: ctx.getModelConfig(),
      systemPrompt: "你是工具执行器。根据用户意图调用工具。",
      messages,
      tools,
      allowedToolNames: tools.map((item) => item.name),
      controlToolName: "finish_execution",
      cycle: 1,
      intent: "simple",
    };
  }

  it("跨用户回合保持 Prompt/工具 Hash 与 cacheKey 稳定，并发送显式缓存键", () => {
    const firstMessages = [userMessage("u1", "打开记事本")];
    const secondMessages = [
      userMessage("u1", "打开记事本"),
      userMessage("u2", "现在打开计算器"),
    ];
    const first = buildSessionLlmParams(
      createContext(firstMessages, { supportsPromptCacheKey: true }),
      { messages: firstMessages, route: route(firstMessages) },
    );
    const second = buildSessionLlmParams(
      createContext(secondMessages, { supportsPromptCacheKey: true }),
      { messages: secondMessages, route: route(secondMessages) },
    );

    expect(first.requestCache).toEqual(second.requestCache);
    expect(first.requestCache).toMatchObject({
      profile: "local-executor",
      toolCount: 1,
      promptCacheKeySent: true,
      promptHash: expect.stringMatching(/^[a-f0-9]{64}$/),
      toolSchemaHash: expect.stringMatching(/^[a-f0-9]{64}$/),
      cacheKey: expect.stringMatching(/^[a-f0-9]{64}$/),
    });
    expect(first.extraBody).toEqual({ prompt_cache_key: first.requestCache?.cacheKey });
    expect(Object.keys(first.tools![0].parameters!.properties)).toEqual(["name", "wait"]);
  });

  it("工具 Schema 或 System Prompt 变化时 cacheKey 主动失效", () => {
    const messages = [userMessage("u1", "打开记事本")];
    const base = buildSessionLlmParams(createContext(messages), {
      messages,
      route: route(messages),
    });
    const changedTool = buildSessionLlmParams(createContext(messages), {
      messages,
      route: route(messages, [{ ...tool, description: "启动并等待应用" }]),
    });
    const changedPrompt = buildSessionLlmParams(createContext(messages), {
      messages,
      route: { ...route(messages), systemPrompt: "你是工具执行器。必须调用工具。" },
    });

    expect(changedTool.requestCache?.toolSchemaHash).not.toBe(
      base.requestCache?.toolSchemaHash,
    );
    expect(changedTool.requestCache?.cacheKey).not.toBe(base.requestCache?.cacheKey);
    expect(changedPrompt.requestCache?.promptHash).not.toBe(base.requestCache?.promptHash);
    expect(changedPrompt.requestCache?.cacheKey).not.toBe(base.requestCache?.cacheKey);
  });

  it("仅能力支持且协议为 OpenAI 时发送 prompt_cache_key", () => {
    const messages = [userMessage("u1", "打开记事本")];
    const unsupported = buildSessionLlmParams(createContext(messages), {
      messages,
      route: route(messages, [tool], { supportsPromptCacheKey: false }),
    });
    const wrongProtocol = buildSessionLlmParams(
      createContext(messages, { supportsPromptCacheKey: true, protocol: "anthropic" }),
      {
        messages,
        route: route(messages, [tool], {
          supportsPromptCacheKey: true,
          protocol: "anthropic",
        }),
      },
    );

    expect(unsupported.requestCache?.promptCacheKeySent).toBe(false);
    expect(unsupported.extraBody).toBeUndefined();
    expect(wrongProtocol.requestCache?.promptCacheKeySent).toBe(false);
    expect(wrongProtocol.extraBody).toBeUndefined();
  });
});

describe("buildSessionLlmParams 媒体预算集成", () => {
  afterEach(() => clearMediaBudgetPressure("s1"));

  it("预算充足：全部工具图进入请求视图", () => {
    const messages = [
      userMessage("u1", "go"),
      assistantWithCall("a1", "c1", "browser_run"),
      toolMessage("t1", "c1", "browser_run", [imageRef("a.jpg")]),
      assistantWithCall("a2", "c2", "browser_run"),
      toolMessage("t2", "c2", "browser_run", [imageRef("b.jpg")]),
    ];
    const params = buildSessionLlmParams(createContext(messages), {
      messages,
      requestMediaBudgetBytes: 8 * 1024 * 1024,
    });
    expect(imageBlocks(params.messages)).toBe(2);
    expect(params.requestMedia).toEqual({
      attachedBytes: 2 * base64Bytes(150 * 1024),
      retainedImages: 2,
      budgetBytes: 8 * 1024 * 1024,
      omittedImages: 0,
    });
  });

  it("超预算：较旧的工具图退化为占位文本，最新的保留", () => {
    const messages = [
      userMessage("u1", "go"),
      assistantWithCall("a1", "c1", "browser_run"),
      toolMessage("t1", "c1", "browser_run", [imageRef("old.jpg")]),
      assistantWithCall("a2", "c2", "browser_run"),
      toolMessage("t2", "c2", "browser_run", [imageRef("new.jpg")]),
    ];
    const params = buildSessionLlmParams(createContext(messages), {
      messages,
      // 只装得下一张（150KB → base64 ~200KB）
      requestMediaBudgetBytes: 210 * 1024,
    });
    expect(imageBlocks(params.messages)).toBe(1);
    const texts = params.messages
      .flatMap((m) => m.content)
      .filter((b): b is Extract<ContentBlock, { type: "text" }> => b.type === "text")
      .map((b) => b.text);
    expect(texts.some((t) => t.includes("media budget"))).toBe(true);
    // mediaOverlay：被占位替换的图片明细（messageId = wire 派生消息 id，占位文本随 step 事件落轨迹）
    expect(params.requestMedia).toEqual({
      attachedBytes: base64Bytes(150 * 1024),
      retainedImages: 1,
      budgetBytes: 210 * 1024,
      omittedImages: 1,
      mediaOverlay: [
        {
          messageId: "t1:tool-images",
          blockIndex: 1,
          placeholder: expect.stringContaining("media budget"),
        },
      ],
    });
  });

  it("非多模态模型：仍不派生图片（预算投影不制造 image 块）", () => {
    const messages = [
      userMessage("u1", "go"),
      assistantWithCall("a1", "c1", "browser_run"),
      toolMessage("t1", "c1", "browser_run", [imageRef("a.jpg")]),
    ];
    const params = buildSessionLlmParams(
      createContext(messages, { inputCapabilities: [] }),
      { messages },
    );
    expect(imageBlocks(params.messages)).toBe(0);
    expect(params.requestMedia).toEqual({
      attachedBytes: 0,
      retainedImages: 0,
      budgetBytes: expect.any(Number),
      omittedImages: 0,
    });
  });
});
