<template>
  <GdPopover :show="visible" @update:show="onMainShowChange" :width="300" :max-height="440" :anchor-el="anchorEl"
    popper-class="model-popover compact-popover">
    <div class="model-panel">
      <!-- 已选择模型（hover 弹出全部模型） -->
      <div class="current-model-section">
        <div ref="currentModelRef" class="current-model-card" @mouseenter="openCascade('browse', currentModelRef)"
          @mouseleave="scheduleCloseCascade">
          <template v-if="currentModel">
            <div class="w-8 h-8 shrink-0">
              <Avatar :src="getModelAvatarPath(currentModel.modelName, currentModelProviderName) || undefined"
                :name="getModelDisplayName(currentModel.modelName)" type="assistant" :round="false"
                class="w-full h-full" />
            </div>
            <div class="flex-1 min-w-0">
              <div class="font-medium text-sm text-gray-800 dark:text-gray-200 truncate">
                {{ getModelDisplayName(currentModel.modelName) }}
              </div>
              <div class="text-xs text-gray-500 dark:text-gray-400 flex items-center gap-1">
                <span class="truncate">{{ currentModelProviderName }}</span>
                
                  <WrenchScrewdriver24Regular class="w-3 h-3" v-if="currentModel?.config?.features?.includes('tools')"  />
                
                <!-- 思考能力判据是档位菜单（空 = 不能思考），不再是 features 标记 -->
                <span class="size-4" v-if="(currentModel?.thinkingEfforts?.length ?? 0) > 0">
                  <LightbulbFilament24Regular /></span>
              </div>
              <div v-if="sourceHint" class="text-[11px] text-gray-400 truncate">{{ sourceHint }}</div>
            </div>
          </template>
          <template v-else>
            <span class="text-sm flex-1 py-3 text-gray-400">{{ t('chat.input.selectModelHint') }}</span>
          </template>
          
            <ChevronRight24Regular class="text-gray-400 shrink-0 w-3.5 h-3.5"  />
          
        </div>
      </div>

      <!-- Bot 会话：清空显式选择，恢复运行时跟随 Bot/智能体默认 -->
      <template v-if="modelSource === 'session'">
        <div class="section-divider"></div>
        <div class="cascade-trigger" @click="handleFollowDefault">
          <ArrowReset20Regular class="w-4 h-4 text-gray-400" />
          <span class="text-sm flex-1">{{ t('chat.input.resetToDefault') }}</span>
        </div>
      </template>

      <!-- 推理强度 - 级联 -->
      <template v-if="thinkingEffortOptions.length > 0">
        <div ref="thinkingRef" class="cascade-trigger" @mouseenter="openCascade('thinking', thinkingRef)"
          @mouseleave="scheduleCloseCascade">

          <span class="text-sm flex-1">{{ t('chat.input.reasoningEffort') }}</span>
          <span class="text-xs text-gray-400">
            {{ thinkingEffortLabel }}</span>
          
            <ChevronRight24Regular class="text-gray-400 w-3.5 h-3.5"  />
          
        </div>
      </template>

      <!-- 双模型协作：云端规划 + 本地执行 + 云端验证 -->
      <template v-if="canConfigureRoute">
        <div class="section-divider"></div>
        <button type="button" class="cascade-trigger w-full text-left" @click="routeOpen = !routeOpen">
          <span class="text-sm flex-1">{{ t('chat.input.dualModel') }}</span>
          <span class="text-xs text-gray-400">{{ routeModeLabel }}</span>
          <ChevronRight24Regular class="w-3.5 h-3.5 text-gray-400 transition-transform"
            :class="{ 'rotate-90': routeOpen }" />
        </button>
        <div v-if="routeOpen" class="route-config">
          <div class="route-modes" role="group" :aria-label="t('chat.input.dualModel')">
            <button v-for="mode in routeModes" :key="mode.value" type="button"
              class="route-mode-btn" :class="{ 'route-mode-btn--active': routeDraft.mode === mode.value }"
              @click="setRouteMode(mode.value)">
              {{ t(mode.label) }}
            </button>
          </div>

          <label class="route-field">
            <span>{{ t('chat.input.plannerModel') }}</span>
            <select v-model="routeDraft.plannerModelId" @change="emitRouteChange">
              <option value="">{{ t('chat.input.routeModelAuto') }}</option>
              <option v-for="model in plannerModels" :key="model.id" :value="model.id">
                {{ getModelDisplayName(model.modelName) }} · {{ getModelProviderName(model) }}
              </option>
            </select>
            <small v-if="!plannerModels.length">{{ t('chat.input.noCloudModel') }}</small>
          </label>

          <label class="route-field">
            <span>{{ t('chat.input.executorModel') }}</span>
            <select :value="routeDraft.executorModelId || ''" @change="handleExecutorChange">
              <option value="">{{ t('chat.input.routeModelAuto') }}</option>
              <option v-for="option in localModelOptions" :key="option.id" :value="option.id">
                {{ option.label }}
              </option>
            </select>
            <small v-if="localModelsHint">{{ localModelsHint }}</small>
            <small v-else-if="!localModelOptions.length">{{ t('chat.input.noLocalModel') }}</small>
            <button type="button" class="route-refresh" :disabled="localModelsLoading"
              @click="refreshLocalModels">
              {{ localModelsLoading ? t('chat.input.localModelRefreshing') : t('chat.input.localModelDiscover') }}
            </button>
          </label>

          <label class="route-field route-field--inline">
            <span>{{ t('chat.input.maxExecutorSteps') }}</span>
            <input v-model.number="routeDraft.maxExecutorSteps" type="number" min="1" max="8" step="1"
              @change="normalizeExecutorSteps" />
          </label>

          <p v-if="routePreview" class="route-preview" :class="{ 'route-preview--enabled': routePreview.enabled }">
            {{ routePreview.reason }}
          </p>
          <button v-if="routePreview?.plannerModelId && routePreview?.executorModelId" type="button"
            class="route-apply" @click="applyRecommendation">
            {{ t('chat.input.applyRouteRecommendation') }}
          </button>
        </div>
      </template>

      <!-- 收藏模型 -->
      <template v-if="favoriteModels.length > 0">
        <div class="section-divider"></div>
        <div class="section-label">{{ t('chat.input.favoriteModels') }}</div>
        <div class="favorite-models-list space-y-0.5" style="max-height: 220px; overflow-y: auto;">
          <div v-for="model in favoriteModels" :key="model.id"
            class="model-item-compact px-1.5 py-1 rounded-(--gd-size-dialog-rounded-radius) cursor-pointer transition-all flex items-center space-x-1.5"
            :class="{
              'model-item-active': currentModelId === model.id
            }" @click="handleSelect(model.id)">
            <div class="w-8 h-8 shrink-0">
              <Avatar :src="getModelAvatarPath(model.modelName, getModelProviderName(model)) || undefined"
                :name="getModelDisplayName(model.modelName)" type="assistant" :round="false" class="w-full h-full" />
            </div>
            <div class="flex-1 min-w-0">
              <div class="font-medium text-sm text-(--gd-color-text) truncate">
                {{ getModelDisplayName(model.modelName) }}
              </div>
              <div class="flex items-center gap-1 text-xs text-(--gd-color-text-gray)">
                <span class="truncate">{{ getModelProviderName(model) }}</span>
                
                  <WrenchScrewdriver24Regular class="w-3 h-3" v-if="model.config?.features?.includes('tools')"  />
                
                <span class="size-4" v-if="(model.thinkingEfforts?.length ?? 0) > 0">
                  <LightbulbFilament24Regular /></span>
              </div>
            </div>
          </div>
        </div>
      </template>

      <!-- 模型管理快速入口：跳设置页「模型供应商」分区（不加前置图标，与其它行风格一致） -->
      <div class="section-divider"></div>
      <div class="cascade-trigger" @click="goProviderSettings">
        <span class="text-sm flex-1">{{ t('chat.input.manageModels') }}</span>
        
          <ChevronRight24Regular class="text-gray-400 w-3.5 h-3.5"  />
        
      </div>
    </div>
  </GdPopover>

  <!-- 级联：全部模型列表 -->
  <GdPopover :show="cascadeMenu.visible && cascadeMenu.type === 'browse'" @update:show="onCascadeShowChange"
    :width="300" :max-height="400" :position="cascadePosition" align-item-selector=".model-item-compact"
    @mouseenter="cancelCloseCascade" @mouseleave="scheduleCloseCascade">
    <template v-for="provider in filteredProviders" :key="provider.id">
      <div class="provider-group">
        <div class="provider-name text-xs font-medium text-gray-500 dark:text-gray-400 mb-1 px-1">
          {{ provider.name }}
        </div>
        <div class="provider-models space-y-1">
          <div v-for="model in getProviderModels(provider.id)" :key="provider.id + '-' + model.id"
            class="model-item-compact p-1.5 rounded-(--gd-size-dialog-rounded-radius) cursor-pointer transition-all flex items-center space-x-1.5"
            :class="{
              'model-item-active': currentModelId === model.id
            }" @click.stop="handleSelect(model.id)">
            <div class="w-8 h-8 shrink-0">
              <Avatar :src="getModelAvatarPath(model.modelName, provider.name) || undefined"
                :name="getModelDisplayName(model.modelName)" type="assistant" :round="false" class="w-full h-full" />
            </div>
            <div class="flex-1 min-w-0">
              <div class="font-medium text-sm text-(--gd-color-text) truncate">
                {{ getModelDisplayName(model.modelName) }}
              </div>
              <div class="flex items-center gap-1 text-xs text-(--gd-color-text-gray)">
                <!-- <span class="truncate">{{ provider.name }}</span> -->
                
                  <WrenchScrewdriver24Regular class="w-3 h-3" v-if="model.config?.features?.includes('tools')"  />
                
                <span class="size-4" v-if="(model.thinkingEfforts?.length ?? 0) > 0">
                  <LightbulbFilament24Regular /></span>
              </div>
            </div>
            <span class="favorite-icon cursor-pointer transition-all shrink-0 w-4 h-4" @click.stop="handleToggleFavorite(model.id)"><Star24Filled v-if="favoriteIds.has(model.id)" class="text-yellow-500" />
              <Star24Regular v-else class="text-gray-400 hover:text-yellow-500" /></span>
          </div>
        </div>
      </div>
    </template>
  </GdPopover>

  <!-- 级联：推理强度列表 -->
  <GdPopover :show="cascadeMenu.visible && cascadeMenu.type === 'thinking'" @update:show="onCascadeShowChange"
    :width="180" :max-height="300" :position="cascadePosition" align-item-selector=".te-item"
    @mouseenter="cancelCloseCascade" @mouseleave="scheduleCloseCascade">
    <div v-for="effort in thinkingEffortOptions" :key="effort"
      class="te-item flex items-center justify-between px-2 py-1 mb-0.5 last:mb-0 rounded-xl cursor-pointer transition-all text-sm"
      :class="{
        'te-item-active': thinkingEffortValue === effort
      }" @click.stop="$emit('select-thinking-effort', effort)">
      <span>{{ getThinkingEffortLabel(effort) }}</span>
      <span class="text-xs text-(--gd-color-text-disabled)">{{ effort }}</span>
    </div>
  </GdPopover>
