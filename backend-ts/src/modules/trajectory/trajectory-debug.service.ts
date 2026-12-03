import { BadRequestException, Injectable, NotFoundException } from '@nestjs/common';
import * as crypto from 'crypto';
import type { Message, MessageNode } from '../../common/persistence/types';
import type {
  TrajectoryComparableStep,
  TrajectoryCompareDifference,
  TrajectoryDebugExportOptions,
  TrajectoryDebugPackage,
  TrajectoryDebugSelection,
  TrajectoryRunComparison,
  TrajectoryRunRef,
  TrajectoryStepView,
  TrajectoryView,
} from './trajectory.types';
import { TrajectoryService } from './trajectory.service';

const SENSITIVE_KEY_RE = /(?:authorization|proxy-authorization|cookie|set-cookie|api[_-]?key|access[_-]?token|refresh[_-]?token|token|password|passwd|secret|credential|private[_-]?key)/i;
const EMBEDDED_SECRET_RE = /((?:api[_-]?key|access[_-]?token|refresh[_-]?token|token|password|secret|authorization)["']?\s*[:=]\s*["']?)[^"',\s}]+/gi;
const BEARER_RE = /\bBearer\s+[A-Za-z0-9._~+/-]+=*/gi;
const TOKEN_RE = /\b(?:sk-[A-Za-z0-9_-]{8,}|ghp_[A-Za-z0-9]{20,}|github_pat_[A-Za-z0-9_]{20,})\b/g;
const WINDOWS_USER_PATH_RE = /[A-Za-z]:\\Users\\[^\\/\s"'<>|]+(?:\\[^\s"'<>|]*)?/g;
const UNIX_USER_PATH_RE = /\/(?:home|Users)\/[^/\s"'<>]+(?:\/[^\s"'<>]*)?/g;
const URL_CREDENTIAL_RE = /(https?:\/\/)[^/\s:@]+:[^/\s@]+@/gi;

function hash(value: unknown): string {
  return crypto.createHash('sha256').update(JSON.stringify(value)).digest('hex');
}

function redactString(value: string): string {
  return value
    .replace(URL_CREDENTIAL_RE, '$1[redacted]@')
    .replace(BEARER_RE, 'Bearer [redacted]')
    .replace(TOKEN_RE, '[redacted-token]')
    .replace(EMBEDDED_SECRET_RE, '$1[redacted]')
    .replace(WINDOWS_USER_PATH_RE, '[redacted-path]')
    .replace(UNIX_USER_PATH_RE, '[redacted-path]');
}

function redactValue(value: unknown, includeContent: boolean): unknown {
  if (typeof value === 'string') return redactString(value);
  if (Array.isArray(value)) return value.map((item) => redactValue(item, includeContent));
  if (value && typeof value === 'object') {
    const output: Record<string, unknown> = {};
    for (const [key, item] of Object.entries(value as Record<string, unknown>)) {
      output[key] = SENSITIVE_KEY_RE.test(key) ? '[redacted]' : redactValue(item, includeContent);
    }
    return output;
  }
  return value;
}

function redactToolArguments(value: unknown, includeContent: boolean): string {
  if (!includeContent) return '{"redacted":true}';
  if (typeof value !== 'string') {
    return JSON.stringify(redactValue(value, true)) ?? redactString(String(value));
  }
  try {
    const parsed = JSON.parse(value) as unknown;
    return JSON.stringify(redactValue(parsed, true)) ?? redactString(value);
  } catch {
    return redactString(value);
  }
}

function redactMessage(message: MessageNode | Message, includeContent: boolean): MessageNode | Message {
  const content = message.content.map((block): Message['content'][number] => {
    if (block.type === 'text') {
      return { ...block, text: includeContent ? redactString(block.text) : '[content omitted]' };
    }
    if (block.type === 'tool-call') {
      return {
        ...block,
        arguments: redactToolArguments(block.arguments, includeContent),
      };
    }
    if (block.type === 'tool-result') {
      return { ...block, content: includeContent ? redactString(block.content) : '[content omitted]' };
    }
    if (block.type === 'image') return { type: 'text', text: '[image omitted]' };
    if (block.type === 'reasoning') return { ...block, summary: '[reasoning omitted]' };
    return redactValue(block, includeContent) as Message['content'][number];
  });
  return {
    ...message,
    content,
    metadata: redactValue(message.metadata || {}, includeContent) as Message['metadata'],
  } as MessageNode | Message;
}

@Injectable()
export class TrajectoryDebugService {
  constructor(private readonly trajectoryService: TrajectoryService) {}

  async exportPackage(sessionId: string, options: TrajectoryDebugExportOptions = {}): Promise<TrajectoryDebugPackage> {
    const selection: TrajectoryDebugSelection = {
      ...(options.turnId ? { turnId: options.turnId } : {}),
      ...(options.step !== undefined ? { step: options.step } : {}),
      ...(options.requestId ? { requestId: options.requestId } : {}),
    };
    const view = await this.trajectoryService.getTrajectory(sessionId, 1000);
    const steps = this.selectSteps(view, selection);
    if (steps.length === 0) throw new NotFoundException('所选轨迹范围没有调用步骤');

    const includeContent = options.includeContent === true;
    const selected = this.sliceView(view, steps, selection);
    const redacted = this.redactView(selected, includeContent);
    return {
      schemaVersion: 1,
      kind: 'guada-trajectory-debug',
      generatedAt: new Date().toISOString(),
      sessionId,
      selection,
      redaction: { secrets: true, paths: true, content: includeContent },
      trajectory: redacted,
    };
  }

  async compare(left: TrajectoryRunRef, right: TrajectoryRunRef): Promise<TrajectoryRunComparison> {
    if (!left?.sessionId || !right?.sessionId) throw new BadRequestException('左右运行必须包含 sessionId');
    const [leftView, rightView] = await Promise.all([
      this.trajectoryService.getTrajectory(left.sessionId, 1000),
      this.trajectoryService.getTrajectory(right.sessionId, 1000),
    ]);
    const leftSteps = this.selectSteps(leftView, left, false);
    const rightSteps = this.selectSteps(rightView, right, false);
    if (leftSteps.length === 0 || rightSteps.length === 0) throw new NotFoundException('对比范围没有调用步骤');

    const leftGroups = this.groupSteps(leftView, leftSteps);
    const rightGroups = this.groupSteps(rightView, rightSteps);
    const keys = [...leftGroups.keys(), ...[...rightGroups.keys()].filter((key) => !leftGroups.has(key))];
    const rows: TrajectoryRunComparison['rows'] = [];
    const summary = { added: 0, removed: 0, changed: 0, unchanged: 0 };

    for (const key of keys) {
      const leftItems = leftGroups.get(key) || [];
      const rightItems = rightGroups.get(key) || [];
      const count = Math.max(leftItems.length, rightItems.length);
      for (let index = 0; index < count; index += 1) {
        const leftStep = leftItems[index];
        const rightStep = rightItems[index];
        const differences = this.diffSteps(leftStep, rightStep);
        const rowKey = `${key}#${index + 1}`;
        rows.push({
          key: rowKey,
          stage: (rightStep || leftStep)!.stage,
          cycle: (rightStep || leftStep)!.cycle,
          step: (rightStep || leftStep)!.step,
          ...(leftStep ? { left: leftStep } : {}),
          ...(rightStep ? { right: rightStep } : {}),
          differences,
        });
        if (!leftStep) summary.added += 1;
        else if (!rightStep) summary.removed += 1;
        else if (differences.length) summary.changed += 1;
        else summary.unchanged += 1;
      }
    }

    return {
      schemaVersion: 1,
      generatedAt: new Date().toISOString(),
      left,
      right,
      rows,
      summary,
    };
  }

  private selectSteps(view: TrajectoryView, selection: TrajectoryDebugSelection, required = true): TrajectoryStepView[] {
    const hasFilter = Boolean(selection.turnId || selection.requestId || selection.step !== undefined);
    const steps = hasFilter
      ? view.steps.filter((step) =>
          (!selection.turnId || step.turnId === selection.turnId) &&
          (!selection.requestId || step.requestId === selection.requestId) &&
          (selection.step === undefined || step.step === selection.step))
      : view.steps;
    if (required && steps.length === 0) throw new NotFoundException('所选轨迹范围没有调用步骤');
    return steps;
  }

  private sliceView(view: TrajectoryView, steps: TrajectoryStepView[], selection: TrajectoryDebugSelection): TrajectoryView {
    const fromSeq = Math.min(...steps.map((step) => step.input.fromSeq));
    const finiteEnds = steps.map((step) => step.output.toSeq).filter((seq) => Number.isFinite(seq));
    const toSeq = finiteEnds.length ? Math.max(...finiteEnds) : Number.MAX_SAFE_INTEGER;
    const turnIds = new Set(steps.map((step) => step.turnId).filter((id): id is string => Boolean(id)));
    const inRange = (seq: number) => seq >= fromSeq && seq <= toSeq;
    return {
      ...view,
      steps,
      timeline: view.timeline.filter((node) => inRange(node.seq) || Boolean(node.turnId && turnIds.has(node.turnId))),
      events: view.events.filter((event) => {
        if (inRange(event.seq)) return true;
        const data = event.data as { turnId?: string } | undefined;
        return Boolean(
          (event.node?.turnId && turnIds.has(event.node.turnId)) ||
          (data?.turnId && turnIds.has(data.turnId)) ||
          (selection.turnId && event.type === 'turn/start' && data?.turnId === selection.turnId),
        );
      }),
      envelopes: view.envelopes.filter((envelope) => envelope.seq <= toSeq),
      totalSteps: steps.length,
    };
  }

  private redactView(view: TrajectoryView, includeContent: boolean): TrajectoryView {
    const redacted = redactValue(view, includeContent) as TrajectoryView;
    redacted.timeline = view.timeline.map((node) => redactMessage(node, includeContent) as TrajectoryView['timeline'][number]);
    redacted.events = view.events.map((event) => ({
      ...event,
      ...(event.node ? { node: redactMessage(event.node, includeContent) as TrajectoryView['timeline'][number] } : {}),
      ...(event.data ? { data: redactValue(event.data, includeContent) as Record<string, unknown> } : {}),
    }));
    redacted.steps = redacted.steps.map((step, index) => {
      const source = view.steps[index]!;
      return {
        ...step,
        ...(source.error ? { error: { ...step.error, message: redactString(source.error.message) } } : {}),
        input: {
          ...step.input,
          ...(source.input.transient
            ? { transient: source.input.transient.map((message) => redactMessage(message, includeContent) as TrajectoryView['timeline'][number]) }
            : {}),
          ...(source.input.fullInput
            ? { fullInput: source.input.fullInput.map((message) => redactMessage(message, includeContent) as TrajectoryView['timeline'][number]) }
            : {}),
        },
      };
    });
    return redacted;
  }

  private groupSteps(view: TrajectoryView, steps: TrajectoryStepView[]): Map<string, TrajectoryComparableStep[]> {
    const groups = new Map<string, TrajectoryComparableStep[]>();
    for (const step of steps) {
      const stage = step.route?.stage || step.source;
      const cycle = step.route?.cycle ?? 1;
      const executorStep = step.route?.executorStep;
      const key = `${stage}|${cycle}|${executorStep ?? `step-${step.step}`}`;
      const inputNodes = view.timeline.filter((node) => node.seq >= step.input.fromSeq && node.seq <= step.input.toSeq);
      const outputNodes = view.timeline.filter((node) => node.seq >= step.output.fromSeq && node.seq <= step.output.toSeq);
      const toolNames = outputNodes.flatMap((node) =>
        node.role === 'assistant'
          ? node.content.filter((block) => block.type === 'tool-call').map((block) => block.name)
          : []);
      const comparable: TrajectoryComparableStep = {
        stage,
        cycle,
        ...(executorStep !== undefined ? { executorStep } : {}),
        step: step.step,
        ...(step.model ? { model: step.model } : {}),
        ...(step.provider ? { provider: step.provider } : {}),
        status: step.status,
        ...(step.finishReason ? { finishReason: step.finishReason } : {}),
        durationMs: step.durationMs,
        ...(step.usage ? { usage: step.usage } : {}),
        ...(step.error ? { error: step.error } : {}),
        toolNames,
        ...(step.route?.debug?.hashes?.prompt ? { promptHash: step.route.debug.hashes.prompt } : {}),
        ...(step.route?.debug?.hashes?.tools ? { toolsHash: step.route.debug.hashes.tools } : {}),
        inputHash: hash({ nodes: inputNodes, transient: step.input.transient, fullInput: step.input.fullInput }),
        outputHash: hash(outputNodes),
      };
      const list = groups.get(key) || [];
      list.push(comparable);
      groups.set(key, list);
    }
    return groups;
  }

  private diffSteps(left?: TrajectoryComparableStep, right?: TrajectoryComparableStep): TrajectoryCompareDifference[] {
    if (!left || !right) return [];
    const fields: Array<keyof TrajectoryComparableStep> = [
      'model', 'provider', 'status', 'finishReason', 'durationMs', 'usage', 'error',
      'toolNames', 'promptHash', 'toolsHash', 'inputHash', 'outputHash',
    ];
    const differences: TrajectoryCompareDifference[] = [];
    for (const field of fields) {
      if (JSON.stringify(left[field]) !== JSON.stringify(right[field])) {
        differences.push({ field, left: left[field], right: right[field] });
      }
    }
    return differences;
  }
}
