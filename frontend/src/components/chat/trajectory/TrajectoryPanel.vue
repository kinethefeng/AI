<template>
  <div class="h-full w-full flex flex-col overflow-hidden">
    <!-- 头部：汇总 + 搜索 + 操作 -->
    <div class="shrink-0 flex flex-col gap-1.5 px-2 pt-2 pb-1.5 border-b border-(--gd-color-border)">
      <div class="flex items-center gap-1.5 flex-wrap text-xs text-(--gd-color-text-gray)">
        <span class="font-medium text-(--gd-color-text)">{{ t('trajectory.title') }}</span>
        <span class="tabular-nums">{{ summary.shownCount }}/{{ summary.callCount }}</span>
        <span v-if="summary.errorCount > 0" class="text-(--gd-trajectory-error) tabular-nums">
          {{ summary.errorCount }} {{ t('trajectory.errors') }}
        </span>
        <span class="tabular-nums">{{ formatTokens(summary.totalTokens) }} tok</span>
        <span v-if="summary.models.length" class="truncate max-w-28">
          {{ summary.models.join(', ') }}
        </span>
        <div class="ml-auto flex items-center gap-0.5">
          <GdTooltip :content="t('trajectory.expandAll')" placement="bottom">
            <button type="button" class="btn-icon" @click="expandAll(true)">
              <ChevronDown16Regular class="w-3.5 h-3.5" />
            </button>
          </GdTooltip>
          <GdTooltip :content="t('trajectory.collapseAll')" placement="bottom">
            <button type="button" class="btn-icon" @click="expandAll(false)">
              <ChevronRight16Regular class="w-3.5 h-3.5" />
            </button>
          </GdTooltip>
          <GdTooltip :content="t('trajectory.refresh')" placement="bottom">
            <button type="button" class="btn-icon" :disabled="loading" @click="refresh()">
              <ArrowClockwise16Regular class="w-3.5 h-3.5" :class="{ 'animate-spin': loading }" />
            </button>
          </GdTooltip>
          <GdTooltip :content="t('trajectory.debug.export')" placement="bottom">
            <button type="button" class="btn-action" :disabled="!props.sessionId || debugExportLoading" @click="openExportDialog">
              {{ t('trajectory.debug.export') }}
            </button>
          </GdTooltip>
          <GdTooltip :content="t('trajectory.debug.compare')" placement="bottom">
            <button type="button" class="btn-action" :disabled="!props.sessionId" @click="openCompareDialog">
              {{ t('trajectory.debug.compare') }}
            </button>
          </GdTooltip>
        </div>
      </div>
      <input
        v-model="search"
        type="search"
        class="w-full h-7 px-2 rounded-md text-xs bg-(--gd-color-sidebar-bg-hover) outline-none border border-transparent focus:border-(--gd-color-border)"
        :placeholder="t('trajectory.searchPlaceholder')"
      />
    </div>

    <!-- 台账主体 -->
    <div class="flex-1 min-h-0 overflow-y-auto">
      <div v-if="error" class="p-3 text-xs text-(--gd-trajectory-error)">{{ error }}</div>
      <div v-else-if="loading && !view" class="p-3 text-xs text-(--gd-color-text-gray)">
        {{ t('common.loading') }}
      </div>
      <div v-else-if="!view?.available" class="p-3 text-xs text-(--gd-color-text-gray) leading-relaxed">
        {{ t('trajectory.unavailable') }}
      </div>
      <div v-else-if="rows.length === 0" class="p-3 text-xs text-(--gd-color-text-gray)">
        {{ search ? t('trajectory.noSearchHit') : t('trajectory.empty') }}
      </div>
      <TrajectoryLedger
        v-else
        :rows="rows"
        :expanded="expanded"
        @toggle="toggleExpand"
        @open-sub-trajectory="emit('open-sub-trajectory', $event)"
      />
    </div>

    <GdDialog v-model="exportOpen" :title="t('trajectory.debug.title')" size="sm">
      <div class="space-y-3 text-xs">
        <p class="leading-relaxed text-(--gd-color-text-gray)">{{ t('trajectory.debug.selectionHint') }}</p>
        <label class="debug-label">
          <span>{{ t('trajectory.debug.turnId') }}</span>
          <input v-model="exportTurnId" class="debug-input" />
        </label>
        <label class="debug-label">
          <span>{{ t('trajectory.debug.step') }}</span>
          <input v-model="exportStep" class="debug-input" inputmode="numeric" />
        </label>
        <label class="debug-label">
          <span>{{ t('trajectory.debug.requestId') }}</span>
          <input v-model="exportRequestId" class="debug-input" />
        </label>
        <label class="flex items-start gap-2 leading-relaxed">
          <input v-model="includeContent" type="checkbox" class="mt-0.5" />
          <span>{{ t('trajectory.debug.includeContent') }}</span>
        </label>
        <div v-if="debugError" class="rounded-md bg-(--gd-trajectory-error)/10 px-2 py-1.5 text-(--gd-trajectory-error)">
          {{ debugError }}
        </div>
      </div>
      <template #footer>
        <button type="button" class="debug-button" @click="exportOpen = false">{{ t('trajectory.debug.cancel') }}</button>
        <button type="button" class="debug-button debug-button-primary" :disabled="debugExportLoading" @click="handleExport">
          {{ debugExportLoading ? t('trajectory.debug.loading') : t('trajectory.debug.exportAction') }}
        </button>
      </template>
    </GdDialog>

    <GdDialog v-model="compareOpen" :title="t('trajectory.debug.compareTitle')" size="lg">
      <div class="space-y-3 text-xs">
        <p class="leading-relaxed text-(--gd-color-text-gray)">{{ t('trajectory.debug.compareHint') }}</p>
        <div class="grid gap-3 md:grid-cols-2">
          <div v-for="side in compareSides" :key="side" class="space-y-2 rounded-md bg-(--gd-color-sidebar-bg-hover) p-2">
            <div class="font-medium">{{ t(`trajectory.debug.${side}Run`) }}</div>
            <label class="debug-label">
              <span>{{ t('trajectory.debug.sessionId') }}</span>
              <input v-model="compareForms[side].sessionId" class="debug-input" />
            </label>
            <label class="debug-label">
              <span>{{ t('trajectory.debug.turnId') }}</span>
              <input v-model="compareForms[side].turnId" class="debug-input" />
            </label>
            <label class="debug-label">
              <span>{{ t('trajectory.debug.step') }}</span>
              <input v-model="compareForms[side].step" class="debug-input" inputmode="numeric" />
            </label>
            <label class="debug-label">
              <span>{{ t('trajectory.debug.requestId') }}</span>
              <input v-model="compareForms[side].requestId" class="debug-input" />
            </label>
          </div>
        </div>
        <div v-if="debugError" class="rounded-md bg-(--gd-trajectory-error)/10 px-2 py-1.5 text-(--gd-trajectory-error)">
          {{ debugError }}
        </div>
        <div v-if="comparison" class="space-y-2">
          <div class="font-medium">{{ t('trajectory.debug.summary', comparison.summary) }}</div>
          <div v-if="comparison.rows.length === 0" class="text-(--gd-color-text-gray)">{{ t('trajectory.debug.empty') }}</div>
          <div v-for="row in comparison.rows" :key="row.key" class="rounded-md border border-(--gd-color-border) p-2">
            <div class="mb-1 font-medium">{{ row.stage }} · cycle {{ row.cycle }} · step {{ row.step }}</div>
            <div v-if="row.differences.length === 0" class="text-(--gd-color-text-gray)">{{ t('trajectory.debug.noDifferences') }}</div>
            <table v-else class="w-full table-fixed border-collapse text-left">
              <thead class="text-(--gd-color-text-gray)">
                <tr>
                  <th class="w-24 border-b border-(--gd-color-border) pb-1 font-medium">{{ t('trajectory.debug.field') }}</th>
                  <th class="w-1/2 border-b border-(--gd-color-border) pb-1 font-medium">{{ t('trajectory.debug.left') }}</th>
                  <th class="w-1/2 border-b border-(--gd-color-border) pb-1 font-medium">{{ t('trajectory.debug.right') }}</th>
                </tr>
              </thead>
              <tbody>
                <tr v-for="(diff, index) in row.differences" :key="`${diff.field}-${index}`" class="align-top">
                  <td class="border-b border-(--gd-color-border) py-1 pr-2 font-mono">{{ diff.field }}</td>
                  <td class="border-b border-(--gd-color-border) py-1 pr-2"><pre class="whitespace-pre-wrap break-words">{{ formatDiff(diff.left) }}</pre></td>
                  <td class="border-b border-(--gd-color-border) py-1"><pre class="whitespace-pre-wrap break-words">{{ formatDiff(diff.right) }}</pre></td>
                </tr>
              </tbody>
            </table>
          </div>
        </div>
      </div>
      <template #footer>
        <button type="button" class="debug-button" @click="compareOpen = false">{{ t('trajectory.debug.close') }}</button>
        <button type="button" class="debug-button debug-button-primary" :disabled="compareLoading" @click="handleCompare">
          {{ compareLoading ? t('trajectory.debug.loading') : t('trajectory.debug.compareAction') }}
        </button>
      </template>
    </GdDialog>
  </div>
