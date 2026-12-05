<template>
  <div v-if="summary || current" class="model-route-status" :class="{ 'model-route-status--active': active }">
    <div class="model-route-status__header">
      <span class="model-route-status__title">{{ t('chat.modelRoute.title') }}</span>
      <span v-if="summary" class="model-route-status__state">
        {{ summary.done ? t('chat.modelRoute.done') : t('chat.modelRoute.running') }}
      </span>
    </div>

    <div class="model-route-stages" aria-label="Cloud planner → Local executor → Cloud verifier">
      <div v-for="stage in stages" :key="stage.value" class="model-route-stage"
        :class="{ 'model-route-stage--current': currentStage === stage.value, 'model-route-stage--muted': !active }">
        <span class="model-route-stage__dot"></span>
        <span>{{ t(stage.label) }}</span>
      </div>
    </div>

    <div v-if="metaItems.length" class="model-route-status__meta">
      <span v-for="item in metaItems" :key="item.label">{{ item.label }}: {{ item.value }}</span>
    </div>

    <details v-if="stepRecords.length" class="model-route-details model-route-details--steps">
      <summary>{{ t('chat.modelRoute.steps') }}</summary>
      <ol class="model-route-step-list">
        <li v-for="record in stepRecords" :key="`${record.cycle}-${record.step}-${record.stage}`"
          class="model-route-step" :class="{ 'model-route-step--current': isCurrentRecord(record) }">
          <span class="model-route-step__stage">{{ stageLabel(record.stage) }}</span>
          <span class="model-route-step__model">
            {{ scopeLabel(record.scope) }} · {{ record.modelName || t('chat.modelRoute.unknownModel') }}
          </span>
          <span v-if="record.step > 0" class="model-route-step__no">
            {{ t('chat.modelRoute.stepNo', { step: record.step }) }}
          </span>
        </li>
      </ol>
    </details>

    <p v-if="fallbackReason" class="model-route-status__notice">{{ fallbackReason }}</p>
    <p v-if="stopReason" class="model-route-status__notice">{{ stopReason }}</p>

    <details v-if="summary?.plan" class="model-route-details">
      <summary>{{ t('chat.modelRoute.plan') }}</summary>
      <div class="model-route-details__body">
        <strong>{{ summary.plan.goal }}</strong>
        <ol>
          <li v-for="(step, index) in summary.plan.steps" :key="index">{{ step }}</li>
        </ol>
        <div class="model-route-chip-row">
          <span v-for="tool in summary.plan.allowedTools" :key="tool" class="model-route-chip">{{ tool }}</span>
        </div>
      </div>
    </details>

    <details v-if="summary?.result" class="model-route-details">
      <summary>{{ t('chat.modelRoute.result') }} · {{ resultLabel }}</summary>
      <div class="model-route-details__body">
        <p>{{ summary.result.summary }}</p>
        <div v-if="summary.result.unfinished.length">
          <strong>{{ t('chat.modelRoute.unfinished') }}</strong>
          <ul><li v-for="item in summary.result.unfinished" :key="item">{{ item }}</li></ul>
        </div>
        <div v-if="summary.result.evidence.length">
          <strong>{{ t('chat.modelRoute.evidence') }}</strong>
          <ul><li v-for="item in summary.result.evidence" :key="item">{{ item }}</li></ul>
        </div>
      </div>
    </details>
  </div>
</template>

<script setup lang="ts">
import { computed } from 'vue'
import { useI18n } from 'vue-i18n'
import type {
  ModelRouteCycleStage,
  ModelRouteStepRecord,
  ModelRouteSummary,
} from '@/types/model-route'

export interface ModelRouteLiveState {
  active: boolean
  stage: ModelRouteCycleStage
  cycle: number
  step: number
  modelName?: string
  provider?: string
  intent?: string
  durationMs?: number
  reason?: string
  fallbackReason?: string
}

const props = defineProps<{
  summary?: ModelRouteSummary | null
  current?: ModelRouteLiveState | null
  steps?: ModelRouteStepRecord[] | null
}>()
const { t } = useI18n()

