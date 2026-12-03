import { describe, expect, it } from "@jest/globals";
import {
  EMPTY_OPERATION_TEXT,
  FAKE_TOOL_CALL_INSTRUCTION,
  LAUNCH_HINT_TEXT,
  blankFakeToolCallJson,
  hasFakeToolCallJson,
  isAppLaunchIntent,
  looksLikeLaunchRefusal,
  recoverFakeToolCallJson,
  userTextOf,
  withLaunchFallbackHint,
} from "../../src/modules/chat/launch-intent.util";

function textMessage(text: string, extraBlocks: any[] = []) {
  return {
    content: [
      ...extraBlocks,
      { type: "text", text, timing: { startedAt: 1, finishedAt: 2 } },
    ],
  };
}

describe("launch-intent 启动意图识别", () => {
  it("闲聊/问候不算启动意图", () => {
    expect(isAppLaunchIntent("你好，今天过得怎么样？")).toBe(false);
    expect(isAppLaunchIntent("今天天气怎么样")).toBe(false);
    expect(isAppLaunchIntent("微信怎么用")).toBe(false);
    expect(isAppLaunchIntent("怎么安装软件")).toBe(false);
  });

  it("模糊口语的启动请求算启动意图", () => {
    expect(isAppLaunchIntent("帮我开一下那个可以剪辑视频的软件")).toBe(true);
    expect(isAppLaunchIntent("我想玩会儿游戏，帮我打开Steam")).toBe(true);
    expect(isAppLaunchIntent("帮我打开记事本，然后把里面的文字总结一下")).toBe(
      true,
    );
  });

  it("打开具体文件不算启动应用", () => {
    expect(isAppLaunchIntent("把桌面上的 123.txt 打开给我看看")).toBe(false);
    expect(isAppLaunchIntent("打开 D:/reports/2026.xlsx 看看")).toBe(false);
  });

  it("超长复合任务不套用启动兜底", () => {
    expect(isAppLaunchIntent(`帮我打开${"很长的描述".repeat(30)}`)).toBe(false);
  });
});

describe("launch-intent 拒绝式话术识别", () => {
  it("识别模型推脱（中文）", () => {
    expect(looksLikeLaunchRefusal("我无法直接打开软件，请你手动打开。")).toBe(
      true,
    );
    expect(looksLikeLaunchRefusal("我不能操作你的电脑。")).toBe(true);
  });

  it("识别“工具里没有启动功能”式假性能力缺失", () => {
    expect(
      looksLikeLaunchRefusal(
        "看来我们的工具集中没有直接用于启动视频编辑软件的功能。不过，我可以帮你通过命令行运行脚本。",
      ),
    ).toBe(true);
    expect(
      looksLikeLaunchRefusal(
        "看来你是在请求一个 PowerShell 命令，但是这个场景下的工具并不可用于直接启动外部应用。",
      ),
    ).toBe(true);
  });

  it("识别模型推脱（英文混杂）", () => {
    expect(
      looksLikeLaunchRefusal(
        "It seems there was a misunderstanding, let's focus on instructions rather than executing unknown commands.",
      ),
    ).toBe(true);
    expect(
      looksLikeLaunchRefusal("I'm unable to open applications for you."),
    ).toBe(true);
  });

  it("已启动/正常回复不算推脱", () => {
    expect(looksLikeLaunchRefusal("已为你打开微信。")).toBe(false);
    expect(looksLikeLaunchRefusal("今天天气不错，适合出门。")).toBe(false);
  });
});

