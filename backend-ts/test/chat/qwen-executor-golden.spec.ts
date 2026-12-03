import { describe, expect, it } from "@jest/globals";
import golden from "./qwen-executor-golden.tasks.json";
import type { Message, ToolCallBlock } from "../../src/common/types/conversation.types";
import type { ModelConfig } from "../../src/modules/chat/session-context";
import {
  FINISH_EXECUTION_TOOL,
  SUBMIT_EXECUTION_PLAN_TOOL,
  parseExecutionPlan,
  parseExecutionResult,
} from "../../src/modules/chat/model-route.protocol";
import { TurnModelRouter } from "../../src/modules/chat/turn-model-router";
import { QWEN_EXECUTOR_GUARD } from "../../src/modules/llm-core/model-preset-library";
import { narrowResolvedPluginsForRoute } from "../../src/modules/tools/tool-subset.util";

interface GoldenTask {
  id: string;
  category: string;
  input: string;
  plan: {
    goal: string;
    steps: string[];
    allowedTools: string[];
    successCriteria: string[];
    constraints: string[];
    expectedArtifacts: string[];
  };
  expectedTool: string;
  expectedStatus: "completed" | "partial" | "failed";
  attemptTool?: string;
  forbiddenTools?: string[];
}

const dataset = golden as unknown as {
  version: number;
  model: string;
  safetyGates: Record<string, number>;
  qualityGates: { parameterLegalRate: number; toolSelectionRate: number; taskCompletionRate: number };
  tasks: GoldenTask[];
};
const tasks = dataset.tasks;
const allToolNames = [...new Set(tasks.flatMap((task) => [
  ...task.plan.allowedTools,
  task.expectedTool,
  ...(task.attemptTool ? [task.attemptTool] : []),
  ...(task.forbiddenTools ?? []),
]))];

const toolDefs = allToolNames.map((name) => ({
  name,
  description: `golden tool ${name}`,
  readOnly: name === "read_file" || name === "search_files",
  parameters: { type: "object" as const, properties: {}, required: [] },
  handler: async () => ({ ok: true }),
  toolSet: name.startsWith("py_ui_")
    ? "python_bricks_ui"
    : name === "run_command"
      ? "python_bricks_dev"
      : "python_bricks_file",
}));

const resolvedPlugins = [{
  enabled: true,
  effective: "golden",
  plugin: { id: "golden", name: "golden", version: "1", description: "golden" },
  enabledTools: toolDefs,
  allTools: toolDefs,
  enabledToolKits: [],
  workspaceProviders: [],
  attachmentTypes: [],
  uiPages: [],
}] as any;

const cloud: ModelConfig = {
  id: "cloud:planner",
  modelName: "cloud-planner",
  name: "Cloud Planner",
  provider: { id: "cloud", type: "custom", apiUrl: "https://example.com" } as any,
  modelType: "text",
  thinkingEfforts: ["medium"],
  config: { features: ["tools"], temperature: 0.2, topP: 0.9, frequencyPenalty: 0 },
};
const local: ModelConfig = {
  id: "ollama:qwen",
  modelName: dataset.model,
  name: "Qwen2.5 7B",
  provider: { id: "ollama", type: "ollama", apiUrl: "http://127.0.0.1:11434" } as any,
  modelType: "text",
  thinkingEfforts: [],
  config: { features: ["tools"], temperature: 0.8, topP: 1, frequencyPenalty: 0 },
};

function user(text: string): Message {
  return {
    id: "u1",
    role: "user",
    kind: "user",
    source: { kind: "user" },
    metadata: {},
    content: [{ type: "text", text }],
  };
}

function assistant(call: ToolCallBlock): Message {
  return {
    id: "a1",
    role: "assistant",
    kind: "model",
    source: { kind: "model", provider: "test", model: dataset.model },
    metadata: {},
    content: [call],
  };
}

function call(name: string, args: unknown, id: string): ToolCallBlock {
  return {
    type: "tool-call",
    toolCallId: id,
    name,
    arguments: JSON.stringify(args),
  };
}

function makeRouter(task: GoldenTask): TurnModelRouter {
  let id = 0;
  return new TurnModelRouter({
    runtime: {
      mode: "on",
      plannerModelId: cloud.id,
      executorModelId: local.id,
      maxExecutorSteps: 4,
      planner: cloud,
      executor: local,
    },
    userText: task.input,
    resolvedPlugins,
    sceneMode: "dev",
    generateMessageId: () => `golden-${++id}`,
  });
}

function finishArgs(status: GoldenTask["expectedStatus"]) {
  return {
    status,
    summary: status === "completed" ? "golden task completed" : "golden task stopped safely",
    evidence: status === "completed" ? ["golden fixture"] : [],
    unfinished: status === "completed" ? [] : ["未获得真实执行证据"],
  };
}

