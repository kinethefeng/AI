import { describe, expect, it } from '@jest/globals';
import {
  groupOfTool,
  lastUserText,
  narrowResolvedPluginsForDataPrep,
  narrowResolvedPluginsForLocalTurn,
  narrowResolvedPluginsForRoute,
  narrowResolvedPluginsForTurn,
  normalizeSceneMode,
} from '../../src/modules/tools/tool-subset.util';
import type {
  ResolvedPluginInfo,
  ToolHandlerDef,
} from '../../src/modules/plugins/types/plugin.types';

function tool(name: string, toolSet: string, readOnly = false): ToolHandlerDef {
  return { name, toolSet, description: name, readOnly } as ToolHandlerDef;
}

function resolved(
  pluginId: string,
  kits: Array<{ id: string; tools: ToolHandlerDef[]; loadMode?: string }>,
): ResolvedPluginInfo {
  const allTools = kits.flatMap((k) => k.tools);
  return {
    enabled: true,
    effective: 'default',
    plugin: { id: pluginId, name: pluginId } as any,
    enabledTools: allTools,
    allTools,
    enabledToolKits: kits.map((k) => ({
      id: k.id,
      name: k.id,
      loadMode: k.loadMode ?? 'eager',
      enabled: true,
      toolCount: k.tools.length,
      promptCount: 0,
    })),
    workspaceProviders: [],
    attachmentTypes: [],
    uiPages: [],
    source: 'builtin',
    pluginPath: '',
  } as unknown as ResolvedPluginInfo;
}

function pythonBricksResolved(): ResolvedPluginInfo[] {
  return [
    resolved('python-bricks', [
      { id: 'python_bricks_core', tools: [tool('py_skill_learn', 'python_bricks_core')] },
      {
        id: 'python_bricks_system',
        tools: [
          tool('py_app_launch', 'python_bricks_system'),
          tool('py_wait_window', 'python_bricks_system'),
        ],
      },
      {
        id: 'python_bricks_file',
        tools: [
          tool('py_file_read', 'python_bricks_file'),
          tool('py_file_write', 'python_bricks_file'),
          tool('py_search', 'python_bricks_file'),
        ],
      },
      {
        id: 'python_bricks_dev',
        tools: [
          tool('py_run_command', 'python_bricks_dev'),
          tool('py_job_read', 'python_bricks_dev'),
        ],
      },
      {
        id: 'python_bricks_ui',
        tools: [tool('py_ui_click', 'python_bricks_ui')],
      },
    ]),
    resolved('shell', [{ id: 'shell', tools: [tool('run_command', 'shell')] }]),
  ];
}

function names(list: ResolvedPluginInfo[]): string[] {
  return list.flatMap((rp) => rp.allTools.map((t) => t.name)).sort();
}

describe('tool-subset 分组识别', () => {
  it('Python 积木按工具包 id 归组', () => {
    expect(groupOfTool(tool('py_app_launch', 'python_bricks_system'))).toBe('system');
    expect(groupOfTool(tool('py_run_command', 'python_bricks_dev'))).toBe('dev');
  });

  it('宿主 shell 工具按名字归入 dev', () => {
    expect(groupOfTool(tool('run_command', 'shell'))).toBe('dev');
  });

  it('未知工具不参与场景裁剪', () => {
    expect(groupOfTool(tool('mcp__foo', 'mcp_alpha'))).toBeNull();
  });

  it('场景模式非法值回落 daily', () => {
    expect(normalizeSceneMode('DEV')).toBe('dev');
    expect(normalizeSceneMode('whatever')).toBe('daily');
    expect(normalizeSceneMode(undefined)).toBe('daily');
  });
});

describe('tool-subset 场景收窄', () => {
  it('daily 模式不下发 dev / ui 分组（含宿主 run_command）', () => {
    const out = narrowResolvedPluginsForTurn(pythonBricksResolved(), {
      userText: '帮我看看这个项目',
      sceneMode: 'daily',
    });
    const list = names(out);
    expect(list).toEqual([
      'py_app_launch',
      'py_file_read',
      'py_file_write',
      'py_search',
      'py_skill_learn',
      'py_wait_window',
    ]);
    expect(list).not.toContain('py_run_command');
    expect(list).not.toContain('run_command');
    expect(list).not.toContain('py_ui_click');
  });

  it('dev 模式才下发 dev / ui 分组', () => {
    const out = narrowResolvedPluginsForTurn(pythonBricksResolved(), {
      userText: '帮我看看这个项目',
      sceneMode: 'dev',
    });
    const list = names(out);
    expect(list).toContain('py_run_command');
    expect(list).toContain('run_command');
    expect(list).toContain('py_ui_click');
  });

  it('未知分组（MCP / 懒加载）在 daily 下保留', () => {
    const input = [
      ...pythonBricksResolved(),
      resolved('mcp', [{ id: 'mcp_alpha', tools: [tool('mcp__a1', 'mcp_alpha')] }]),
      resolved('workflow', [
        { id: 'workflow', tools: [tool('workflow_run', 'workflow')], loadMode: 'lazy' },
      ]),
    ];
    const list = names(
      narrowResolvedPluginsForTurn(input, { userText: '你好', sceneMode: 'daily' }),
    );
    expect(list).toContain('mcp__a1');
    expect(list).toContain('workflow_run');
  });
});

