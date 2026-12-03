<template>
  <div class="ldp">
    <!-- 右上角：轮次 + 清空 -->
    <div class="ldp-topbar">
      <span class="ldp-round">第 {{ roundSeq + 1 }} 轮</span>
      <button class="ldp-clear" type="button" @click="resetAll">清空</button>
    </div>

    <div class="ldp-body">
      <!-- 欢迎区：绝对居中浮在气泡区之上；有对话后上移淡出（纯装饰，无点击） -->
      <div class="ldp-welcome" :class="{ 'is-hidden': rounds.length > 0 }">
        <div class="ldp-welcome-inner">
          <img :src="bannerPath" alt="" class="ldp-banner" />
          <h1 class="ldp-greeting">{{ t('chat.welcome.greeting') }}</h1>
        </div>
      </div>

      <!-- 气泡区：直接渲染在输入框正上方，占满剩余空间 -->
      <div ref="streamRef" class="ldp-stream">
        <div v-for="round in rounds" :key="round.key" class="ldp-round-wrap"
          :class="{ 'is-leaving': round.phase === 'leaving' }">
          <div class="ldp-round-lift">
            <div class="ldp-round-body">
              <!-- 用户气泡 -->
              <div class="ldp-row is-user">
                <div class="ldp-bubble is-user">{{ round.userText }}</div>
              </div>

              <!-- 助手气泡 -->
              <div class="ldp-row is-assistant">
                <div class="ldp-bubble is-assistant">
                  <!-- 工具调用标签：名称 + 执行状态 -->
                  <div v-if="viewOf(round).tools.length" class="ldp-tools">
                    <span v-for="tool in viewOf(round).tools" :key="tool.id" class="ldp-tool"
                      :class="`is-${tool.outcome}`">
                      <span class="ldp-tool-dot"></span>{{ tool.name }}
                    </span>
                  </div>

                  <!-- 垃圾输出：单个无标点英文单词且无工具卡片 → 整段丢弃，灰色系统拦截占位 -->
                  <div v-if="round.blocked" class="ldp-text ldp-empty">{{ GARBAGE_HINT }}</div>
                  <!-- 有正文：模型的话优先（流被中断时置灰并追加说明；去掉后端【可选项】机器标记） -->
                  <div v-else-if="viewOf(round).text" class="ldp-text"
                    :class="{ 'is-truncated': round.truncated }">
                    {{ stripOptionsMarker(viewOf(round).text) }}
                    <span v-if="round.truncated" class="ldp-truncated">{{ TRUNCATED_HINT }}</span>
                  </div>
                  <!-- 无正文但有工具结果：直接呈现结构化执行回执 -->
                  <div v-else-if="toolResultsOf(round).length" class="ldp-results">
                    <div v-for="item in toolResultsOf(round)" :key="item.id" class="ldp-result"
                      :class="`is-${item.outcome}`">
                      <span class="ldp-result-icon">{{ item.outcome === 'error' ? '✕' : '✓' }}</span>
                      <div class="ldp-result-body">
                        <div class="ldp-result-head">
                          <span class="ldp-result-name">{{ item.name }}</span>
                          <span v-if="item.args" class="ldp-result-args">{{ shortArgs(item.args) }}</span>
                        </div>
                        <div class="ldp-result-text">{{ stripOptionsMarker(item.result) }}</div>
                      </div>
                    </div>
                  </div>
                  <div v-else-if="round.status === 'running'" class="ldp-typing">
                    <span></span><span></span><span></span>
                  </div>
                  <!-- 请求失败 / 解析异常：温和灰色提示 + 一键重试，不显示红色报错 -->
                  <div v-else-if="round.status === 'error'" class="ldp-hint">
                    <span class="ldp-hint-text">{{ round.hint || FRIENDLY_ERROR }}</span>
                    <button class="ldp-hint-retry" type="button" :disabled="sending" @click="retryRound(round)">
                      重新尝试
                    </button>
                    <details
                      v-if="round.error && round.error !== (round.hint || FRIENDLY_ERROR)"
                      class="ldp-hint-detail">
                      <summary>查看技术细节</summary>
                      <span>{{ round.error }}</span>
                    </details>
                  </div>
                  <!-- 回合级错误（模型请求失败 / 工具链中断）：比占位文案有用得多 -->
                  <div v-else-if="viewOf(round).note" class="ldp-error">{{ viewOf(round).note }}</div>
                  <!-- 只产出了思考：本地小模型常见，至少让用户看到模型在做什么 -->
                  <div v-else-if="viewOf(round).thinking" class="ldp-thinking">
                    {{ viewOf(round).thinking }}
                  </div>
                  <!-- 空包弹兜底：模型没产出正文也没调工具（如「只吐 JSON 不调工具」被后端抹掉） -->
                  <div v-else class="ldp-text ldp-empty">执行完毕，但未产生有效操作。</div>
                </div>
              </div>
            </div>
          </div>
        </div>
      </div>
    </div>

    <!-- 输入区：与「新建任务」页同一套容器样式；发送后保持焦点 -->
    <div class="ldp-composer">
      <div class="ldp-composer-inner">
        <!-- 智能体一行纯展示（不可点击，不提供工作目录/分组等选择器） -->
        <div class="ldp-agents">
          <span>{{ t('chat.welcome.use') }}</span>
          <span class="ldp-agent-chip">
            <Avatar type="assistant" :name="AGENT_LABEL" class="ldp-agent-avatar" />
            <span class="ldp-agent-name">{{ AGENT_LABEL }}</span>
            <ChevronRight24Regular class="ldp-agent-arrow" />
          </span>
          <span>{{ t('chat.welcome.startNewSession') }}</span>
        </div>

        <!-- 多匹配快捷选项：紧贴输入框上方，点一下即发送「打开 X」 -->
        <div v-if="quickOptions.length" class="ldp-quick">
          <span class="ldp-quick-title">需要确认：</span>
          <button v-for="option in quickOptions" :key="option" class="ldp-quick-chip" type="button"
            :disabled="sending" :title="`打开 ${option}`" @click="pickQuickOption(option)">
            {{ option }}
          </button>
        </div>

        <div class="ldp-input-card">
          <textarea ref="inputRef" v-model="draft" rows="1" class="ldp-textarea"
            placeholder="输入一条指令，例如：打开记事本 / 帮我整理桌面"
            @keydown.enter.exact.prevent="handleSend" />
          <div class="ldp-input-actions">
            <span class="ldp-input-hint">Enter 发送 · Shift + Enter 换行</span>

            <div class="ldp-settings">
              <!-- 模型 + 思考强度（点开同一个面板） -->
              <button ref="modelButtonRef" class="ldp-set-btn" type="button" :title="currentModelLabel"
                @click.stop="modelPanelVisible = !modelPanelVisible">
                <span class="ldp-set-model">{{ currentModelLabel }}</span>
                <span v-if="thinkingLabel" class="ldp-set-think">{{ thinkingLabel }}</span>
              </button>

              <!-- token 上限 -->
              <button ref="tokenButtonRef" class="ldp-set-btn" type="button"
                :title="t('chat.input.tokenLimit')" @click.stop="tokenPopoverVisible = !tokenPopoverVisible">
                {{ maxTokensLabel }}
              </button>

              <button class="ldp-send" type="button" :disabled="sending || !draft.trim()" @click="handleSend">
                {{ sending ? '执行中' : '发送' }}
              </button>
            </div>
          </div>
        </div>

        <!-- 弹层：复用主界面同一套组件，保证档位/上限语义一致 -->
        <ModelSelectorPanel v-model:visible="modelPanelVisible" :anchor-el="modelButtonRef" :models="models"
          :providers="providers" :current-model-id="modelId" :thinking-effort-options="thinkingOptions"
          :thinking-effort-value="effectiveThinking" @select="handleModelSelect"
          @select-thinking-effort="handleThinkingSelect" />
        <MaxTokensPopover v-model:visible="tokenPopoverVisible" :anchor-el="tokenButtonRef"
          :current-value="maxTokensLimit" @change="maxTokensLimit = $event" />
      </div>
    </div>
  </div>
