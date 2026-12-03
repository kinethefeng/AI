import { describe, expect, it, vi } from 'vitest'
import type { ApiContext } from './api-context'
import { trajectoryApi } from './trajectory.api'

function makeContext() {
  const request = vi.fn().mockResolvedValue({})
  return { ctx: { _request: request } as unknown as ApiContext, request }
}

describe('trajectoryApi', () => {
  it('拉取轨迹时编码会话 ID 并携带 limit', async () => {
    const { ctx, request } = makeContext()

    await trajectoryApi.fetchTrajectory.call(ctx, 'session/a b', { limit: 25 })

    expect(request).toHaveBeenCalledWith('/sessions/session%2Fa%20b/trajectory?limit=25')
  })

  it('导出调试包使用 POST 并传递脱敏选项', async () => {
    const { ctx, request } = makeContext()
    const options = { turnId: 'turn-1', step: 2, requestId: 'req-1', includeContent: true }

    await trajectoryApi.exportDebugPackage.call(ctx, 'session/a b', options)

    expect(request).toHaveBeenCalledWith('/sessions/session%2Fa%20b/trajectory/debug-export', {
      method: 'POST',
      data: options,
    })
  })

  it('对比运行使用 POST 并传递左右引用', async () => {
    const { ctx, request } = makeContext()
    const left = { sessionId: 'left', turnId: 'turn-left' }
    const right = { sessionId: 'right', step: 1 }

    await trajectoryApi.compareRuns.call(ctx, left, right)

    expect(request).toHaveBeenCalledWith('/trajectory/compare', {
      method: 'POST',
      data: { left, right },
    })
  })
})
