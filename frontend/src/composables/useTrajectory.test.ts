import { beforeEach, describe, expect, it, vi } from 'vitest'
import { effectScope, nextTick, ref } from 'vue'
import type {
  TrajectoryDebugPackage,
  TrajectoryRunComparison,
  TrajectoryView,
} from '@/services/modules/trajectory.api'

const apiMocks = vi.hoisted(() => ({
  fetchTrajectory: vi.fn(),
  exportDebugPackage: vi.fn(),
  compareRuns: vi.fn(),
}))
vi.mock('@/services/ApiService', () => ({ apiService: apiMocks }))

import { useTrajectory } from './useTrajectory'

const emptyView: TrajectoryView = {
  envelope: null,
  envelopes: [],
  timeline: [],
  steps: [],
  events: [],
  available: true,
  totalSteps: 0,
}

const debugPackage: TrajectoryDebugPackage = {
  schemaVersion: 1,
  kind: 'guada-trajectory-debug',
  generatedAt: '2026-11-24T00:00:00.000Z',
  sessionId: 's1',
  selection: {},
  redaction: { secrets: true, paths: true, content: true },
  trajectory: emptyView,
}

const comparison: TrajectoryRunComparison = {
  schemaVersion: 1,
  generatedAt: '2026-11-24T00:00:00.000Z',
  left: { sessionId: 's1' },
  right: { sessionId: 's2' },
  rows: [],
  summary: { added: 0, removed: 0, changed: 0, unchanged: 0 },
}

describe('useTrajectory debug helpers', () => {
  beforeEach(() => {
    apiMocks.fetchTrajectory.mockReset()
    apiMocks.exportDebugPackage.mockReset()
    apiMocks.compareRuns.mockReset()
  })

  it('按当前会话导出调试包并传递选项', async () => {
    apiMocks.exportDebugPackage.mockResolvedValue(debugPackage)
    const sid = ref<string | null>('s1')
    const scope = effectScope()
    const api = scope.run(() => useTrajectory(sid))!

    const result = await api.exportDebugPackage({ turnId: 'turn-1', includeContent: true })

    expect(apiMocks.exportDebugPackage).toHaveBeenCalledWith('s1', { turnId: 'turn-1', includeContent: true })
    expect(result).toEqual(debugPackage)
    expect(api.debugExportLoading.value).toBe(false)
    scope.stop()
  })

  it('对比两次运行并保存结果', async () => {
    apiMocks.compareRuns.mockResolvedValue(comparison)
    const sid = ref<string | null>('s1')
    const scope = effectScope()
    const api = scope.run(() => useTrajectory(sid))!
    const left = { sessionId: 's1', turnId: 'turn-1' }
    const right = { sessionId: 's2', step: 1 }

    const result = await api.compareRuns(left, right)

    expect(apiMocks.compareRuns).toHaveBeenCalledWith(left, right)
    expect(result).toEqual(comparison)
    expect(api.comparison.value).toEqual(comparison)
    expect(api.compareLoading.value).toBe(false)
    scope.stop()
  })

  it('会话切换后丢弃迟到的旧导出响应', async () => {
    let resolveOld: (value: TrajectoryDebugPackage) => void = () => {}
    apiMocks.exportDebugPackage.mockImplementation(() => new Promise<TrajectoryDebugPackage>((resolve) => {
      resolveOld = resolve
    }))
    const sid = ref<string | null>('s1')
    const scope = effectScope()
    const api = scope.run(() => useTrajectory(sid))!

    const pending = api.exportDebugPackage({})
    sid.value = 's2'
    await nextTick()
    resolveOld(debugPackage)

    await expect(pending).resolves.toBeNull()
    expect(api.debugError.value).toBeNull()
    scope.stop()
  })

  it('导出失败时返回空结果并保留错误信息', async () => {
    apiMocks.exportDebugPackage.mockRejectedValue(new Error('export failed'))
    const sid = ref<string | null>('s1')
    const scope = effectScope()
    const api = scope.run(() => useTrajectory(sid))!

    await expect(api.exportDebugPackage({})).resolves.toBeNull()
    expect(api.debugError.value).toBe('export failed')
    expect(api.debugExportLoading.value).toBe(false)
    scope.stop()
  })
})