</template>

<script setup lang="ts">
import { computed, nextTick, onMounted, onUnmounted, ref } from 'vue'
import { useI18n } from 'vue-i18n'
import { apiService } from '@/services/ApiService'
import { useSessionStore } from '@/stores/session'
import { useModelCatalog } from '@/composables/useModelCatalog'
import { getErrorMessage } from '@/utils/errorMessage'
import { applyLiveChunk, foldEvents, takeStash } from '@/services/modules/streamProjector'
import { streamEventHub } from '@/services/modules/StreamEventHub'
import { fixFrontendAssetUrl } from '@/utils/url'
import { Avatar } from '@/components/ui'
import { ChevronRight24Regular } from '@vicons/fluent'
import ModelSelectorPanel from '@/components/chat/chat-input/ModelSelectorPanel.vue'
import MaxTokensPopover from '@/components/chat/chat-input/MaxTokensPopover.vue'
import { getDefaultThinkingEffort, getModelThinkingEfforts, getThinkingEffortLabel } from '@/utils/modelUtils'
import type { Session } from '@/types/session'

const { t } = useI18n()
const sessionStore = useSessionStore()
const { models, providers, ensureLoaded } = useModelCatalog()

/** 内置默认智能体（后端保证存在且不可删除） */
const DEFAULT_AGENT_ID = 'assistant-agent'
/** 欢迎区展示用的智能体名（与后端默认智能体同名，仅作视觉对齐） */
const AGENT_LABEL = '智能助手'
/** 欢迎页 Logo（与「新建任务」页同源，仅缩小展示） */
const bannerPath = computed(() => fixFrontendAssetUrl('/images/guada_logo.png'))
/** 上一轮整体停留 + 渐隐的时长，必须与 CSS 里的延迟/时长对齐 */
const ROUND_LEAVE_MS = 2350

// ── 回合设置：模型 / 思考强度 / token 上限（与「新建任务」页同源能力） ──
const modelId = ref<string | null>(null)
/** '' = 未显式选择 → 跟随模型默认档 */
const thinkingEffort = ref('')
const maxTokensLimit = ref<number | null>(null)
const modelPanelVisible = ref(false)
const tokenPopoverVisible = ref(false)
const modelButtonRef = ref<HTMLElement | null>(null)
const tokenButtonRef = ref<HTMLElement | null>(null)

const currentModel = computed(
  () => models.value.find((item) => item.id === modelId.value) || null,
)

/** 当前模型支持的思考档位（空 = 不支持思考，隐藏档位标签） */
const thinkingOptions = computed(() => getModelThinkingEfforts(currentModel.value, providers.value))

/** 实际生效档位：用户选过就用，否则取模型默认中间档 */
const effectiveThinking = computed(
  () => thinkingEffort.value || getDefaultThinkingEffort(thinkingOptions.value),
)

const currentModelLabel = computed(() => {
  const model = currentModel.value
  if (!model?.modelName) return t('chat.input.selectModel')
  return model.modelName.split('/').pop() || model.modelName
})

const thinkingLabel = computed(() => {
  if (!thinkingOptions.value.length) return ''
  const effort = effectiveThinking.value
  return effort && effort !== 'none' ? getThinkingEffortLabel(effort) : ''
})

const maxTokensLabel = computed(() => {
  const value = maxTokensLimit.value
  if (!value) return t('chat.input.unlimited')
  if (value >= 1000000 && value % 1000000 === 0) return `${value / 1000000}M`
  if (value >= 1000 && value % 1000 === 0) return `${value / 1000}K`
  return t('chat.input.custom')
})

function handleModelSelect(nextModelId: string) {
  modelId.value = nextModelId
  // 换模型后档位表可能变化：回到跟随默认
  thinkingEffort.value = ''
  modelPanelVisible.value = false
}

function handleThinkingSelect(effort: string) {
  thinkingEffort.value = effort
}

type RoundPhase = 'active' | 'leaving'
type RoundStatus = 'running' | 'done' | 'error'

interface DebugRound {
  key: string
  sessionId: string
  userText: string
  /** 离开活跃态时冻结的文本（此后不再跟随 store 变化） */
  assistantText: string
  /** 冻结的工具调用快照（指令型回合没有正文，只能靠它呈现结果） */
  toolCalls: ToolCallView[]
  /** 冻结的回合级错误 */
  note: string
  /** 只产出思考、没有正文时的兜底内容 */
  thinking: string
  status: RoundStatus
  error: string
  /** 错误气泡的主文案覆盖项（如等待超时），为空时用 FRIENDLY_ERROR */
  hint?: string
  /** 流被异常中断：正文保留为灰色，并在后面追加一行提示 */
  truncated?: boolean
  /** 单单词垃圾输出：整段丢弃，改显示系统拦截占位 */
  blocked?: boolean
  phase: RoundPhase
}

const rounds = ref<DebugRound[]>([])
const draft = ref('')
const sending = ref(false)
const roundSeq = ref(0)

