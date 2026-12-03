// Copyright (c) 2026 Building Blocks (kinethefeng). All rights reserved.
import * as fs from "fs";
import * as os from "os";
import * as path from "path";
import { ToolExecutor } from "./tool-executor.service";
import type { ISessionContext } from "../chat/session-context";

/**
 * 大结果处理与 meta 的关系：正文未超阈值时原样返回，meta 必须保留。
 *
 * 这是分支会话还原 TODO 的前提——todo 结果很短、永不触发 spill，若此处仍无条件
 * 丢弃 meta，分支就拿不到锚点时刻的 TODO。只有正文真被替换（spill/截断）时，
 * meta 才因与正文失配而被丢弃。
 */

const META = {
  card: "todo",
  action: "update",
  items: [{ content: "第一步", status: "pending" }],
};

/** 造一个只含单个工具的已决议插件信息 */
function makeSession(
  workspacePath: string | null,
  handler: (args: any, ctx: any, signal?: AbortSignal) => any,
  toolExtra: Record<string, any> = {},
): ISessionContext {
  const resolved = [
    {
      enabled: true,
      effective: "global",
      plugin: {
        id: "test-plugin",
        name: "test",
        description: "",
        version: "1.0.0",
        category: "core",
      },
      enabledTools: [
        {
          name: "todo",
          description: "todo tool",
          parameters: { type: "object", properties: {} },
          handler,
          toolSet: "todo",
          ...toolExtra,
        },
      ],
      allTools: [],
      enabledToolKits: [],
      workspaceProviders: [],
      attachmentTypes: [],
    },
  ];
  return {
    workspacePath,
    getResolvedPlugins: () => resolved,
  } as unknown as ISessionContext;
}

/** tokenizer 固定返回给定 token 数，用于控制是否跨过 spill 阈值（20000） */
function makeExecutor(tokenCount: number): ToolExecutor {
  return new ToolExecutor({} as any, {
    countTextTokens: async () => tokenCount,
  } as any);
}

describe("ToolExecutor 大结果处理与 meta", () => {
  let tmpRoot: string;

  beforeEach(() => {
    tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), "tool-executor-spec-"));
  });

  afterEach(() => {
    fs.rmSync(tmpRoot, { recursive: true, force: true });
  });

  it("正文未超阈值：原样返回且 meta 保留", async () => {
    const executor = makeExecutor(100);
    const res = await executor.executeTool(
      "todo",
      {},
      "tc-1",
      makeSession(tmpRoot, async () => ({ content: "列表文本", meta: META })),
    );

    expect(res.content).toBe("列表文本");
    expect(res.meta).toEqual(META);
    expect(res.isError).toBe(false);
  });

  it("结构化结果保留独立云端降维投影，本地正文不被替换", async () => {
    const executor = makeExecutor(100);
    const cloudContent = JSON.stringify({
      schemaVersion: 1,
      source: { name: "sales.xlsx", rows: 4, columns: 3 },
      features: { 总流水: 1000 },
      quality: { missingCells: 0, duplicateRows: 0, anomalyRows: 0 },
      truncated: false,
    });
    const res = await executor.executeTool(
      "todo",
      {},
      "tc-cloud",
      makeSession(tmpRoot, async () => ({
        content: "本地完整正文：RAW_ROW_NEEDLE",
        cloudContent,
        meta: META,
      })),
    );

    expect(res.content).toBe("本地完整正文：RAW_ROW_NEEDLE");
    expect(res.cloudContent).toBe(cloudContent);
    expect(res.cloudContent).not.toContain("RAW_ROW_NEEDLE");
    expect(res.meta).toEqual(META);
  });

  it("正文超阈值：spill 到文件，meta 丢弃", async () => {
    const executor = makeExecutor(99999);
    const bigContent = "x".repeat(500);
    const res = await executor.executeTool(
      "todo",
      {},
      "tc-2",
      makeSession(tmpRoot, async () => ({ content: bigContent, meta: META })),
    );

    expect(res.meta).toBeUndefined();
    expect(res.content).not.toBe(bigContent);
    const spilled = JSON.parse(res.content);
    expect(spilled.file_path).toContain(path.join(".guada", "tools_output"));
    expect(
      fs.readFileSync(path.join(tmpRoot, spilled.file_path), "utf-8"),
    ).toBe(bigContent);
  });

  it("正文超阈值且无工作目录：替换为告警 JSON，meta 丢弃", async () => {
    const executor = makeExecutor(99999);
    const res = await executor.executeTool(
      "todo",
      {},
      "tc-3",
      makeSession(null, async () => ({ content: "x".repeat(500), meta: META })),
    );

    expect(res.meta).toBeUndefined();
    expect(JSON.parse(res.content).warning).toContain("无法保存到工作目录");
  });

  it("正文超阈值：与正文无关的 meta.link 仍保留，其余字段随正文丢弃", async () => {
    const executor = makeExecutor(99999);
    const link = { type: "sub_agent", subSessionId: "sub-1", name: "分析架构" };
    const res = await executor.executeTool(
      "todo",
      {},
      "tc-5",
      makeSession(tmpRoot, async () => ({
        content: "y".repeat(500),
        meta: { ...META, link },
      })),
    );

    // link 指向会话而非正文内容，不存在失配问题；丢了它会让子代理的长报告恰好
    // 失去"打开子代理面板"入口——而长报告正是最想点进去回看的场景
    expect(res.meta).toEqual({ link });
  });

  it("返回纯字符串的工具不受影响（无 meta 可丢）", async () => {
    const executor = makeExecutor(100);
    const res = await executor.executeTool(
      "todo",
      {},
      "tc-4",
      makeSession(tmpRoot, async () => "纯文本结果"),
    );

    expect(res.content).toBe("纯文本结果");
    expect(res.meta).toBeUndefined();
  });

  it("声明 exemptFromLargeResult 的工具：超阈值仍原样返回，meta 保留", async () => {
    const executor = makeExecutor(99999);
    const bigContent = "z".repeat(500);
    const res = await executor.executeTool(
      "todo",
      {},
      "tc-6",
      makeSession(tmpRoot, async () => ({ content: bigContent, meta: META }), {
        exemptFromLargeResult: true,
      }),
    );

    // 自管长度的工具（read / skill_learn）：正文就是模型要用的内容，
    // 被换成 2048 字符预览等于报废，通用裁剪必须放行
    expect(res.content).toBe(bigContent);
    expect(res.meta).toEqual(META);
  });
});