</template>

<script setup lang="ts">
import { computed, ref, watch, reactive } from 'vue'
import { useI18n } from 'vue-i18n'
import { useRouter } from 'vue-router'

import { WrenchScrewdriver24Regular, LightbulbFilament24Regular, ChevronRight24Regular, Star24Regular, Star24Filled, ArrowReset20Regular } from '@vicons/fluent'
import GdPopover from '../../ui/GdPopover.vue'
import Avatar from '../../ui/Avatar.vue'
import { getModelDisplayName, getModelAvatarPath, getThinkingEffortLabel } from '@/utils/modelUtils'
import { apiService } from '@/services/ApiService'
import { useModelCatalog } from '@/composables/useModelCatalog'
import type { ModelRouteMode, ModelRoutePreview, ModelRoutingSettings } from '@/types/model-route'

interface Model {
  id: string
  modelName: string
  providerId: string
  modelType?: string
  description?: string
  config?: {
    inputCapabilities?: string[]
    outputCapabilities?: string[]
    features?: string[]
  }
  isFavorite?: boolean
  thinkingEfforts?: string[]
}

interface Provider {
  id: string
  name: string
  provider?: string
  apiUrl?: string
  models?: Model[]
}

const props = defineProps<{
  visible: boolean
  anchorEl: HTMLElement | null
  models: Model[]
  providers: Provider[]
  currentModelId: string | null
  /** Bot 会话：当前模型来源（session=显式选择，bot/agent=跟随默认） */
  modelSource?: 'session' | 'bot' | 'agent' | null
  /** Bot 会话：当前模型跟随 Bot/智能体默认时的提示文案 */
  sourceHint?: string
  thinkingEffortOptions: string[]
  thinkingEffortValue: string
  /** Bot/只读会话锁定模型与路由配置 */
  configLocked?: boolean
  /** 双模型协作配置；缺省为单模型 */
  modelRouting?: ModelRoutingSettings
  /** 输入预览文本，用于调用现有 /chat/model-route/preview */
  previewContent?: string
}>()