describe('tool-subset 启动意图收窄', () => {
  it('“打开剪映”只剩启动链路工具，命令执行彻底消失', () => {
    const out = narrowResolvedPluginsForTurn(pythonBricksResolved(), {
      userText: '打开剪映',
      sceneMode: 'daily',
    });
    expect(names(out)).toEqual([
      'py_app_launch',
      'py_file_read',
      'py_search',
      'py_skill_learn',
      'py_wait_window',
    ]);
  });

  it('即使 dev 模式，启动意图回合也不下发命令工具', () => {
    const out = narrowResolvedPluginsForTurn(pythonBricksResolved(), {
      userText: '帮我打开Steam',
      sceneMode: 'dev',
    });
    const list = names(out);
    expect(list).toContain('py_app_launch');
    expect(list).not.toContain('py_run_command');
    expect(list).not.toContain('run_command');
  });

  it('文件类请求不触发启动收窄', () => {
    const out = narrowResolvedPluginsForTurn(pythonBricksResolved(), {
      userText: '把桌面上的 123.txt 打开给我看看',
      sceneMode: 'dev',
    });
    const list = names(out);
    expect(list).toContain('py_run_command');
    expect(list).toContain('py_file_read');
  });

  it('无工具可保留时返回空工具面（而不是保留全量）', () => {
    const input = [resolved('shell', [{ id: 'shell', tools: [tool('run_command', 'shell')] }])];
    const out = narrowResolvedPluginsForTurn(input, {
      userText: '打开剪映',
      sceneMode: 'daily',
    });
    expect(names(out)).toEqual([]);
  });
});

describe('tool-subset 双模型路由安全边界', () => {
  it('数据准备路由只允许预定义清洗与用户确认，原始读取、写入和命令彻底消失', () => {
    const input = [resolved('data', [{
      id: 'data-tools',
      tools: [
        tool('py_data_prepare', 'python_bricks_file'),
        tool('ask_user', 'python_bricks_core'),
        tool('py_data_profile', 'python_bricks_file', true),
        tool('py_file_read', 'python_bricks_file', true),
        tool('py_file_write', 'python_bricks_file'),
        tool('py_run_command', 'python_bricks_dev'),
      ],
    }])];
    const allowedTools = [
      'py_data_prepare',
      'ask_user',
      'py_data_profile',
      'py_file_read',
      'py_file_write',
      'py_run_command',
    ];

    expect(names(narrowResolvedPluginsForDataPrep(input, 'dev'))).toEqual([
      'ask_user',
      'py_data_prepare',
    ]);
    expect(names(narrowResolvedPluginsForRoute(input, {
      stage: 'data-prep',
      sceneMode: 'dev',
      allowedTools,
    }))).toEqual(['ask_user', 'py_data_prepare']);
  });

  it('普通本地数据查询只保留特征、清洗和读取工具', () => {
    const input = [resolved('data', [{
      id: 'data-tools',
      tools: [
        tool('py_data_profile', 'python_bricks_file', true),
        tool('py_data_prepare', 'python_bricks_file'),
        tool('py_file_read', 'python_bricks_file', true),
        tool('py_file_write', 'python_bricks_file'),
        tool('py_run_command', 'python_bricks_dev'),
      ],
    }])];

    expect(names(narrowResolvedPluginsForLocalTurn(
      input,
      '查看 sales.xlsx 的数据',
      'dev',
    ))).toEqual(['py_data_prepare', 'py_data_profile', 'py_file_read']);
  });

  it('Executor 即使获得计划授权，也不能逃逸到 UI、远程、子代理或工作流', () => {
    const input = [
      ...pythonBricksResolved(),
      resolved('control', [{
        id: 'control',
        tools: [
          tool('remote_transfer', 'control'),
          tool('subagent_spawn', 'control'),
          tool('workflow_run', 'control'),
          tool('tool_use', 'control'),
        ],
      }]),
    ];
    const allowedTools = [
      'py_file_write',
      'py_ui_click',
      'remote_transfer',
      'subagent_spawn',
      'workflow_run',
      'tool_use',
    ];
    const out = narrowResolvedPluginsForRoute(input, {
      stage: 'executor',
      sceneMode: 'dev',
      allowedTools,
    });
    expect(names(out)).toEqual(['py_file_write']);
  });
});

describe('tool-subset lastUserText', () => {
  it('取最后一条用户文本消息', () => {
    expect(
      lastUserText([
        { role: 'user', content: '第一句' },
        { role: 'assistant', content: '回复' },
        { role: 'user', content: [{ type: 'text', text: '打开剪映' }] },
        { role: 'assistant', content: [{ type: 'tool-call' }] },
      ]),
    ).toBe('打开剪映');
    expect(lastUserText(undefined)).toBe('');
  });
});
