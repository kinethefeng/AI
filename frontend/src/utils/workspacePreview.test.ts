import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

const mocks = vi.hoisted(() => ({
  ensureWorkspacePath: vi.fn(),
  openPath: vi.fn(),
  getRawFileUrl: vi.fn(),
  fetch: vi.fn(),
}))

vi.mock('@/stores/session', () => ({
  useSessionStore: () => ({ activeSessionId: 's1' }),
}))
vi.mock('@/stores/workspaceTree', () => ({
  useWorkspaceTreeStore: () => ({ ensureWorkspacePath: mocks.ensureWorkspacePath }),
}))
vi.mock('@/stores/layout', () => ({ useLayoutStore: vi.fn() }))
vi.mock('@/stores/tab', () => ({ useTabStore: vi.fn() }))
vi.mock('@/utils/browserUtils', () => ({ openInExternalBrowser: vi.fn() }))
vi.mock('@/components/ui/modalService', () => ({ openModal: vi.fn() }))
vi.mock('@/services/ApiService', () => ({
  apiService: { getWorkspaceRawFileUrl: mocks.getRawFileUrl },
}))
vi.mock('@/locales', () => ({ t: (key: string) => key }))

import {
  formatWorkspaceArtifactSize,
  normalizeWorkspaceArtifactPath,
  openWorkspaceArtifact,
  parseWorkspaceArtifacts,
} from './workspacePreview'

describe('workspace data artifacts', () => {
  beforeEach(() => {
    vi.clearAllMocks()
    vi.stubGlobal('window', { electronAPI: undefined })
    vi.stubGlobal('fetch', mocks.fetch)
    mocks.ensureWorkspacePath.mockResolvedValue('C:/workspace/s1')
    mocks.openPath.mockResolvedValue({ success: true })
    mocks.fetch.mockResolvedValue({ ok: true, status: 200 })
    mocks.getRawFileUrl.mockImplementation(
      (sessionId: string, filePath: string, options?: { download?: boolean }) =>
        `https://api.test/raw?session=${sessionId}&path=${encodeURIComponent(filePath)}${options?.download ? '&download=1' : ''}`,
    )
  })

  afterEach(() => {
    vi.unstubAllGlobals()
  })

  it('统一 Windows 相对路径并拒绝穿越、绝对路径与不支持类型', () => {
    expect(normalizeWorkspaceArtifactPath('.\\cleaned\\sales.xlsx')).toBe('cleaned/sales.xlsx')
    expect(() => normalizeWorkspaceArtifactPath('../secret.csv')).toThrowError(
      expect.objectContaining({ code: 'INVALID_PATH' }),
    )
    expect(() => normalizeWorkspaceArtifactPath('C:/secret.csv')).toThrowError(
      expect.objectContaining({ code: 'INVALID_PATH' }),
    )
    expect(() => normalizeWorkspaceArtifactPath('payload.exe')).toThrowError(
      expect.objectContaining({ code: 'UNSUPPORTED_TYPE' }),
    )
  })

  it('解析、去重并过滤工具元数据中的坏产物', () => {
    const artifacts = parseWorkspaceArtifacts({
      artifacts: [
        { name: 'clean.csv', path: 'out/clean.csv', mediaType: 'text/csv', bytes: 2048, sha256: 'abc' },
        { name: 'duplicate.csv', path: 'out\\clean.csv', bytes: 1 },
        { name: 'escape.csv', path: '../escape.csv', bytes: 1 },
        { name: 'bad.xlsx', path: 'out/bad.xlsx', bytes: 'nope' },
      ],
    })

    expect(artifacts).toEqual([
      { name: 'clean.csv', path: 'out/clean.csv', mediaType: 'text/csv', bytes: 2048, sha256: 'abc' },
    ])
    expect(formatWorkspaceArtifactSize(2048)).toBe('2.0 KB')
    expect(formatWorkspaceArtifactSize(0)).toBe('0 B')
  })

  it('Electron 使用会话工作区和相对路径调用系统默认程序', async () => {
    vi.stubGlobal('window', { electronAPI: { openPath: mocks.openPath } })

    await openWorkspaceArtifact('s1', 'out\\clean.xlsx')

    expect(mocks.ensureWorkspacePath).toHaveBeenCalledWith('s1')
    expect(mocks.openPath).toHaveBeenCalledWith('C:/workspace/s1', 'out/clean.xlsx')
    expect(mocks.fetch).not.toHaveBeenCalled()
  })

  it('Electron 返回文件不存在时抛出明确错误', async () => {
    vi.stubGlobal('window', { electronAPI: { openPath: mocks.openPath } })
    mocks.openPath.mockResolvedValue({ success: false, code: 'NOT_FOUND', error: 'missing' })

    await expect(openWorkspaceArtifact('s1', 'out/missing.csv')).rejects.toMatchObject({
      code: 'NOT_FOUND',
      message: 'chat.workspace.artifactNotFound',
    })
  })

  it('Web 下载前先做 HEAD 校验，再通过 download=1 链接下载', async () => {
    const link = {
      href: '',
      rel: '',
      target: '',
      download: '',
      click: vi.fn(),
      remove: vi.fn(),
    }
    vi.stubGlobal('document', {
      createElement: vi.fn(() => link),
      body: { appendChild: vi.fn() },
    })

    await openWorkspaceArtifact('s1', 'out/清洗.xlsx', 'download')

    expect(mocks.fetch).toHaveBeenCalledWith(
      'https://api.test/raw?session=s1&path=out%2F%E6%B8%85%E6%B4%97.xlsx',
      { method: 'HEAD', credentials: 'include' },
    )
    expect(link.href).toContain('download=1')
    expect(link.download).toBe('清洗.xlsx')
    expect(link.click).toHaveBeenCalledOnce()
    expect(link.remove).toHaveBeenCalledOnce()
  })

  it('Web 文件不存在时不创建打开链接', async () => {
    mocks.fetch.mockResolvedValue({ ok: false, status: 404 })
    const createElement = vi.fn()
    vi.stubGlobal('document', { createElement, body: { appendChild: vi.fn() } })

    await expect(openWorkspaceArtifact('s1', 'out/missing.csv')).rejects.toMatchObject({
      code: 'NOT_FOUND',
    })
    expect(createElement).not.toHaveBeenCalled()
  })

  it('网络异常与缺失会话都有稳定错误码', async () => {
    mocks.fetch.mockRejectedValue(new Error('offline'))
    await expect(openWorkspaceArtifact('s1', 'out/clean.csv')).rejects.toMatchObject({
      code: 'NETWORK_ERROR',
    })

    mocks.fetch.mockClear()
    await expect(openWorkspaceArtifact('', 'out/clean.csv')).rejects.toMatchObject({
      code: 'MISSING_SESSION',
    })
    expect(mocks.fetch).not.toHaveBeenCalled()
  })
})