</template>

<script setup lang="ts">
/**
 * 调用轨迹面板（aside 页签）：头部汇总 + SYSTEM 快照区 + 台账。
 * 数据经 useTrajectory（REST 拉式投影）；展开状态存 Panel 层（跨卸载存活）。
 */
import { computed, reactive, ref, watch } from 'vue';
import { useI18n } from 'vue-i18n';
import {
  ArrowClockwise16Regular,
  ChevronDown16Regular,
  ChevronRight16Regular,
} from '@vicons/fluent';
import GdTooltip from '@/components/ui/GdTooltip.vue';
import GdDialog from '@/components/ui/GdDialog.vue';
import TrajectoryLedger from './TrajectoryLedger.vue';
import { useTrajectory } from '@/composables/useTrajectory';
import { formatTrajectoryTokens } from './format';
import type { TrajectoryRunRef } from '@/services/modules/trajectory.api';

const props = defineProps<{ sessionId: string | null }>();

const emit = defineEmits<{
  /** 子代理工具行请求打开子会话轨迹（ChatPage 切路由 + 开轨迹页签） */
  'open-sub-trajectory': [subSessionId: string];
}>();

const { t } = useI18n();
const {
  loading, error, view, search, expanded, rows, summary,
  debugExportLoading, compareLoading, debugError, comparison,
  refresh, exportDebugPackage, compareRuns, downloadDebugPackage, toggleExpand, expandAll,
} = useTrajectory(computed(() => props.sessionId));