const stages = computed((): Array<{ value: ModelRouteCycleStage; label: string }> => {
  const list: Array<{ value: ModelRouteCycleStage; label: string }> = [
    { value: 'planner', label: 'chat.modelRoute.planner' },
    { value: 'executor', label: 'chat.modelRoute.executor' },
    { value: 'verifier', label: 'chat.modelRoute.verifier' },
  ]
  if (props.summary?.dataPrep || props.current?.stage === 'data-prep') {
    list.unshift({ value: 'data-prep', label: 'chat.modelRoute.dataPrep' })
  }
  return list
})
const active = computed(() => props.current?.active ?? props.summary?.active ?? false)
const currentStage = computed(() => props.current?.stage ?? props.summary?.stage ?? 'single')
const fallbackReason = computed(() => props.current?.fallbackReason ?? props.summary?.fallbackReason)
const stopReason = computed(() => props.current?.reason ?? props.summary?.stopReason)
const resultLabel = computed(() => {
  const status = props.summary?.result?.status
  return status ? t(`chat.modelRoute.resultStatus.${status}`) : ''
})
const stepRecords = computed(() => {
  if (Array.isArray(props.steps) && props.steps.length) return props.steps
  if (Array.isArray(props.summary?.steps) && props.summary!.steps!.length) {
    return props.summary!.steps!
  }
  return []
})
const stageLabel = (stage: ModelRouteCycleStage): string => {
  if (stage === 'single') return t('chat.modelRoute.single')
  if (stage === 'data-prep') return t('chat.modelRoute.dataPrep')
  return t(`chat.modelRoute.${stage}`)
}
const scopeLabel = (scope?: 'local' | 'cloud'): string => {
  if (scope === 'local') return t('chat.modelRoute.scopeLocal')
  if (scope === 'cloud') return t('chat.modelRoute.scopeCloud')
  return ''
}
const isCurrentRecord = (record: ModelRouteStepRecord): boolean =>
  props.current?.stage === record.stage &&
  props.current?.cycle === record.cycle &&
  (props.current?.step === record.step || record.step === 0)
const metaItems = computed(() => {
  const items: Array<{ label: string; value: string | number }> = []
  const summary = props.summary
  const current = props.current
  if (summary?.cycle || current?.cycle) items.push({ label: t('chat.modelRoute.cycle'), value: current?.cycle ?? summary!.cycle })
  if (current?.step) items.push({ label: t('chat.modelRoute.step'), value: current.step })
  if (summary?.executorSteps) items.push({ label: t('chat.modelRoute.executorSteps'), value: summary.executorSteps })
  const model = current?.modelName ?? summary?.finalModelName
  if (model) items.push({ label: t('chat.modelRoute.model'), value: model })
  const duration = current?.durationMs ?? summary?.durationMs
  if (duration != null) items.push({ label: t('chat.modelRoute.duration'), value: `${Math.round(duration / 100) / 10}s` })
  return items
})
</script>

<style scoped>
.model-route-status {
  margin: 0 0 12px;
  padding: 10px 12px;
  border: 1px solid var(--gd-color-surface-border);
  border-radius: 10px;
  background: var(--gd-color-sidebar-bg-hover);
  color: var(--gd-color-text);
}
.model-route-status--active { border-color: color-mix(in srgb, var(--gd-color-primary) 45%, transparent); }
.model-route-status__header { display: flex; align-items: center; justify-content: space-between; gap: 8px; font-size: 12px; }
.model-route-status__title { font-weight: 600; }
.model-route-status__state { color: var(--gd-color-text-gray); }
.model-route-stages { display: flex; align-items: center; gap: 6px; margin-top: 8px; font-size: 11px; color: var(--gd-color-text-gray); }
.model-route-stage { display: inline-flex; align-items: center; gap: 4px; }
.model-route-stage:not(:last-child)::after { content: '→'; margin-left: 2px; color: var(--gd-color-text-disabled); }
.model-route-stage__dot { width: 6px; height: 6px; border-radius: 999px; background: var(--gd-color-text-disabled); }
.model-route-stage--current { color: var(--gd-color-primary); font-weight: 600; }
.model-route-stage--current .model-route-stage__dot { background: var(--gd-color-primary); }
.model-route-stage--muted { opacity: .65; }
.model-route-status__meta { display: flex; flex-wrap: wrap; gap: 4px 12px; margin-top: 7px; font-size: 11px; color: var(--gd-color-text-gray); }
.model-route-step-list { margin: 5px 0 0; padding-left: 18px; }
.model-route-step { display: flex; flex-wrap: wrap; gap: 4px 8px; padding: 2px 0; color: var(--gd-color-text-gray); }
.model-route-step--current { color: var(--gd-color-primary); font-weight: 600; }
.model-route-step__stage { min-width: 68px; }
.model-route-step__model { font-family: monospace; }
.model-route-step__no { opacity: .75; }
.model-route-status__notice { margin: 7px 0 0; font-size: 11px; line-height: 1.5; color: #f59e0b; }
.model-route-details { margin-top: 7px; font-size: 11px; }
.model-route-details summary { cursor: pointer; color: var(--gd-color-text-gray); }
.model-route-details__body { margin-top: 5px; line-height: 1.55; }
.model-route-details__body ol, .model-route-details__body ul { margin: 4px 0; padding-left: 18px; }
.model-route-details__body p { margin: 3px 0; white-space: pre-wrap; }
.model-route-chip-row { display: flex; flex-wrap: wrap; gap: 4px; margin-top: 5px; }
.model-route-chip { padding: 1px 5px; border-radius: 5px; background: var(--gd-color-surface); font-family: monospace; }
</style>