/** 模型输出格式崩溃 / 请求解析失败时的兜底文案：不展示红色报错，改为可重试的灰色提示 */
const FRIENDLY_ERROR = 'AI 刚才走神了，请点击下方按钮重新尝试。'

/**
 * 单轮"执行中"的最长等待时间（毫秒）。
 *
 * 本地 7B 模型偶尔既不吐 tool_call 也不结束流，后端若再出异常，前端就会永久卡在
 * 「执行中」。45s 到点强制收口，并主动让后端中止该回合。
 */
const TURN_TIMEOUT_MS = 45_000
const TURN_TIMEOUT_HINT = '等待超时，请检查本地模型或后端服务是否正常。'

/** 流异常中断（没有 turn/finish）时追加在半截正文后的兜底说明 */
const TRUNCATED_HINT = '（模型输出异常中断，未产生最终结果）'
/** 单单词垃圾输出（如光吐一个 photoshop）的灰色占位 */
const GARBAGE_HINT = '【系统拦截】模型输出异常，请重新描述您的需求。'

/**
 * runner.py 附带的机器标记：【可选项】["腾讯QQ","QQ游戏"]
 * 正文里这一行只用于驱动 chips，渲染前必须剥掉。
 */
const OPTIONS_MARKER = '【可选项】'

/** 剥掉尾部的【可选项】标记行，只保留给用户看的正文 */
function stripOptionsMarker(input?: string): string {
  const text = String(input ?? '')
  const index = text.indexOf(OPTIONS_MARKER)
  return (index < 0 ? text : text.slice(0, index)).trim()
}

/**
 * 选项文案净化：多匹配回执里常混着原始进程名，如
 * `腾讯QQ（qqgameservice）` / `QQ音乐 - QQMusicService`。
 * 有中文名时把括号内容和长英文段去掉，只留用户看得懂的名字。
 */
function sanitizeOptionLabel(raw: string): string {
  let label = String(raw ?? '').trim()
  // 括号（中英文/方括号）里的原始进程名一律去掉
  label = label.replace(/[（(【[][^）)】\]]*[）)】\]]/g, '')
  if (/[\u4e00-\u9fff]/.test(label)) {
    // 含中文说明时，4 个字符以上的英文串基本都是进程名/服务名
    label = label.replace(/[A-Za-z][A-Za-z0-9_.-]{3,}/g, ' ')
  }
  return label
    .replace(/\s+/g, ' ')
    .replace(/^[\s\-–—:|｜、,，。.！!？?]+|[\s\-–—:|｜、,，。.！!？?]+$/g, '')
    .trim()
}

/** 从一轮回复（正文或工具结果）里解析出快捷选项 */
function parseQuickOptions(round: DebugRound): string[] {
  const sources: string[] = []
  const view = viewOf(round)
  if (view.text) sources.push(view.text)
  for (const item of toolResultsOf(round)) {
    if (item.result) sources.push(String(item.result))
  }

  // ① 结构化标记（新回执）
  for (const src of sources) {
    const index = src.indexOf(OPTIONS_MARKER)
    if (index < 0) continue
    const tail = src.slice(index + OPTIONS_MARKER.length).trim()
    if (!tail) continue
    try {
      const parsed = JSON.parse(tail.split('\n')[0])
      if (Array.isArray(parsed)) {
        const labels = parsed
          .map((item) => sanitizeOptionLabel(String(item)))
          .filter(Boolean)
        if (labels.length) return Array.from(new Set(labels)).slice(0, 5)
      }
    } catch {
      // 非结构化标记 → 继续按正文正则解析
    }
  }

  // ② 兼容旧回执：「（选项：腾讯QQ、QQ游戏）」
  const legacy = sources.join('\n').match(/(?:选项|匹配项)[：:(（]\s*([^）)\n]+)/)
  if (!legacy) return []
  return Array.from(
    new Set(
      legacy[1]
        .split(/[、,，|｜]/)
        .map((item) => sanitizeOptionLabel(item))
        .filter(Boolean),
    ),
  ).slice(0, 5)
}

/** 只在「最后一轮」展示 chips：用户一旦发新指令，旧选项立即失效 */
const quickOptions = computed<string[]>(() => {
  if (sending.value || !rounds.value.length) return []
  const last = rounds.value[rounds.value.length - 1]
  if (!last || last.phase === 'leaving') return []
  return parseQuickOptions(last)
})

/** 点击 chip：按上一条指令补全为「打开 X」后直接发送 */
function pickQuickOption(label: string) {
  if (sending.value) return
  const last = rounds.value[rounds.value.length - 1]
  const previous = (last?.userText ?? '').trim()
  const prefix = /(打开|启动|运行|开启|唤起)/.test(previous) ? '打开' : ''
  draft.value = `${prefix}${label}`
  void handleSend()
}
const streamRef = ref<HTMLElement | null>(null)
const inputRef = ref<HTMLTextAreaElement | null>(null)
const timers = new Set<ReturnType<typeof setTimeout>>()

/** 把焦点交还输入框，并把光标落到文本末尾（发送后可直接继续敲） */
function focusInput() {
  const el = inputRef.value
  if (!el) return
  el.focus()
  const end = el.value.length
  try {
    el.setSelectionRange(end, end)
  } catch {
    // 非文本输入控件忽略
  }
}

onMounted(async () => {
  nextTick(() => focusInput())
  // 预取模型目录：工具栏需要它才能展示模型名 / 思考档位
  try {
    await ensureLoaded()
  } catch {
    // 模型目录拉取失败不阻塞调试页，发送时还会再试一次
  }
  if (!modelId.value && models.value.length) {
    modelId.value = models.value[0].id
  }
})

const sleep = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms))

function later(fn: () => void, ms: number) {
  const timer = setTimeout(() => {
    timers.delete(timer)
    fn()
  }, ms)
  timers.add(timer)
}

onUnmounted(() => {
  timers.forEach((timer) => clearTimeout(timer))
  timers.clear()
})

interface ToolCallView {
  id: string
  name: string
  args: string
  result: string
  outcome: 'running' | 'success' | 'error'
}

interface RoundView {
  text: string
  tools: ToolCallView[]
  /** 回合级错误（模型请求失败 / 工具链中断），没有正文时优先展示它 */
  note: string
  /** 只产出了思考、没有正文时的兜底内容 */
  thinking: string
}

const EMPTY_VIEW: RoundView = { text: '', tools: [], note: '', thinking: '' }

