/// <reference types="jest" />

import { describe, expect, it } from '@jest/globals';
import { OpenAIAdapter } from '../../src/modules/llm-core/adapters/openai.adapter';
import type { Message } from '../../src/common/types/conversation.types';

/** 测试 stub：能力服务按显式 map 提供 wire 值（真实实现从 store 查表） */
function makeCapabilityStub(map?: Record<string, string> | ((model: string, level: string) => string | undefined)) {
  return {
    resolveThinkingWireValue: (_pid: string | undefined, model: string | undefined, level: string | undefined) => {
      if (!level) return undefined;
      if (typeof map === 'function') return map(model || '', level);
      return map?.[level];
    },
    resolveThinkingOff: () => ({ supported: true }),
  } as any;
}

function userMsg(id: string, text: string): Message {
  return {
    id,
    role: 'user',
    kind: 'user',
    source: { kind: 'user' },
    metadata: {},
    content: [{ type: 'text', text }],
  };
}

describe('OpenAIAdapter system 映射（envelope 独立字段）', () => {
  it('有 system 时：作为消息数组首条 {role:system}', async () => {
    const adapter = new OpenAIAdapter(makeCapabilityStub());
    const out = await (adapter as any).formatMessages(
      [userMsg('u1', 'hi')],
      'sys prompt',
    );
    expect(out[0]).toEqual({ role: 'system', content: 'sys prompt' });
    expect(out[1]).toMatchObject({ role: 'user' });
    expect(out).toHaveLength(2);
  });

  it('无 system 时：不插入 system 首条', async () => {
    const adapter = new OpenAIAdapter(makeCapabilityStub());
    const out = await (adapter as any).formatMessages(
      [userMsg('u1', 'hi')],
      undefined,
    );
    expect(out).toHaveLength(1);
    expect(out[0]).toMatchObject({ role: 'user' });
  });

  it('空 system 字符串按无 system 处理', async () => {
    const adapter = new OpenAIAdapter(makeCapabilityStub());
    const out = await (adapter as any).formatMessages(
      [userMsg('u1', 'hi')],
      '',
    );
    expect(out).toHaveLength(1);
  });

  it('工具选择策略映射到 tool_choice，缺省仍为 auto', () => {
    const adapter = new OpenAIAdapter(makeCapabilityStub());
    const base = {
      model: 'm',
      messages: [],
      stream: false,
      tools: [{
        name: 'read_file',
        description: 'read',
        parameters: { type: 'object', properties: {} },
      }],
    };
    expect((adapter as any).buildRequestParam({ ...base, toolChoice: 'required' }).tool_choice).toBe('required');
    const named = { type: 'function', function: { name: 'read_file' } };
    expect((adapter as any).buildRequestParam({ ...base, toolChoice: named }).tool_choice).toEqual(named);
    expect((adapter as any).buildRequestParam(base).tool_choice).toBe('auto');
  });
});