const emit = defineEmits<{
  'update:visible': [value: boolean]
  'select': [modelId: string]
  /** 清空会话模型绑定，恢复跟随 Bot/智能体默认 */
  'select-default': []
  'favorite-changed': [modelId: string, isFavorite: boolean]
  'select-thinking-effort': [effort: string]
  'model-routing-change': [settings: ModelRoutingSettings]
}>()

const { t } = useI18n()
const router = useRouter()
const { ensureLoaded: ensureModelsLoaded } = useModelCatalog()

const favoriteIds = ref<Set<string>>(new Set())
const currentModelRef = ref<HTMLElement | null>(null)
const thinkingRef = ref<HTMLElement | null>(null)

const cascadeMenu = reactive({
  visible: false,
  type: '' as 'browse' | 'thinking' | '',
})
const cascadePosition = ref<{ left: number; top: number } | null>(null)
let closeTimer: ReturnType<typeof setTimeout> | null = null

const currentModel = computed(() => {
  if (!props.currentModelId) return null
  return props.models.find(m => m.id === props.currentModelId) || null
})

const currentModelProviderName = computed(() => {
  if (!currentModel.value) return ''
  return getModelProviderName(currentModel.value)
})

const favoriteModels = computed(() => {
  return props.models.filter(m => m.isFavorite)
})