/**
 * 从 store 的回合树里抽取「正文 + 工具调用及其结果」。
 *
 * 折叠后的工具结果有两种落点，都必须读：
 *  1) tool-call 块的 metadata.toolCalls / metadata.toolCallsResponse（live 流与 fold 均会写）；
 *  2) 独立 role='tool' 消息束里的 tool-result 块（metadata.toolCallId + content）。
 * 指令型回合（"打开QQ"）模型不产出任何自然语言，正文为空但结果全在这里。
 */
function extractRound(sessionId: string): RoundView {
  if (!sessionId) return EMPTY_VIEW
  let turns: ReturnType<typeof sessionStore.getTurns> = []
  try {
    turns = sessionStore.getTurns(sessionId) || []
  } catch {
    return EMPTY_VIEW
  }

  const texts: string[] = []
  const notes: string[] = []
  const thinking: string[] = []
  const order: string[] = []
  const byId = new Map<string, ToolCallView>()

  const upsert = (id: string, fallbackName: string): ToolCallView => {
    const key = id || `__anon_${fallbackName}_${order.length}`
    let item = byId.get(key)
    if (!item) {
      item = { id: key, name: fallbackName || 'tool', args: '', result: '', outcome: 'running' }
      byId.set(key, item)
      order.push(key)
    } else if (fallbackName && (!item.name || item.name === 'tool')) {
      item.name = fallbackName
    }
    return item
  }

  for (const turn of turns) {
    if (turn.kind !== 'turn') continue

    // 回合级错误（模型请求失败 / 工具链中断）：没有正文时它是唯一有效信息
    const turnMeta = (turn.metadata || {}) as Record<string, unknown>
    const turnError = turnMeta.error ?? turnMeta.errorDetail
    if (typeof turnError === 'string' && turnError.trim()) notes.push(turnError.trim())

    for (const bundle of turn.messages || []) {
      const bundleMeta = (bundle.metadata || {}) as Record<string, unknown>
      const bundleError = bundleMeta.error ?? bundleMeta.errorDetail
      if (typeof bundleError === 'string' && bundleError.trim()) notes.push(bundleError.trim())

      for (const block of bundle.blocks || []) {
        // 只产出了思考（本地小模型常见）：留作兜底正文
        if (typeof block.reasoningContent === 'string' && block.reasoningContent.trim()) {
          thinking.push(block.reasoningContent.trim())
        }

        const meta = (block.metadata || {}) as Record<string, unknown>

        // 1) tool-call 块（调用本身）
        const calls = Array.isArray(meta.toolCalls) ? meta.toolCalls : []
        for (const raw of calls) {
          const call = raw as { id?: unknown; name?: unknown; arguments?: unknown }
          const id = typeof call?.id === 'string' ? call.id : ''
          const name = typeof call?.name === 'string' ? call.name : ''
          if (!id && !name) continue
          const item = upsert(id, name)
          if (typeof call?.arguments === 'string' && call.arguments) item.args = call.arguments
        }

        // 1b) 工具结果挂在调用块上（fold/live 的权威关联点）
        const responses = Array.isArray(meta.toolCallsResponse) ? meta.toolCallsResponse : []
        for (const raw of responses) {
          const resp = raw as {
            toolCallId?: unknown
            name?: unknown
            content?: unknown
            outcome?: unknown
          }
          const id = typeof resp?.toolCallId === 'string' ? resp.toolCallId : ''
          const item = upsert(id, typeof resp?.name === 'string' ? resp.name : '')
          item.result = String(resp?.content ?? '')
          item.outcome = resp?.outcome === 'error' ? 'error' : 'success'
        }

        // 2) 独立 tool-result 块（role='tool' 消息束）
        const resultCallId = typeof meta.toolCallId === 'string' ? meta.toolCallId : ''
        if (resultCallId) {
          const item = upsert(resultCallId, typeof meta.name === 'string' ? meta.name : '')
          const value = typeof block.content === 'string' ? block.content : ''
          if (value) {
            item.result = value
            item.outcome = /【执行失败】|失败|错误|error/i.test(value) ? 'error' : 'success'
          }
          continue
        }

        if (calls.length || responses.length) continue
        // 正文只取 assistant 的自然语言块（注入块/思考块不算）
        if (bundle.role !== 'assistant') continue
        const value = typeof block.content === 'string' ? block.content.trim() : ''
        if (value) texts.push(value)
      }
    }
  }

  const tools = order.map((key) => byId.get(key)!).filter(Boolean)
  const text = texts.join('\n\n').replace(/<\/?tool_call>/g, '').trim()
  return {
    text,
    tools,
    note: [...new Set(notes)][0] || '',
    thinking: thinking.join('\n\n').slice(0, 400),
  }
}

/** 活跃轮次实时读 store；已离开的轮次读冻结快照 */
function viewOf(round: DebugRound): RoundView {
  if (round.phase === 'active' && round.status === 'running') {
    return extractRound(round.sessionId)
  }
  return {
    text: round.assistantText,
    tools: round.toolCalls,
    note: round.note,
    thinking: round.thinking,
  }
}

/** 有结果输出的工具调用（渲染成结构化执行回执） */
function toolResultsOf(round: DebugRound): ToolCallView[] {
  return viewOf(round).tools.filter((item) => item.result)
}

/**
 * 本轮是否收到正常的 turn/finish。
 *
 * 后端 finalizeTurn 落 turn/finish，前端折叠后写入 turn.metadata.finishReason；
 * 缺少它却已经不流式了 = 流被异常中断（半截气泡）。
 */
function hasTurnFinished(sessionId: string): boolean {
  if (!sessionId) return false
  try {
    const turns = sessionStore.getTurns(sessionId) || []
    return turns.some((turn) => {
      if (turn.kind !== 'turn') return false
      const meta = (turn.metadata || {}) as Record<string, unknown>
      return typeof meta.finishReason === 'string' && meta.finishReason.length > 0
    })
  } catch {
    return false
  }
}

/**
 * 单凭一个无标点英文单词（如 `photoshop`）且没有任何工具卡片的输出是模型跑偏，
 * 不能当正常 AI 回复展示。中文/多词/带标点的正常短回复不受影响。
 */