const exportOpen = ref(false);
const compareOpen = ref(false);
const exportTurnId = ref('');
const exportStep = ref('');
const exportRequestId = ref('');
const includeContent = ref(false);
const compareSides = ['left', 'right'] as const;
const compareForms = reactive({
  left: { sessionId: '', turnId: '', step: '', requestId: '' },
  right: { sessionId: '', turnId: '', step: '', requestId: '' },
});

function formatTokens(n: number): string {
  return formatTrajectoryTokens(n);
}

function optionalText(value: string): string | undefined {
  const trimmed = value.trim();
  return trimmed || undefined;
}

function parseStep(value: string): number | null | undefined {
  const trimmed = value.trim();
  if (!trimmed) return undefined;
  const parsed = Number(trimmed);
  return Number.isInteger(parsed) && parsed > 0 ? parsed : null;
}

function formatDiff(value: unknown): string {
  if (value === undefined) return '—';
  return JSON.stringify(value, null, 2) ?? String(value);
}

function openExportDialog(): void {
  debugError.value = null;
  exportOpen.value = true;
}

function openCompareDialog(): void {
  debugError.value = null;
  comparison.value = null;
  compareForms.left.sessionId = props.sessionId ?? '';
  compareOpen.value = true;
}

function handleExport(): void {
  const step = parseStep(exportStep.value);
  if (step === null) {
    debugError.value = t('trajectory.debug.invalidStep');
    return;
  }
  void (async () => {
    const pkg = await exportDebugPackage({
      ...(optionalText(exportTurnId.value) ? { turnId: optionalText(exportTurnId.value) } : {}),
      ...(step !== undefined ? { step } : {}),
      ...(optionalText(exportRequestId.value) ? { requestId: optionalText(exportRequestId.value) } : {}),
      includeContent: includeContent.value,
    });
    if (pkg) {
      downloadDebugPackage(pkg);
      exportOpen.value = false;
    }
  })();
}

function buildRunRef(side: (typeof compareSides)[number]): TrajectoryRunRef | null {
  const form = compareForms[side];
  const sessionId = optionalText(form.sessionId);
  const step = parseStep(form.step);
  if (!sessionId || step === null) return null;
  return {
    sessionId,
    ...(optionalText(form.turnId) ? { turnId: optionalText(form.turnId) } : {}),
    ...(step !== undefined ? { step } : {}),
    ...(optionalText(form.requestId) ? { requestId: optionalText(form.requestId) } : {}),
  };
}

function handleCompare(): void {
  const left = buildRunRef('left');
  const right = buildRunRef('right');
  if (!left || !right) {
    const invalidStep = [compareForms.left.step, compareForms.right.step].some((value) => parseStep(value) === null);
    debugError.value = t(invalidStep ? 'trajectory.debug.invalidStep' : 'trajectory.debug.sessionRequired');
    return;
  }
  void compareRuns(left, right);
}

// 会话切换：重拉数据并清理跨会话调试状态（面板保持挂载，数据随 sessionId 走）
watch(
  () => props.sessionId,
  (sid) => {
    if (sid) {
      void refresh();
      compareForms.left.sessionId = sid;
    } else {
      view.value = null;
      compareForms.left.sessionId = '';
    }
    exportTurnId.value = '';
    exportStep.value = '';
    exportRequestId.value = '';
  },
  { immediate: true },
);
</script>

<style scoped>
@reference "tailwindcss";

.btn-icon {
  @apply w-6 h-6 inline-flex items-center justify-center rounded-md text-(--gd-color-text-gray) hover:bg-(--gd-color-sidebar-bg-hover) disabled:opacity-50;
}

.btn-action {
  @apply h-6 inline-flex items-center justify-center rounded-md px-1.5 text-[10px] text-(--gd-color-text-gray) hover:bg-(--gd-color-sidebar-bg-hover) disabled:opacity-50;
}

.debug-label {
  @apply block space-y-1 text-(--gd-color-text-gray);
}

.debug-input {
  @apply w-full h-7 rounded-md border border-(--gd-color-border) bg-(--gd-color-sidebar-bg) px-2 text-xs text-(--gd-color-text) outline-none focus:border-(--gd-color-primary);
}

.debug-button {
  @apply h-7 rounded-md border border-(--gd-color-border) px-2.5 text-xs text-(--gd-color-text) hover:bg-(--gd-color-sidebar-bg-hover) disabled:opacity-50;
}

.debug-button-primary {
  @apply border-transparent bg-(--gd-color-primary) text-white hover:opacity-90;
}
</style>