describe("ToolExecutor 批量执行的中止契约（结果数组不留空洞）", () => {
  let tmpRoot: string;

  beforeEach(() => {
    tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), "tool-executor-abort-spec-"));
  });

  afterEach(() => {
    fs.rmSync(tmpRoot, { recursive: true, force: true });
  });

  it("中止退出时未派发的调用也各有一条显式中断结果（空洞会让调用方逐条解引用抛错、丢整批结果）", async () => {
    const executor = makeExecutor(100);
    // 并发上限 10 → 12 条请求里必有槽位未被认领；abort 后 worker 直接 break
    const session = makeSession(tmpRoot, async () => {
      await new Promise((resolve) => setTimeout(resolve, 30));
      return { content: "done" };
    });
    const abortController = new AbortController();
    const requests = Array.from({ length: 12 }, (_, i) => ({
      id: `tc-${i}`,
      name: "todo",
      arguments: {},
    }));

    const pending = executor.executeBatch(
      requests,
      session,
      abortController.signal,
    );
    setTimeout(() => abortController.abort(), 10);
    const responses = await pending;

    expect(responses).toHaveLength(12);
    expect(responses.every((res) => !!res)).toBe(true);
    // 未派发的槽位：显式中断结果 + 原 toolCallId（调用方据此建 tool 结果消息）
    const untouched = responses.filter((res) =>
      String(res.content).includes("aborted before dispatch"),
    );
    expect(untouched.length).toBeGreaterThan(0);
    for (const res of untouched) {
      expect(res.isError).toBe(true);
      expect(res.outcome).toBe("error");
      expect(requests.some((req) => req.id === res.toolCallId)).toBe(true);
    }
  });
});

describe("ToolExecutor Schema Profile", () => {
  const tools = [
    {
      name: "py_app_launch",
      description: "很长的应用启动用途说明，包含搜索原理、匹配规则和执行纪律。",
      llmDescription: "启动本机应用",
      toolSet: "python_bricks_system",
      parameters: {
        type: "object",
        properties: {
          app: { type: "string", description: "用户想启动的软件名，需要去掉语气词和候选列表。" },
          args: { type: "string", description: "Optional command-line arguments." },
        },
        required: ["app"],
      },
      handler: async () => "ok",
    },
    {
      name: "py_file_read",
      description: "很长的文件读取说明，包含路径规则、编码和截断行为。",
      llmDescription: "读取文件",
      toolSet: "python_bricks_file",
      parameters: { type: "object", properties: { path: { type: "string" } }, required: ["path"] },
      handler: async () => "ok",
    },
    {
      name: "py_skill_learn",
      description: "很长的技能学习说明。",
      llmDescription: "加载技能",
      toolSet: "python_bricks_core",
      parameters: { type: "object", properties: { name: { type: "string" } }, required: ["name"] },
      handler: async () => "ok",
    },
    {
      name: "py_file_write",
      description: "很长的文件写入说明。",
      llmDescription: "写入文件",
      toolSet: "python_bricks_file",
      parameters: { type: "object", properties: { path: { type: "string" } }, required: ["path"] },
      handler: async () => "ok",
    },
  ];

  function resolved(list: any[]): any[] {
    return [{
      enabled: true,
      effective: "test",
      plugin: { id: "test", name: "test", version: "1", description: "test" },
      enabledTools: list,
      allTools: list,
      enabledToolKits: [],
      workspaceProviders: [],
      attachmentTypes: [],
      uiPages: [],
    }];
  }

  it("本地投影使用短描述、紧凑参数、稳定顺序且最多 3 个工具", () => {
    const first = ToolExecutor.toFlatToolDefs(resolved(tools), { profile: "local", maxTools: 3 });
    const second = ToolExecutor.toFlatToolDefs(resolved([...tools].reverse()), { profile: "local", maxTools: 3 });

    expect(first.map((tool) => tool.name)).toEqual(["py_skill_learn", "py_app_launch", "py_file_read"]);
    expect(JSON.stringify(first)).toBe(JSON.stringify(second));
    expect(first[1].description).toBe("启动本机应用");
    expect(first[1].parameters).toMatchObject({ additionalProperties: false });
    expect(first[1].parameters?.properties.app.description?.length).toBeLessThanOrEqual(48);
    expect(first[1].description).not.toContain("搜索原理");
  });

  it("云端投影保留完整描述和原始参数契约", () => {
    const out = ToolExecutor.toFlatToolDefs(resolved(tools), { profile: "cloud" });
    const app = out.find((tool) => tool.name === "py_app_launch")!;
    expect(app.description).toContain("搜索原理");
    expect(app.parameters).toBe(tools[0].parameters);
  });
});
