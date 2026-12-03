/**
 * 轨迹 REST（GET /api/v1/sessions/:sessionId/trajectory）
 *
 * 台账数据源：共享时间线 + step 卡。limit 截取最近 N 个调用卡（缺省 200），
 * 时间线始终全量返回（前端按 seq 区间切片组装 IN/OUT）。
 */
import { Body, Controller, Get, Param, Post, Query, UseGuards } from '@nestjs/common';
import { AuthGuard } from '../auth/auth.guard';
import { TrajectoryService } from './trajectory.service';
import { TrajectoryDebugService } from './trajectory-debug.service';
import type { TrajectoryDebugExportOptions, TrajectoryRunRef } from './trajectory.types';

@Controller()
@UseGuards(AuthGuard)
export class TrajectoryController {
  constructor(
    private readonly trajectoryService: TrajectoryService,
    private readonly trajectoryDebugService: TrajectoryDebugService,
  ) {}

  @Post('sessions/:sessionId/trajectory/debug-export')
  async exportDebugPackage(
    @Param('sessionId') sessionId: string,
    @Body() options: TrajectoryDebugExportOptions,
  ) {
    return this.trajectoryDebugService.exportPackage(sessionId, options || {});
  }

  @Post('trajectory/compare')
  async compareRuns(@Body() body: { left: TrajectoryRunRef; right: TrajectoryRunRef }) {
    return this.trajectoryDebugService.compare(body?.left, body?.right);
  }

  @Get('sessions/:sessionId/trajectory')
  async getTrajectory(
    @Param('sessionId') sessionId: string,
    @Query('limit') limit?: string,
  ) {
    const parsed = limit !== undefined ? Number.parseInt(limit, 10) : NaN;
    return this.trajectoryService.getTrajectory(
      sessionId,
      Number.isFinite(parsed) && parsed > 0 ? Math.min(parsed, 1000) : 200,
    );
  }
}