const thinkingEffortLabel = computed(() => {
  return getThinkingEffortLabel(props.thinkingEffortValue)
})

const filteredProviders = computed(() => {
  if (!props.models.length || !props.providers.length) return []
  return props.providers.map(provider => ({
    ...provider,
    models: props.models.filter((model: Model) => model.providerId === provider.id),
  })).filter((provider) => provider.models.length > 0)
})

function getProviderModels(providerId: string): Model[] {
  const provider = filteredProviders.value.find(p => p.id === providerId)
  return provider ? provider.models : []
}

function getModelProviderName(model: Model): string {
  if (!model || !model.providerId) return ''
  const provider = props.providers.find(p => p.id === model.providerId)
  return provider ? provider.name : ''
}

const canConfigureRoute = computed(() =>
  !props.configLocked && props.modelSource !== 'bot' && props.modelSource !== 'agent',
)
const routeOpen = ref(false)
const routePreview = ref<ModelRoutePreview | null>(null)
const routeDraft = reactive<ModelRoutingSettings>({
  mode: 'auto',
  maxExecutorSteps: 4,
})
const routeModes: Array<{ value: ModelRouteMode; label: string }> = [
  { value: 'auto', label: 'chat.input.routeModeAuto' },
  { value: 'on', label: 'chat.input.routeModeOn' },
  { value: 'off', label: 'chat.input.routeModeOff' },
]
const routeModeLabel = computed(() => {
  const mode = routeDraft.mode ?? 'auto'
  return t(`chat.input.routeMode${mode[0].toUpperCase()}${mode.slice(1)}`)
})
const toolModels = computed(() =>
  props.models.filter((model) => model.modelType === 'text' && model.config?.features?.includes('tools')),
)
const plannerModels = computed(() => toolModels.value.filter((model) => !isLocalProvider(model.providerId)))
const executorModels = computed(() => toolModels.value.filter((model) => isLocalProvider(model.providerId)))

function isLocalProvider(providerId: string): boolean {
  const provider = props.providers.find((item) => item.id === providerId)
  const type = String(provider?.provider ?? provider?.id ?? '').toLowerCase()
  if (type.includes('ollama')) return true
  const url = String(provider?.apiUrl ?? '').toLowerCase()
  return /(^|\/\/)(127\.0\.0\.1|localhost|0\.0\.0\.0)(:|\/|$)/.test(url)
}