describe("launch-intent 降级提示注入", () => {
  it("该调工具却推脱时追加提示", () => {
    const message = textMessage("我无法直接打开软件，请你手动打开。");
    const next = withLaunchFallbackHint(
      message,
      "帮我开一下那个可以剪辑视频的软件",
    );
    expect(next).toBe(message);
    expect(message.content[0].text).toContain(LAUNCH_HINT_TEXT);
    // 保留原有计时元数据
    expect((message.content[0] as any).timing).toEqual({
      startedAt: 1,
      finishedAt: 2,
    });
  });

  it("工具调用失败后的残渣回复也算废话", () => {
    expect(
      looksLikeLaunchRefusal('imonial <nil> <nil> [job_id] {"job_id": null}'),
    ).toBe(true);
    expect(
      looksLikeLaunchRefusal(
        "'openshot' is not recognized as an internal or external command",
      ),
    ).toBe(true);
    expect(
      looksLikeLaunchRefusal(
        "From the error message provided, it seems that the file `VseEditor.exe` is not found in the specified location.",
      ),
    ).toBe(true);
  });

  it("本轮已调用过启动工具则不动", () => {
    const message = textMessage("我无法直接打开软件。");
    const before = JSON.stringify(message);
    withLaunchFallbackHint(message, "帮我打开Steam", {
      launchToolInvoked: true,
    });
    expect(JSON.stringify(message)).toBe(before);
  });

  it("已经调用过工具则不动", () => {
    const message = textMessage("正在处理……", [
      { type: "tool-call", toolCallId: "c1", toolName: "py_app_launch" },
    ]);
    const before = JSON.stringify(message);
    withLaunchFallbackHint(message, "帮我打开Steam");
    expect(JSON.stringify(message)).toBe(before);
  });

  it("闲聊天不追加提示", () => {
    const message = textMessage("我无法直接打开软件。");
    const before = JSON.stringify(message);
    withLaunchFallbackHint(message, "你好，今天过得怎么样？");
    expect(JSON.stringify(message)).toBe(before);
  });

  it("正常回复不追加提示", () => {
    const message = textMessage("剪映已经打开了，你先导入素材吧。");
    const before = JSON.stringify(message);
    withLaunchFallbackHint(message, "帮我开一下那个可以剪辑视频的软件");
    expect(JSON.stringify(message)).toBe(before);
  });
});

describe("launch-intent 假工具 JSON 恢复", () => {
  it("从代码块恢复单一白名单工具调用", () => {
    const message = textMessage('```json\n{"name":"py_data_prepare","arguments":{"path":"sales.csv","share_full":false}}\n```');
    expect(hasFakeToolCallJson(message)).toBe(true);
    const result = recoverFakeToolCallJson(message, ["py_data_prepare", "ask_user"]);
    expect(result.recovered).toBe(true);
    expect(result.message.content).toHaveLength(1);
    expect(result.message.content[0]).toMatchObject({
      type: "tool-call",
      name: "py_data_prepare",
    });
    expect(JSON.parse(result.message.content[0].arguments)).toEqual({
      path: "sales.csv",
      share_full: false,
    });
  });

  it("兼容 OpenAI function 形状与字符串 arguments", () => {
    const message = textMessage(JSON.stringify({
      type: "function",
      function: { name: "ask_user", arguments: JSON.stringify({ questions: [] }) },
    }));
    const result = recoverFakeToolCallJson(message, ["ask_user"]);
    expect(result.recovered).toBe(true);
    expect(result.message.content[0].name).toBe("ask_user");
  });

  it("拒绝白名单外工具和多个工具调用", () => {
    const denied = recoverFakeToolCallJson(
      textMessage('{"name":"run_command","arguments":{}}'),
      ["py_data_prepare"],
    );
    expect(denied.recovered).toBe(false);
    const multiple = recoverFakeToolCallJson(
      textMessage(JSON.stringify({ tool_calls: [
        { name: "py_data_prepare", arguments: {} },
        { name: "ask_user", arguments: {} },
      ] })),
      ["py_data_prepare", "ask_user"],
    );
    expect(multiple.recovered).toBe(false);
  });

  it("抹除空包 JSON 并保留正常说明", () => {
    expect(FAKE_TOOL_CALL_INSTRUCTION).toContain("Function Calling");
    const message = {
      content: [
        { type: "text", text: '{"name":"py_data_prepare","arguments":{}}' },
        { type: "text", text: "正常说明" },
      ],
    };
    const blank = blankFakeToolCallJson(message);
    expect(blank.content).toEqual([{ type: "text", text: "正常说明" }]);
    expect(blankFakeToolCallJson(textMessage('{"name":"x","arguments":{}}')).content[0].text)
      .toBe(EMPTY_OPERATION_TEXT);
  });
});

describe("launch-intent userTextOf", () => {
  it("兼容字符串与 blocks 两种输入", () => {
    expect(userTextOf({ content: "你好" })).toBe("你好");
    expect(
      userTextOf({
        content: [
          { type: "text", text: "帮我打开" },
          { type: "image", url: "x" },
          { type: "text", text: "Steam" },
        ],
      }),
    ).toBe("帮我打开\nSteam");
    expect(userTextOf(undefined)).toBe("");
  });
});
