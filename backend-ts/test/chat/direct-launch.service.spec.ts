/// <reference types="jest" />

import { describe, expect, it, jest } from "@jest/globals";
import { DirectLaunchService } from "../../src/modules/chat/direct-launch.service";

function createService() {
  const messageStore = {
    ensureSession: jest.fn(async (_sessionId: string) => undefined),
    importEvents: jest.fn(async (_sessionId: string, _events: any[]) => undefined),
  };
  const streamManager = {
    startStream: jest.fn(() => true),
    publish: jest.fn(),
    stopStream: jest.fn(),
  };
  const service = new DirectLaunchService(messageStore as any, streamManager as any);
  return { service, messageStore, streamManager };
}

describe("DirectLaunchService 轻量启动路由", () => {
  it("明确启动指令提取应用名", () => {
    const { service } = createService();
    expect(service.extractAppName("帮我打开腾讯QQ。")).toBe("腾讯QQ");
    expect(service.extractAppName("好的，帮我启动微信")).toBe("微信");
  });

  it("高置信度裸应用名走直启，闲聊和技术名词不误判", () => {
    const { service } = createService();
    expect(service.extractAppName("腾讯QQ")).toBe("腾讯QQ");
    expect(service.extractAppName("腾讯QQ。")).toBe("腾讯QQ");
    expect(service.extractAppName("QQ")).toBe("QQ");
    expect(service.extractAppName("你好")).toBeNull();
    expect(service.extractAppName("Python")).toBeNull();
    expect(service.extractAppName("腾讯QQ已成功启动")).toBeNull();
  });

  it("纯匹配不执行脚本、不落库、不发事件", () => {
    const { service, messageStore, streamManager } = createService();
    const resolveBrickDir = jest.spyOn(service as any, "resolveBrickDir");
    const runRunner = jest.spyOn(service as any, "runRunner");

    expect(service.matchDirectLaunch("腾讯QQ")).toEqual({
      appName: "腾讯QQ",
      input: "打开腾讯QQ",
    });
    expect(resolveBrickDir).not.toHaveBeenCalled();
    expect(runRunner).not.toHaveBeenCalled();
    expect(messageStore.importEvents).not.toHaveBeenCalled();
    expect(streamManager.startStream).not.toHaveBeenCalled();
  });

  it("裸应用名归一成启动指令，落库仍保留用户原文", async () => {
    const { service, messageStore } = createService();
    jest.spyOn(service as any, "resolveBrickDir").mockReturnValue("C:\\bricks");
    const runRunner = jest.spyOn(service as any, "runRunner").mockResolvedValue({
      ok: true,
      mode: "direct",
      skipped_llm: true,
      message: { content: "腾讯QQ 已成功启动。" },
    });

    const result = await service.tryHandle({
      sessionId: "s1",
      content: "腾讯QQ",
    });

    expect(runRunner).toHaveBeenCalledWith("C:\\bricks", "打开腾讯QQ");
    expect(result?.appName).toBe("腾讯QQ");
    expect(result?.text).toContain("已成功启动");
    const events = messageStore.importEvents.mock.calls[0][1] as any[];
    expect(events.find((event) => event.type === "user/message")?.data.blocks[0].text).toBe("腾讯QQ");
  });
});