interface LocalModelOption {
  id: string
  label: string
  providerId: string
  modelName: string
  registered: boolean
}
const localModelOptions = ref<LocalModelOption[]>([])
const localModelsLoading = ref(false)
const localModelsHint = ref('')

/** 从本地 Provider（Ollama 等）实时拉取已部署模型，合并进本地执行模型下拉框。 */
async function refreshLocalModels(): Promise<void> {
  const localProviders = props.providers.filter((provider) => isLocalProvider(provider.id))
  if (!localProviders.length) {
    localModelOptions.value = executorModels.value.map((model) => ({
      id: model.id,
      label: `${getModelDisplayName(model.modelName)} · ${getModelProviderName(model)}`,
      providerId: model.providerId,
      modelName: model.modelName,
      registered: true,
    }))
    return
  }
  localModelsLoading.value = true
  localModelsHint.value = ''
  try {
    const discovered: LocalModelOption[] = []
    for (const provider of localProviders) {
      try {
        const remote = await apiService.fetchRemoteModels(provider.id)
        for (const item of remote.items || []) {
          const name = String((item as any).id || (item as any).modelName || '').trim()
          if (!name || /embed/i.test(name)) continue
          discovered.push({
            id: `${provider.id}:${name}`,
            label: `${name} · ${provider.name}`,
            providerId: provider.id,
            modelName: name,
            registered: props.models.some((model) => model.id === `${provider.id}:${name}`),
          })
        }
      } catch (error) {
        console.warn('读取本地已部署模型失败:', provider.id, error)
      }
    }
    const catalogOptions: LocalModelOption[] = executorModels.value.map((model) => ({
      id: model.id,
      label: `${getModelDisplayName(model.modelName)} · ${getModelProviderName(model)}`,
      providerId: model.providerId,
      modelName: model.modelName,
      registered: true,
    }))
    const seen = new Set(catalogOptions.map((option) => option.id))
    localModelOptions.value = [...catalogOptions, ...discovered.filter((option) => !seen.has(option.id))]
    localModelsHint.value = localModelOptions.value.length ? t('chat.input.localModelDiscovered') : ''
  } finally {
    localModelsLoading.value = false
  }
}

/** 选中未登记的本地模型时先注册到模型目录（带工具能力），再写入路由配置。 */
async function handleExecutorChange(event: Event): Promise<void> {
  const id = (event.target as HTMLSelectElement).value
  if (!id) {
    routeDraft.executorModelId = undefined
    emitRouteChange()
    return
  }
  const option = localModelOptions.value.find((item) => item.id === id)
  if (option && !option.registered && !props.models.some((model) => model.id === id)) {
    try {
      await apiService.createModel({
        providerId: option.providerId,
        modelName: option.modelName,
        modelType: 'text',
        name: option.modelName,
        isActive: true,
        config: {
          features: ['tools'],
          inputCapabilities: ['text'],
          outputCapabilities: ['text'],
        },
      })
      await ensureModelsLoaded(true)
      option.registered = true
    } catch (error) {
      console.error('注册本地模型失败:', error)
      localModelsHint.value = t('chat.input.localModelRegisterFailed')
      return
    }
  }
  routeDraft.executorModelId = id
  emitRouteChange()
}

watch(() => props.modelRouting, (value) => {
  routeDraft.mode = value?.mode ?? 'auto'
  routeDraft.plannerModelId = value?.plannerModelId
  routeDraft.executorModelId = value?.executorModelId
  routeDraft.maxExecutorSteps = value?.maxExecutorSteps ?? 4
}, { immediate: true, deep: true })

watch(routeOpen, async (open) => {
  if (!open) return
  void refreshLocalModels()
  try {
    routePreview.value = await apiService.previewModelRoute(props.previewContent ?? '', props.currentModelId)
  } catch (error) {
    console.error('预览双模型路由失败:', error)
    routePreview.value = null
  }
})

function setRouteMode(mode: ModelRouteMode): void {
  routeDraft.mode = mode
  emitRouteChange()
}

function normalizeExecutorSteps(): void {
  const value = Number(routeDraft.maxExecutorSteps ?? 4)
  routeDraft.maxExecutorSteps = Number.isInteger(value) ? Math.min(8, Math.max(1, value)) : 4
  emitRouteChange()
}

