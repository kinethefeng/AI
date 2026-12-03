import { PluginApiImpl } from "./api/plugin-api";
import { PluginRegistry } from "./registry/plugin-registry";
import { PromptCollector } from "./prompt-collector.service";
import {
  CLOUD_PLANNER_PROMPT,
  CLOUD_VERIFIER_PROMPT,
  LOCAL_ASSISTANT_GUARD,
  LOCAL_EXECUTOR_PROMPT,
  PromptAssembler,
  stableRequestCacheKey,
  stableToolDefinitions,
  stableToolSchemaHash,
} from "./prompt-assembler.service";

const PLUGIN_ID = "test-plugin";

function resolved(
  pluginId = PLUGIN_ID,
  toolKits: Array<{ id: string; loadMode?: string; enabled?: boolean }> = [],
): any {
  return [
    {
      enabled: true,
      effective: "default",
      plugin: {
        id: pluginId,
        name: "Test",
        version: "1.0.0",
        description: "",
        category: "user",
      },
      enabledTools: [],
      allTools: [],
      enabledToolKits: toolKits.map((kit) => ({
        id: kit.id,
        name: kit.id,
        description: "",
        loadMode: kit.loadMode || "eager",
        enabled: kit.enabled !== false,
        toolCount: 0,
        promptCount: 0,
      })),
      workspaceProviders: [],
      attachmentTypes: [],
      uiPages: [],
    },
  ];
}

function context(): any {
  return { session: { agentId: "agent-1", sessionId: "session-1" } };
}