function isGarbageText(text: string, hasTools: boolean): boolean {
  if (hasTools) return false
  const value = text.trim()
  if (!value || value.length > 24) return false
  if (/\s/.test(value)) return false
  if (/[\u4e00-\u9fff]/.test(value)) return false
  if (/[，。！？；：、,.!?;:…"'“”()（）\-—_/\\]/.test(value)) return false
  return /^[A-Za-z][A-Za-z0-9]*$/.test(value)
}

/** 把工具入参压成一行短摘要（JSON → k=v 列表） */
function shortArgs(raw: string): string {
  const value = (raw || '').trim()
  if (!value) return ''
  const clip = (text: string) => (text.length > 60 ? `${text.slice(0, 60)}…` : text)
  try {
    const parsed = JSON.parse(value) as Record<string, unknown>
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return clip(value)
    const parts = Object.entries(parsed)
      .filter(([, item]) => item !== null && item !== undefined && String(item) !== '')
      .map(([key, item]) => `${key}=${typeof item === 'string' ? item : JSON.stringify(item)}`)
    return parts.length ? clip(parts.join(', ')) : ''
  } catch {
    return clip(value)
  }
}

const activeRound = computed(() =>
  rounds.value.find((item) => item.phase === 'active') || null,
)

function scrollToBottom() {
  const el = streamRef.value
  if (!el) return
  el.scrollTop = el.scrollHeight
}

/** 让上一轮"顶起 → 停留 → 渐隐"，随后销毁并回收后端会话 */
function retireActiveRound() {
  const current = activeRound.value
  if (!current) return

  const snapshot = extractRound(current.sessionId)
  current.assistantText = snapshot.text || current.assistantText
  if (snapshot.tools.length) current.toolCalls = snapshot.tools
  if (snapshot.note) current.note = snapshot.note
  if (snapshot.thinking) current.thinking = snapshot.thinking
  current.status = current.status === 'running' ? 'done' : current.status
  current.phase = 'leaving'

  const { key, sessionId } = current
  later(() => {
    rounds.value = rounds.value.filter((item) => item.key !== key)
    if (sessionId) void destroySession(sessionId)
  }, ROUND_LEAVE_MS)
}

/** 已发起过销毁的会话（幂等：动画回调 + 清空按钮可能撞车） */
const destroyStarted = new Set<string>()

/**
 * 用完即焚：删后端会话（含自动生成的临时工作目录）+ 清前端缓存。
 * 后端对"运行中"的会话会拒绝删除，所以仍在流式时先等一拍再重试。
 */
async function destroySession(sessionId: string, attempt = 0): Promise<void> {
  if (!sessionId) return
  if (attempt === 0) {
    if (destroyStarted.has(sessionId)) return
    destroyStarted.add(sessionId)
  }

  if (sessionStore.sessionIsStreaming(sessionId)) {
    if (attempt < 5) later(() => void destroySession(sessionId, attempt + 1), 600)
    return
  }

  try {
    await apiService.deleteSession(sessionId, true)
  } catch {
    if (attempt < 2) {
      later(() => void destroySession(sessionId, attempt + 1), 800)
      return
    }
    // 重试仍失败：至少清掉本窗口的缓存，不留幽灵条目
  }
  // 本地资源一并释放：会话树缓存 + 流事件邮箱 + 幂等游标
  sessionStore.removeSession(sessionId)
  streamEventHub.cleanup(sessionId)
}

async function createSession(): Promise<Session> {
  await ensureLoaded()
  if (!modelId.value) modelId.value = models.value[0]?.id ?? null
  if (!modelId.value) {
    throw new Error('没有可用的对话模型，请先在「设置 → 模型供应商」中启用一个文本模型。')
  }
  // 回合设置随会话创建下发：模型 / 思考强度 / token 上限
  const settings: Record<string, unknown> = {}
  if (thinkingOptions.value.length) settings.thinkingEffort = effectiveThinking.value
  if (maxTokensLimit.value) settings.maxTokensLimit = maxTokensLimit.value

  const created = await apiService.createSession({
    agentId: DEFAULT_AGENT_ID,
    modelId: modelId.value,
    title: `本地调试 #${roundSeq.value + 1}`,
    workspacePath: null,
    ...(Object.keys(settings).length ? { settings } : {}),
  })
  // 关键：必须先把缓存标记为「已加载」。
  // projectChunk 的门控是 hasCache = loaded || turns.length > 0，
  // 新建会话默认 loaded=false 且 turns 为空 → 实时事件只会被 stashEvent 暂存，
  // 对话区永远拿不到任何文本（历史 bug：「本轮没有文本输出」的根因）。
  const state = sessionStore.getSessionState(created.id)
  state.eventLog = []
  state.loaded = true
  return created
}

/** 等后端把这一轮跑完（先等"开始"，再等"结束"） */
async function waitUntilIdle(sessionId: string, timeoutMs = TURN_TIMEOUT_MS): Promise<void> {
  const startedAt = Date.now()
  // 阶段一：等这一轮真的开始（回合落树或流状态置位），避免"还没开始就判空闲"。
  // 真实流几乎立刻会置 isStreaming，5s 足够；短路回执不带流，靠 REST 折叠收口。
  while (Date.now() - startedAt < 5_000) {
    const hasTurn = (sessionStore.getTurns(sessionId) || []).length > 0
    if (hasTurn || sessionStore.sessionIsStreaming(sessionId)) break
    await sleep(180)
  }
  // 阶段二：流结束 + 工具结果落地。
  // tool/result 是独立事件，可能比 turn/finish 稍晚到；若还有"已调用但无结果"的工具，
  // 在宽限期内继续等（上限 8s，避免空结果工具把判定拖到超时）。
  let idleSince = 0
  while (Date.now() - startedAt < timeoutMs) {
    if (sessionStore.sessionIsStreaming(sessionId)) {
      idleSince = 0
    } else {
      if (!idleSince) idleSince = Date.now()
      const pendingTool = extractRound(sessionId).tools.some((item) => !item.result)
      if (!pendingTool || Date.now() - idleSince > 8_000) return
    }
    await sleep(350)
  }
  const timeout = new Error(TURN_TIMEOUT_HINT) as Error & { code?: string }
  timeout.code = 'TURN_TIMEOUT'
  throw timeout
}

/**
 * 用后端 JSONL 事件页重建本轮消息树（与 ChatPanel 首次加载同一套折叠逻辑），
 * 返回折叠后的权威视图：正文 + 工具调用及其结果。
 *
 * tool/result 是独立落库事件，可能比 turn/finish 晚一点点；若发现"已调用但没有结果"，
 * 重折几次再收口——指令型回合的全部内容都在这里，早退就会得到空视图。
 */
async function loadRoundFromServer(sessionId: string): Promise<RoundView> {
  const state = sessionStore.getSessionState(sessionId)
  for (let attempt = 0; attempt < 5; attempt += 1) {
    const page = await apiService.fetchSessionEvents(sessionId, { turns: 2 })
    state.eventLog = [...page.events]
    foldEvents(sessionStore, sessionId, state.eventLog, 'local-debug')
    for (const chunk of takeStash(sessionId)) {
      applyLiveChunk(sessionStore, sessionId, chunk)
    }
    state.loaded = true

    const view = extractRound(sessionId)
    const hasPendingTool = view.tools.some((item) => !item.result)
    if (!hasPendingTool || attempt === 4) return view
    await sleep(500)
  }
  return extractRound(sessionId)
}

async function handleSend() {
  const content = draft.value.trim()
  if (!content || sending.value) return

  draft.value = ''
  sending.value = true
  retireActiveRound()

  const key = `round-${Date.now()}-${Math.random().toString(36).slice(2, 7)}`
  let round: DebugRound | null = null
  /** 看门狗是否已收口：收口后不再用迟到的结果覆盖气泡状态 */
  let timedOut = false

  // 前端防卡死：45s 还没拿到 turn/finish → 强制失败态，并请后端中止该回合
  const watchdog = window.setTimeout(() => {
    if (!round || round.status !== 'running') return
    timedOut = true
    round.status = 'error'
    round.hint = TURN_TIMEOUT_HINT
    round.error = TURN_TIMEOUT_HINT
    sending.value = false
    if (round.sessionId) {
      void apiService.cancelResponse(round.sessionId).catch(() => undefined)
    }
    void nextTick().then(scrollToBottom)
  }, TURN_TIMEOUT_MS)

  try {
    const session = await createSession()
    roundSeq.value += 1
    round = {
      key,
      sessionId: session.id,
      userText: content,
      assistantText: '',
      toolCalls: [],
      note: '',
      thinking: '',
      status: 'running',
      error: '',
      phase: 'active',
    }
    rounds.value = [...rounds.value, round]
    await nextTick()
    scrollToBottom()

    const ack = (await apiService.chat({
      sessionId: session.id,
      userMessage: { content },
    })) as { shortcut?: unknown } | undefined

    // 后端 Level 1 短路：不建流、直接把回执落库并返回 shortcut 标记。
    // 此时没有流可等，直接以事件页折叠出的回合为准。
    let view: RoundView
    const isShortcut = !!ack?.shortcut
    if (ack?.shortcut) {
      const fallbackText = String(
        (ack.shortcut as { text?: unknown })?.text ?? '',
      ).trim()
      try {
        view = await loadRoundFromServer(session.id)
      } catch {
        view = { text: fallbackText, tools: [], note: '', thinking: '' }
      }
      if (!view.text && fallbackText) view = { ...view, text: fallbackText }
    } else {
      await waitUntilIdle(session.id)
      // 收口一律以折叠后的最终回合为准：指令型回合没有自然语言正文，
      // 执行回执只在 toolCallsResponse / tool-result 块里。
      view = extractRound(session.id)
      if (!view.text || view.tools.some((item) => !item.result)) {
        try {
          view = await loadRoundFromServer(session.id)
        } catch {
          // 折叠失败：保留实时投影结果，渲染层仍会展示工具回执
        }
      }
    }
    // 看门狗已收口：迟到的结果不再覆盖「等待超时」状态
    if (!timedOut) {
      // ① 垃圾输出：单个英文单词、无标点、无工具卡片 → 整段丢弃
      const garbage = isGarbageText(view.text, view.tools.length > 0)
      // ② 半截气泡：流已经停了却没收到 turn/finish → 异常中断
      const truncated =
        !isShortcut &&
        !garbage &&
        !hasTurnFinished(session.id) &&
        !!(view.text || view.tools.length || view.thinking)

      round.assistantText = garbage ? '' : view.text
      round.toolCalls = view.tools
      round.note = view.note
      round.thinking = view.thinking
      round.blocked = garbage
      round.truncated = truncated
      // 有正文时正文本身已经能说明问题；无正文时用错误提示行展示兜底文案
      round.hint = truncated && !round.assistantText ? TRUNCATED_HINT : ''
      round.status = garbage || truncated ? 'error' : 'done'
    }
  } catch (error) {
    const isTurnTimeout =
      (error as { code?: string } | null)?.code === 'TURN_TIMEOUT'
    const message = isTurnTimeout ? TURN_TIMEOUT_HINT : getErrorMessage(error)
    if (timedOut) {
      // 已经由看门狗收口，避免重复改写
    } else if (round) {
      round.status = 'error'
      round.error = isTurnTimeout ? '' : message
      round.hint = isTurnTimeout ? TURN_TIMEOUT_HINT : ''
      round.phase = 'active'
      if (isTurnTimeout && round.sessionId) {
        void apiService.cancelResponse(round.sessionId).catch(() => undefined)
      }
    } else {
      rounds.value = [
        ...rounds.value,
        {
          key,
          sessionId: '',
          userText: content,
          assistantText: '',
          toolCalls: [],
          note: '',
          thinking: '',
          status: 'error',
          error: message,
          phase: 'active',
        },
      ]
    }
  } finally {
    window.clearTimeout(watchdog)
    sending.value = false
    await nextTick()
    scrollToBottom()
    // 焦点归还：不打断连续输入
    focusInput()
  }
}

/** 兜底重试：把上一轮的用户输入重新发一次（不覆盖原气泡，用户可对比结果） */
function retryRound(target: DebugRound) {
  if (sending.value) return
  const content = (target.userText || '').trim()
  if (!content) return
  draft.value = content
  void handleSend()
}

function resetAll() {
  for (const round of rounds.value) {
    const { sessionId, phase } = round
    if (sessionId && phase === 'active') void destroySession(sessionId)
  }
  rounds.value = []
  roundSeq.value = 0
  draft.value = ''
  nextTick(() => focusInput())
}
</script>

<style scoped>
.ldp {
  display: flex;
  flex-direction: column;
  height: 100%;
  min-height: 0;
}

/* ── 右上角工具条 ── */
.ldp-topbar {
  flex-shrink: 0;
  display: flex;
  align-items: center;
  justify-content: flex-end;
  gap: 12px;
  padding: 10px 20px 0;
}

.ldp-round {
  font-size: 12px;
  color: var(--gd-color-text-gray);
}

.ldp-clear {
  font-size: 12px;
  padding: 3px 10px;
  border-radius: 8px;
  color: var(--gd-color-text-gray);
  border: 1px solid var(--gd-color-input-border, rgba(127, 127, 127, 0.2));
  transition: background-color 0.2s ease, color 0.2s ease;
}

.ldp-clear:hover {
  background: var(--gd-color-surface-hover, rgba(127, 127, 127, 0.1));
  color: var(--gd-color-text);
}

/* ── 主体：欢迎区浮层 + 气泡区 ── */
.ldp-body {
  position: relative;
  flex: 1;
  min-height: 0;
  display: flex;
  flex-direction: column;
  padding: 0 20px;
}

/* 欢迎区：图片 + 问候语，绝对居中；有对话后上移淡出 */
.ldp-welcome {
  position: absolute;
  inset: 0;
  display: flex;
  align-items: center;
  justify-content: center;
  pointer-events: none;
  transition:
    opacity 0.32s ease,
    transform 0.45s cubic-bezier(0.4, 0, 0.2, 1);
}

.ldp-welcome.is-hidden {
  opacity: 0;
  transform: translateY(-48px) scale(0.97);
}

.ldp-welcome-inner {
  display: flex;
  flex-direction: column;
  align-items: center;
  padding-bottom: 24px;
}

.ldp-banner {
  width: 64px;
  height: 64px;
  object-fit: contain;
  margin-bottom: 14px;
  user-select: none;
  -webkit-user-drag: none;
}

.ldp-greeting {
  margin: 0;
  font-size: 28px;
  line-height: 1.32;
  font-weight: 400;
  color: var(--gd-color-text);
}

.ldp-stream {
  flex: 1;
  min-height: 0;
  overflow-y: auto;
  padding: 12px 0 4px;
  display: flex;
  flex-direction: column;
  gap: 14px;
}

/* ── 轮次容器：顶起 → 停留 → 渐隐 + 高度塌陷 ── */
.ldp-round-wrap {
  width: 100%;
  max-width: 768px;
  margin: 0 auto;
  display: grid;
  grid-template-rows: 1fr;
  opacity: 1;
  transition:
    grid-template-rows 0.5s cubic-bezier(0.4, 0, 0.2, 1) 1.65s,
    opacity 0.5s ease 1.65s;
}

.ldp-round-wrap.is-leaving {
  grid-template-rows: 0fr;
  opacity: 0;
}

.ldp-round-lift {
  min-height: 0;
  overflow: hidden;
  transition: transform 0.45s cubic-bezier(0.4, 0, 0.2, 1);
}

.ldp-round-wrap.is-leaving .ldp-round-lift {
  transform: translateY(-32px);
}

.ldp-round-body {
  display: flex;
  flex-direction: column;
  gap: 10px;
  animation: ldp-enter 0.32s ease both;
}

@keyframes ldp-enter {
  from {
    opacity: 0;
    transform: translateY(14px);
  }
  to {
    opacity: 1;
    transform: translateY(0);
  }
}

.ldp-row {
  display: flex;
}

.ldp-row.is-user {
  justify-content: flex-end;
}

.ldp-row.is-assistant {
  justify-content: flex-start;
}

.ldp-bubble {
  max-width: min(680px, 82%);
  padding: 9px 13px;
  border-radius: 14px;
  font-size: 13px;
  line-height: 21px;
  word-break: break-word;
}

.ldp-bubble.is-user {
  color: var(--gd-color-sidebar-text-active, #fff);
  background: var(--gd-color-primary, #2f7df6);
  border-bottom-right-radius: 5px;
}

.ldp-bubble.is-assistant {
  color: var(--gd-color-text);
  background: var(--gd-color-input-bg, rgba(127, 127, 127, 0.1));
  border-bottom-left-radius: 5px;
}

.ldp-text {
  white-space: pre-wrap;
}

/* 流异常中断：半截正文置灰，与正常回复区分 */
.ldp-text.is-truncated {
  color: var(--gd-color-text-gray);
}

.ldp-truncated {
  display: block;
  margin-top: 6px;
  font-size: 12px;
  line-height: 18px;
  color: var(--gd-color-text-gray);
  opacity: 0.85;
}

.ldp-tools {
  display: flex;
  flex-wrap: wrap;
  gap: 6px;
  margin-bottom: 6px;
}

.ldp-tool {
  display: inline-flex;
  align-items: center;
  gap: 5px;
  font-size: 11px;
  line-height: 16px;
  padding: 1px 7px;
  border-radius: 6px;
  color: var(--gd-color-text-gray);
  background: var(--gd-color-sidebar-bg-hover, rgba(127, 127, 127, 0.14));
}

.ldp-tool-dot {
  width: 5px;
  height: 5px;
  border-radius: 999px;
  background: currentColor;
  opacity: 0.55;
}

.ldp-tool.is-success {
  color: #18a058;
}

.ldp-tool.is-error {
  color: #e5484d;
}

.ldp-tool.is-running .ldp-tool-dot {
  animation: ldp-blink 1.1s infinite ease-in-out;
}

/* 工具执行回执：指令型回合没有正文，这里就是气泡主体 */
.ldp-results {
  display: flex;
  flex-direction: column;
  gap: 8px;
}

.ldp-result {
  display: flex;
  gap: 8px;
  padding: 7px 9px;
  border-radius: 9px;
  background: var(--gd-color-bg, rgba(127, 127, 127, 0.08));
  border-left: 2px solid #18a058;
}

.ldp-result.is-error {
  border-left-color: #e5484d;
}

.ldp-result-icon {
  flex-shrink: 0;
  font-size: 12px;
  line-height: 18px;
  color: #18a058;
}

.ldp-result.is-error .ldp-result-icon {
  color: #e5484d;
}

.ldp-result-body {
  min-width: 0;
  flex: 1;
}

.ldp-result-head {
  display: flex;
  align-items: baseline;
  gap: 8px;
  margin-bottom: 2px;
}

.ldp-result-name {
  font-size: 11px;
  font-weight: 600;
  color: var(--gd-color-text);
}

.ldp-result-args {
  font-size: 11px;
  color: var(--gd-color-text-gray);
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}

.ldp-result-text {
  font-size: 12px;
  line-height: 19px;
  color: var(--gd-color-text);
  white-space: pre-wrap;
  word-break: break-word;
}

.ldp-thinking {
  font-size: 12px;
  line-height: 19px;
  color: var(--gd-color-text-gray);
  white-space: pre-wrap;
  word-break: break-word;
  max-height: 160px;
  overflow: auto;
}

.ldp-error {
  color: #e5484d;
}

/* 解析失败兜底：灰色温和提示 + 重试按钮（不再用红色报错吓用户） */
.ldp-hint {
  display: flex;
  flex-direction: column;
  gap: 6px;
  color: var(--gd-color-text-gray);
}

.ldp-hint-text {
  font-size: 13px;
  line-height: 20px;
}

.ldp-hint-retry {
  align-self: flex-start;
  padding: 3px 10px;
  font-size: 12px;
  color: var(--gd-color-text-gray);
  background: transparent;
  border: 1px solid var(--gd-color-border, rgba(0, 0, 0, 0.12));
  border-radius: 999px;
  cursor: pointer;
}

.ldp-hint-retry:hover:not(:disabled) {
  color: var(--gd-color-text, inherit);
}

.ldp-hint-retry:disabled {
  opacity: 0.5;
  cursor: default;
}

.ldp-hint-detail {
  font-size: 11px;
  line-height: 17px;
  color: var(--gd-color-text-gray);
  opacity: 0.75;
}

.ldp-hint-detail summary {
  cursor: pointer;
}

/* 空包弹提示：中性灰，不要像错误 */
.ldp-empty {
  color: var(--gd-color-text-gray);
}

.ldp-typing {
  display: inline-flex;
  gap: 4px;
  align-items: center;
  height: 21px;
}

.ldp-typing span {
  width: 5px;
  height: 5px;
  border-radius: 999px;
  background: var(--gd-color-text-gray);
  animation: ldp-blink 1.1s infinite ease-in-out;
}

.ldp-typing span:nth-child(2) {
  animation-delay: 0.16s;
}

.ldp-typing span:nth-child(3) {
  animation-delay: 0.32s;
}

@keyframes ldp-blink {
  0%,
  80%,
  100% {
    opacity: 0.25;
  }
  40% {
    opacity: 1;
  }
}

/* ── 输入区：与「新建任务」页同宽同容器 ── */
.ldp-composer {
  flex-shrink: 0;
  display: flex;
  justify-content: center;
  padding: 8px 20px 18px;
}

.ldp-composer-inner {
  width: 100%;
  max-width: 768px;
  display: flex;
  flex-direction: column;
}

.ldp-agents {
  display: flex;
  align-items: center;
  gap: 6px;
  margin: 0 0 10px 4px;
  font-size: 13px;
  line-height: 20px;
  color: var(--gd-color-text-gray);
}

.ldp-agent-chip {
  display: inline-flex;
  align-items: center;
  gap: 6px;
  padding: 1px 8px;
  border-radius: var(--gd-size-dialog-rounded-radius, 8px);
  background: var(--gd-color-surface, rgba(127, 127, 127, 0.08));
  border: 1px solid var(--gd-color-surface-border, rgba(127, 127, 127, 0.18));
  color: var(--gd-color-text);
  font-size: 13px;
  font-weight: 500;
  cursor: default;
}

.ldp-agent-avatar {
  width: 16px;
  height: 16px;
  border-radius: 4px;
  overflow: hidden;
  flex-shrink: 0;
}

.ldp-agent-arrow {
  width: 12px;
  height: 12px;
  flex-shrink: 0;
  color: var(--gd-color-text-gray);
}

/* 多匹配快捷选项：紧贴输入框上方的一排可点击 chips */
.ldp-quick {
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  gap: 8px;
  margin: 0 0 8px;
  padding: 0 2px;
}

.ldp-quick-title {
  font-size: 12px;
  color: var(--gd-color-text-gray);
}

.ldp-quick-chip {
  padding: 5px 12px;
  font-size: 12px;
  line-height: 18px;
  color: var(--gd-color-text, inherit);
  background: var(--gd-color-fill, rgba(0, 0, 0, 0.04));
  border: 1px solid var(--gd-color-border, rgba(0, 0, 0, 0.12));
  border-radius: 999px;
  cursor: pointer;
  transition: border-color 0.15s ease, color 0.15s ease;
}

.ldp-quick-chip:hover:not(:disabled) {
  color: var(--gd-color-primary, #2f7df6);
  border-color: var(--gd-color-primary, #2f7df6);
}

.ldp-quick-chip:disabled {
  opacity: 0.5;
  cursor: default;
}

.ldp-input-card {
  display: flex;
  flex-direction: column;
  min-height: 108px;
  padding: 12px 8px 10px;
  background: var(--gd-color-input-bg, rgba(127, 127, 127, 0.08));
  border: 1px solid var(--gd-color-input-border, rgba(127, 127, 127, 0.2));
  border-radius: var(--gd-size-rounded-radius, 16px);
  transition:
    border-color 0.15s ease,
    background-color 0.15s ease;
}

.ldp-input-card:focus-within {
  border-color: var(--gd-color-primary, #2f7df6);
}

.ldp-textarea {
  flex: 1;
  min-height: 56px;
  max-height: 200px;
  resize: none;
  border: none;
  outline: none;
  background: transparent;
  padding: 2px 8px;
  font-family: inherit;
  font-size: 14px;
  line-height: 22px;
  color: var(--gd-color-text);
}

.ldp-input-actions {
  display: flex;
  align-items: center;
  justify-content: space-between;
  padding: 0 4px;
}

.ldp-input-hint {
  font-size: 11px;
  color: var(--gd-color-text-gray);
}

/* ── 模型 / 思考强度 / token 上限 ── */
.ldp-settings {
  display: flex;
  align-items: center;
  gap: 4px;
}

.ldp-set-btn {
  display: inline-flex;
  align-items: center;
  gap: 4px;
  height: 26px;
  max-width: 220px;
  padding: 0 8px;
  border-radius: 7px;
  font-size: 11px;
  color: var(--gd-color-text-gray);
  transition:
    background-color 0.15s ease,
    color 0.15s ease;
}

.ldp-set-btn:hover {
  background: var(--gd-color-surface-hover, rgba(127, 127, 127, 0.1));
  color: var(--gd-color-text);
}

.ldp-set-model {
  max-width: 140px;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
  font-weight: 500;
}

.ldp-set-think {
  flex-shrink: 0;
  opacity: 0.7;
}

.ldp-send {
  height: 30px;
  padding: 0 14px;
  border-radius: 999px;
  font-size: 12px;
  font-weight: 500;
  color: #fff;
  background: var(--gd-color-primary, #2f7df6);
  transition: opacity 0.2s ease;
}

.ldp-send:disabled {
  opacity: 0.4;
  cursor: not-allowed;
}

@media (prefers-reduced-motion: reduce) {
  .ldp-round-wrap,
  .ldp-round-lift,
  .ldp-round-body {
    transition-duration: 0.01ms !important;
    animation-duration: 0.01ms !important;
  }
}
</style>