function emitRouteChange(): void {
  emit('model-routing-change', {
    mode: routeDraft.mode ?? 'auto',
    ...(routeDraft.plannerModelId ? { plannerModelId: routeDraft.plannerModelId } : {}),
    ...(routeDraft.executorModelId ? { executorModelId: routeDraft.executorModelId } : {}),
    maxExecutorSteps: routeDraft.maxExecutorSteps ?? 4,
  })
}

function applyRecommendation(): void {
  if (!routePreview.value) return
  routeDraft.plannerModelId = routePreview.value.plannerModelId
  routeDraft.executorModelId = routePreview.value.executorModelId
  routeDraft.maxExecutorSteps = routePreview.value.maxExecutorSteps
  emitRouteChange()
}

function handleSelect(modelId: string) {
  emit('select', modelId)
}

/** 清空会话自选模型，恢复跟随 Bot/智能体默认 */
function handleFollowDefault() {
  emit('select-default')
  emit('update:visible', false)
}

// 模型管理快速入口：关闭面板并跳设置页「模型供应商」分区
function goProviderSettings() {
  emit('update:visible', false)
  router.replace('/setting/providers')
}

async function handleToggleFavorite(modelId: string) {
  try {
    await apiService.toggleModelFavorite(modelId)
    const newIsFavorite = !favoriteIds.value.has(modelId)
    if (newIsFavorite) {
      favoriteIds.value.add(modelId)
    } else {
      favoriteIds.value.delete(modelId)
    }
    emit('favorite-changed', modelId, newIsFavorite)
  } catch (error) {
    console.error('切换收藏状态失败:', error)
  }
}

async function openCascade(type: 'browse' | 'thinking', triggerEl: HTMLElement | null) {
  if (closeTimer) {
    clearTimeout(closeTimer)
    closeTimer = null
  }
  if (cascadeMenu.visible && cascadeMenu.type === type) return

  // 先算首选坐标再显示，避免先出现在默认位置再跳变。
  // 这里只决定"贴在触发项哪一侧 + 与触发项顶边对齐"，视口边界收缩由 GdPopover
  // 按实测尺寸处理：用假定高度收缩会把矮菜单顶到离触发项很远的视口边缘
  if (triggerEl) {
    const rect = triggerEl.getBoundingClientRect()
    const menuWidth = type === 'browse' ? 300 : 180
    const gap = 5

    const spaceRight = window.innerWidth - rect.right
    const spaceLeft = rect.left
    const showOnRight = spaceRight >= menuWidth + gap || spaceRight >= spaceLeft

    cascadePosition.value = {
      left: showOnRight ? rect.right + gap : rect.left - menuWidth - gap,
      top: rect.top,
    }
  }

  cascadeMenu.type = type
  cascadeMenu.visible = true
}

function onMainShowChange(val: boolean) {
  // 级联菜单可见时，阻止主弹窗因外部点击关闭
  if (!val && cascadeMenu.visible) return
  emit('update:visible', val)
}

function onCascadeShowChange(val: boolean) {
  if (!val) {
    cascadeMenu.visible = false
    cascadeMenu.type = ''
  }
}

function scheduleCloseCascade() {
  if (closeTimer) clearTimeout(closeTimer)
  closeTimer = setTimeout(() => {
    cascadeMenu.visible = false
    cascadeMenu.type = ''
  }, 200)
}

function cancelCloseCascade() {
  if (closeTimer) {
    clearTimeout(closeTimer)
    closeTimer = null
  }
}

watch(() => props.visible, (newVal) => {
  if (newVal) {
    favoriteIds.value = new Set(
      props.models.filter(m => m.isFavorite).map(m => m.id)
    )
  } else {
    cascadeMenu.visible = false
    cascadeMenu.type = ''
  }
})
</script>

<style scoped>
.model-panel {
  display: flex;
  flex-direction: column;
}

.section-label {
  font-size: 11px;
  font-weight: 500;
  color: var(--gd-color-text-gray);
  padding: 4px 8px;
}

.section-divider {
  height: 1px;
  background: var(--gd-color-surface-border);
  margin: 3px 4px;
}

.current-model-card {
  display: flex;
  align-items: center;
  gap: 8px;
  padding: 6px 8px;
  border-radius: 8px;
  cursor: pointer;
  transition: background 0.15s;
}

.current-model-card:hover {
  background: var(--gd-color-sidebar-bg-hover);
}