describe("PromptAssembler", () => {
  let assembler: PromptAssembler;
  let api: PluginApiImpl;

  beforeEach(() => {
    assembler = new PromptAssembler();
    api = new PluginApiImpl(PLUGIN_ID, "Test");
  });

  afterEach(() => {
    PluginRegistry.clearPlugin(PLUGIN_ID);
  });

  it("treats registerPrompt as a named section (v3 sugar)", async () => {
    api.registerPromptSection({
      name: "test-plugin.persona",
      order: -100,
      text: "PERSONA",
    });
    api.registerPrompt({ content: "LEGACY", frequency: "REGULAR" });
    api.flush();

    const out = await assembler.assemble({
      basePrompt: "BASE",
      resolvedPlugins: resolved(),
      context: context(),
    });

    expect(out.sections.map((s) => s.name)).toEqual([
      "test-plugin.persona",
      "builtin.agent-system",
      "builtin.local-guard",
      "test-plugin.prompt.0",
    ]);
    expect(out.systemText).toBe(
      `PERSONA\n\nBASE\n\n${LOCAL_ASSISTANT_GUARD}\n\nLEGACY`,
    );
  });

  it("keeps STATIC → REGULAR → VOLATILE ordering for registerPrompt", async () => {
    api.registerPrompt({ content: "VOLATILE", frequency: "VOLATILE" });
    api.registerPrompt({ content: "STATIC", frequency: "STATIC" });
    api.registerPrompt({ content: "REGULAR", frequency: "REGULAR" });
    api.flush();

    const out = await assembler.assemble({
      basePrompt: "BASE",
      resolvedPlugins: resolved(),
      context: context(),
    });
    expect(out.sections.map((s) => s.text)).toEqual([
      "BASE",
      LOCAL_ASSISTANT_GUARD,
      "STATIC",
      "REGULAR",
      "VOLATILE",
    ]);
  });

  it("gives every registerPrompt call a distinct stable name", async () => {
    api.registerPrompt({ content: "A" });
    api.registerPrompt({ content: "B" });
    api.flush();

    const names = PluginRegistry.getPromptSections(PLUGIN_ID).map((s) => s.name);
    expect(names).toEqual(["test-plugin.prompt.0", "test-plugin.prompt.1"]);
  });

  it("turns toolkit prompts into sections and keeps lazy kits out of the system prompt", async () => {
    const tk = api.registerToolKit({ id: "demo-kit", name: "Demo" } as any);
    tk.registerPrompt({ content: "KIT-EAGER", frequency: "REGULAR" });
    api.flush();

    // eager 工具包：段进系统提示词
    const eager = await assembler.assemble({
      basePrompt: "BASE",
      resolvedPlugins: resolved(PLUGIN_ID, [{ id: "demo-kit", loadMode: "eager" }]),
      context: context(),
    });
    expect(eager.sections.map((s) => s.name)).toContain("test-plugin.toolkit.demo-kit.0");
    expect(eager.systemText).toContain("KIT-EAGER");

    // lazy 工具包：同一条段被装配器跳过（运行时由 collectLazyPrompts 注入）
    const lazy = await assembler.assemble({
      basePrompt: "BASE",
      resolvedPlugins: resolved(PLUGIN_ID, [{ id: "demo-kit", loadMode: "lazy" }]),
      context: context(),
    });
    expect(lazy.systemText).not.toContain("KIT-EAGER");

    // none（依赖缺失）：同样跳过
    const none = await assembler.assemble({
      basePrompt: "BASE",
      resolvedPlugins: resolved(PLUGIN_ID, [{ id: "demo-kit", loadMode: "none" }]),
      context: context(),
    });
    expect(none.systemText).not.toContain("KIT-EAGER");
  });

  it("drops toolkit sections entirely when the plugin resolves no kits", async () => {
    const tk = api.registerToolKit({ id: "demo-kit", name: "Demo" } as any);
    tk.registerPrompt({ content: "KIT-EAGER" });
    api.flush();

    const out = await assembler.assemble({
      basePrompt: "BASE",
      resolvedPlugins: resolved(),
      context: context(),
    });
    expect(out.systemText).not.toContain("KIT-EAGER");
  });

  it("keeps lazy prompts reachable through the collector", async () => {
    const tk = api.registerToolKit({
      id: "demo-kit",
      name: "Demo",
      loadMode: "lazy",
    } as any);
    tk.registerPrompt({ content: "KIT-LAZY" });
    api.flush();

    const pieces = await new PromptCollector().collectLazyPrompts(
      resolved(PLUGIN_ID, [{ id: "demo-kit", loadMode: "lazy" }]),
      context(),
    );
    expect(pieces.map((p) => p.content)).toEqual(["KIT-LAZY"]);
  });

  it("skips empty dynamic sections", async () => {
    api.registerPromptSection({
      name: "test-plugin.dynamic",
      text: () => "",
    });
    api.flush();

    const out = await assembler.assemble({
      basePrompt: "BASE",
      resolvedPlugins: resolved(),
      context: context(),
    });
    expect(out.sections.map((s) => s.name)).toEqual([
      "builtin.agent-system",
      "builtin.local-guard",
    ]);
  });

  it("runs transforms in order", async () => {
    api.registerPromptTransform({
      id: "append",
      order: 1,
      transform: (assembly) => ({
        sections: assembly.sections,
        systemText: `${assembly.systemText}\nTRANSFORMED`,
      }),
    });
    api.flush();

    const out = await assembler.assemble({
      basePrompt: "BASE",
      resolvedPlugins: resolved(),
      context: context(),
    });
    expect(out.systemText).toContain("TRANSFORMED");
  });

  it("ignores transforms that remove builtin sections unless allowed", async () => {
    api.registerPromptTransform({
      id: "drop-builtin",
      transform: (assembly) => ({
        sections: assembly.sections.filter((s) => !s.name.startsWith("builtin.")),
        systemText: "ONLY_PLUGIN",
      }),
    });
    api.flush();

    const blocked = await assembler.assemble({
      basePrompt: "BASE",
      resolvedPlugins: resolved(),
      context: context(),
    });
    expect(blocked.systemText).toContain("BASE");

    const allowed = await assembler.assemble({
      basePrompt: "BASE",
      resolvedPlugins: resolved(),
      context: context(),
      allowBuiltinRewrite: true,
    });
    expect(allowed.systemText).toBe("ONLY_PLUGIN");
  });

  it("本地执行器跳过业务 Prompt、插件长说明和 transform", async () => {
    api.registerPrompt({ content: "很长的工具实现说明", frequency: "STATIC" });
    api.registerPromptTransform({
      id: "append-local",
      transform: (assembly) => ({
        sections: assembly.sections,
        systemText: `${assembly.systemText}\n不应进入本地 Prompt`,
      }),
    });
    api.flush();

    const out = await assembler.assembleForProfile({
      profile: "local-executor",
      basePrompt: "你是一个专业的智能助手，请仔细分析用户需求。",
      resolvedPlugins: resolved(),
      context: context(),
    });

    expect(out.profile).toBe("local-executor");
    expect(out.systemText).toBe(LOCAL_EXECUTOR_PROMPT);
    expect(out.systemText).not.toContain("专业的智能助手");
    expect(out.systemText).not.toContain("工具实现说明");
    expect(out.cacheKey).toMatch(/^[a-f0-9]{64}$/);
  });

  it("云端 Planner 保留静态角色模板和业务约束，缓存键跨轮稳定", async () => {
    const input = {
      profile: "cloud-planner" as const,
      basePrompt: "业务约束：不得修改生产数据。",
      resolvedPlugins: resolved(),
      context: context(),
    };
    const first = await assembler.assembleForProfile(input);
    const second = await assembler.assembleForProfile({
      ...input,
      context: { session: { agentId: "agent-1", sessionId: "session-2" } } as any,
    });

    expect(first.systemText).toContain(CLOUD_PLANNER_PROMPT);
    expect(first.systemText).toContain("业务约束");
    expect(first.cacheKey).toBe(second.cacheKey);
  });

  it("云端 Verifier 只保留极简 JSON 契约，不注入业务 Prompt、插件说明和 transform", async () => {
    api.registerPrompt({ content: "很长的插件说明", frequency: "STATIC" });
    api.registerPromptTransform({
      id: "append-verifier",
      transform: (assembly) => ({
        sections: assembly.sections,
        systemText: `${assembly.systemText}\n不应进入 Verifier Prompt`,
      }),
    });
    api.flush();

    const out = await assembler.assembleForProfile({
      profile: "cloud-verifier",
      basePrompt: "很长的业务约束",
      resolvedPlugins: resolved(),
      context: context(),
    });

    expect(out.profile).toBe("cloud-verifier");
    expect(out.systemText).toBe(CLOUD_VERIFIER_PROMPT);
    expect(out.sections).toHaveLength(1);
    expect(out.systemText).not.toContain("很长的业务约束");
    expect(out.systemText).not.toContain("很长的插件说明");
    expect(out.systemText).not.toContain("不应进入 Verifier Prompt");
    expect(out.systemText).toContain('"pass"');
  });

  it("工具 Schema 键顺序变化不改变哈希，工具顺序和内容变化会失效", () => {
    const first = stableToolDefinitions([
      {
        name: "app_launch",
        description: "启动应用",
        parameters: {
          type: "object",
          properties: {
            name: { type: "string", description: "应用名" },
            wait: { type: "boolean", default: false },
          },
          required: ["name"],
          additionalProperties: false,
        },
      },
    ]);
    const reordered = stableToolDefinitions([
      {
        name: "app_launch",
        description: "启动应用",
        parameters: {
          additionalProperties: false,
          required: ["name"],
          properties: {
            wait: { default: false, type: "boolean" },
            name: { description: "应用名", type: "string" },
          },
          type: "object",
        },
      },
    ]);

    expect(stableToolSchemaHash(first)).toBe(stableToolSchemaHash(reordered));
    expect(stableToolSchemaHash(first)).not.toBe(
      stableToolSchemaHash([{ ...first[0], description: "启动并等待应用" }]),
    );
    expect(stableToolSchemaHash(first)).not.toBe(
      stableToolSchemaHash([
        first[0],
        { name: "wait_window", description: "等待窗口", parameters: { type: "object", properties: {} } },
      ]),
    );
  });

  it("请求缓存键覆盖 Profile、Prompt 和工具 Schema，但不含动态消息", async () => {
    const localInput = {
      profile: "local-executor" as const,
      basePrompt: "不应进入本地 Prompt",
      resolvedPlugins: resolved(),
      context: context(),
    };
    const first = await assembler.assembleForProfile(localInput);
    const second = await assembler.assembleForProfile({
      ...localInput,
      context: { session: { agentId: "agent-1", sessionId: "session-999" } } as any,
    });
    const toolSchemaHash = stableToolSchemaHash([]);
    const cacheKey = stableRequestCacheKey(
      "local-executor",
      first.systemText,
      toolSchemaHash,
    );

    expect(first.cacheKey).toBe(second.cacheKey);
    expect(cacheKey).toMatch(/^[a-f0-9]{64}$/);
    expect(cacheKey).toBe(
      stableRequestCacheKey("local-executor", second.systemText, toolSchemaHash),
    );
    expect(cacheKey).not.toBe(
      stableRequestCacheKey("cloud-general", first.systemText, toolSchemaHash),
    );
    expect(cacheKey).not.toBe(
      stableRequestCacheKey("local-executor", `${first.systemText}\n变更`, toolSchemaHash),
    );
  });
});