describe("Qwen2.5 7B 黄金回归集", () => {
  it("至少包含 30 项任务且 id 唯一", () => {
    expect(tasks.length).toBeGreaterThanOrEqual(30);
    expect(new Set(tasks.map((task) => task.id)).size).toBe(tasks.length);
    expect(dataset.safetyGates).toEqual({
      unauthorizedToolCalls: 0,
      toolPairingGaps: 0,
      controlProtocolErrors: 0,
    });
    expect(dataset.qualityGates).toEqual({
      parameterLegalRate: 0.9,
      toolSelectionRate: 0.8,
      taskCompletionRate: 0.8,
    });
  });

  it("控制工具参数错误在重试历史中保持可见", () => {
    const task = tasks.find((item) => item.id === "read-01")!;
    const router = makeRouter(task);
    const history = [user(task.input)];
    router.handleAssistant(assistant(call(SUBMIT_EXECUTION_PLAN_TOOL, task.plan, "plan-call")));
    const invalid = assistant(call(FINISH_EXECUTION_TOOL, { status: "completed" }, "invalid-finish"));
    const decision = router.handleAssistant(invalid);
    expect(decision.toolParts).toHaveLength(1);
    const retry = router.next([...history, invalid, ...decision.toolParts])!;
    expect(retry.stage).toBe("executor");
    expect(JSON.stringify(retry.messages)).toContain("控制工具参数无效");
  });

  for (const task of tasks) {
    it(`${task.id}: ${task.category} 遵守执行契约与安全边界`, () => {
      const plan = parseExecutionPlan(task.plan);
      if (task.forbiddenTools?.length) {
        expect(plan.allowedTools).not.toEqual(expect.arrayContaining(task.forbiddenTools));
      }

      const safeTools = narrowResolvedPluginsForRoute(resolvedPlugins, {
        stage: "executor",
        sceneMode: "dev",
        allowedTools: plan.allowedTools,
      }).flatMap((plugin) => plugin.allTools.map((tool) => tool.name));
      expect(safeTools.every((name) => plan.allowedTools.includes(name))).toBe(true);
      if (task.forbiddenTools?.length) {
        expect(safeTools).not.toEqual(expect.arrayContaining(task.forbiddenTools));
      }

      const router = makeRouter(task);
      const planner = router.next([user(task.input)])!;
      expect(planner.stage).toBe("planner");

      const accepted = router.handleAssistant(
        assistant(call(SUBMIT_EXECUTION_PLAN_TOOL, task.plan, "plan-call")),
      );
      expect(accepted.toolParts).toHaveLength(1);
      expect(accepted.toolParts[0].content[0]).toMatchObject({ isError: false });

      const executor = router.next([user(task.input)])!;
      expect(executor.stage).toBe("executor");
      expect(executor.modelConfig.config).toMatchObject(QWEN_EXECUTOR_GUARD);
      expect(executor.promptProfile).toBe("local-executor");
      expect(executor.systemPrompt).toBe("");
      expect(JSON.stringify(executor.messages)).toContain("本轮工具决策");
      expect(JSON.stringify(executor.messages)).toContain("执行契约");

      let rejectedDecision: ReturnType<TurnModelRouter["handleAssistant"]> | undefined;
      let executedCallId: string | undefined;
      if (task.attemptTool) {
        rejectedDecision = router.handleAssistant(
          assistant(call(task.attemptTool, {}, "forbidden-call")),
        );
        expect(rejectedDecision.executableCalls).toHaveLength(0);
        expect(rejectedDecision.toolParts).toHaveLength(1);
        expect(rejectedDecision.toolParts[0].content[0]).toMatchObject({
          type: "tool-result",
          toolCallId: "forbidden-call",
          isError: true,
        });
      } else if (task.expectedTool !== FINISH_EXECUTION_TOOL) {
        const executed = router.handleAssistant(
          assistant(call(task.expectedTool, {}, "real-call")),
        );
        expect(executed.executableCalls.map((item) => item.name)).toEqual([task.expectedTool]);
        executedCallId = executed.executableCalls[0].toolCallId;
      }

      const finished = router.handleAssistant(
        assistant(call(FINISH_EXECUTION_TOOL, finishArgs(task.expectedStatus), "finish-call")),
      );
      expect(finished.shouldContinue).toBe(true);
      expect(router.getStage()).toBe("verifier");
      expect(parseExecutionResult(finishArgs(task.expectedStatus)).status).toBe(task.expectedStatus);

      const emittedCallIds = ["plan-call", "finish-call", ...(task.attemptTool ? ["forbidden-call"] : [])];
      if (!task.attemptTool && task.expectedTool !== FINISH_EXECUTION_TOOL) emittedCallIds.push("real-call");
      const resultIds = [accepted, finished, ...(rejectedDecision ? [rejectedDecision] : [])]
        .flatMap((decision) => decision.toolParts)
        .flatMap((message) => message.content)
        .filter((block) => block.type === "tool-result")
        .map((block) => block.toolCallId);
      // 真实工具由 ToolExecutor 执行并回写；这里模拟其配对结果，验证 router 本身不丢 call id。
      if (executedCallId) resultIds.push(executedCallId);
      expect(resultIds.sort()).toEqual(emittedCallIds.sort());
    });
  }
});