.model-item-compact:hover {
  background: var(--gd-color-sidebar-bg-hover);
}

/* active 底色在深色主题里会是实心色（如 XP 的 #316AC5），文字必须成对翻白，
   否则深灰字压深蓝底只有 2.4:1 对比；sidebar-text-active 在默认主题 = 正文色，视觉不变。
   行内元素各自写了颜色类，用后代选择器整行反色（特异性高于工具类）；
   已收藏的橙星是 !important 语义色，不参与反色。
   选择器要叠上基类：上面的 .model-item-compact:hover / .te-item:hover 同为 (0,2,0)，
   单写 .model-item-active 会被后面的 hover 抢走底色——hover 时「白底白字」就是这么来的
   （默认主题下 hover==active 同色所以看不出来）。 */
.model-item-compact.model-item-active,
.te-item.te-item-active,
.model-item-compact.model-item-active:hover,
.te-item.te-item-active:hover {
  background: var(--gd-color-sidebar-bg-active);
  color: var(--gd-color-sidebar-text-active);
}

.model-item-active :is(div, span, svg),
.te-item-active :is(div, span, svg) {
  color: inherit;
}

.te-item:hover {
  background: var(--gd-color-sidebar-bg-hover);
}

/* 收藏图标 */
.favorite-icon {
  transition: transform 0.2s ease;
}

.favorite-icon:hover {
  transform: scale(1.1);
}

.favorite-icon svg {
  fill: currentColor !important;
}

.favorite-icon .text-yellow-500 {
  color: #f59e0b !important;
}

.favorite-icon .text-gray-400 {
  color: var(--gd-color-text-gray) !important;
}

/* 未收藏的星在选中行里同样要跟底反色（上面那条带 !important，这里也得压住它） */
.model-item-active .favorite-icon .text-gray-400 {
  color: inherit !important;
}

.cascade-trigger {
  display: flex;
  align-items: center;
  gap: 8px;
  padding: 6px 8px;
  border-radius: 6px;
  cursor: pointer;
  transition: background 0.15s;
  color: var(--gd-color-text);
}

.cascade-trigger:hover {
  background: var(--gd-color-sidebar-bg-hover);
}

.route-config {
  display: flex;
  flex-direction: column;
  gap: 8px;
  padding: 8px;
  border-radius: 8px;
  background: var(--gd-color-sidebar-bg-hover);
}

.route-modes {
  display: grid;
  grid-template-columns: repeat(3, 1fr);
  gap: 4px;
}

.route-mode-btn,\ .route-apply {
  border: 1px solid var(--gd-color-surface-border);
  border-radius: 6px;
  padding: 4px 6px;
  font-size: 12px;
  color: var(--gd-color-text);
  background: var(--gd-color-surface);
  cursor: pointer;
}

.route-mode-btn--active {
  border-color: var(--gd-color-primary);
  color: var(--gd-color-primary);
}

.route-field {
  display: flex;
  flex-direction: column;
  gap: 3px;
  font-size: 12px;
  color: var(--gd-color-text-gray);
}

.route-field--inline {
  flex-direction: row;
  align-items: center;
  justify-content: space-between;
}

.route-field select, .route-field input {
  width: 100%;
  min-width: 0;
  border: 1px solid var(--gd-color-surface-border);
  border-radius: 6px;
  padding: 5px 6px;
  font-size: 12px;
  color: var(--gd-color-text);
  background: var(--gd-color-surface);
}

.route-field--inline input {
  width: 64px;
}

.route-field small {
  color: #f59e0b;
  font-size: 11px;
}

.route-refresh {
  align-self: flex-start;
  margin-top: 2px;
  padding: 2px 0;
  border: none;
  background: transparent;
  color: var(--gd-color-primary);
  font-size: 11px;
  cursor: pointer;
}

.route-refresh:disabled {
  opacity: 0.5;
  cursor: not-allowed;
}

.route-preview {
  margin: 0;
  font-size: 11px;
  line-height: 1.5;
  color: var(--gd-color-text-gray);
}

.route-preview--enabled {
  color: #10b981;
}

.route-apply {
  align-self: flex-start;
}

.thinking-active-icon {
  color: #10b981;
}

.provider-group {
  margin-bottom: 0.5rem;
}

.provider-name {
  font-size: 0.75rem;
  margin-bottom: 0.25rem;
}
</style>
