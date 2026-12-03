/**
 * 工作区预览统一入口
 *
 * 职责：
 * 1. 链接打开方式管理（用户偏好：内置浏览器 / 外部浏览器 / 每次询问）
 * 2. 文件预览（通过 tabStore 直接操作）
 * 3. URL 预览（在内置浏览器中打开）
 * 4. 数据清洗产物的系统默认程序打开 / Web 下载
 *
 * 所有预览操作都会自动确保工作区侧边栏可见 + 进入预览模式。
 */

import { nextTick } from 'vue'
import { useSessionStore } from '@/stores/session'
import { useWorkspaceTreeStore } from '@/stores/workspaceTree'
import { useLayoutStore } from '@/stores/layout'
import { useTabStore } from '@/stores/tab'
import { openInExternalBrowser } from '@/utils/browserUtils'
import { openModal } from '@/components/ui/modalService'
import { apiService } from '@/services/ApiService'
import { t } from '@/locales'

// ── 链接打开方式偏好管理 ──

export type LinkOpenMode = 'internal' | 'external' | 'ask'

const STORAGE_KEY = 'linkOpenMode'
const AUTO_SHOW_SIDEBAR_KEY = 'autoShowSidebar'

let cachedMode: LinkOpenMode | null = null

/** autoShowSidebar 缓存（默认 false：不自动展开侧边栏） */
let cachedAutoShowSidebar: boolean | null = null

/** 从 localStorage 同步读取（首次调用时初始化） */
function getCachedMode(): LinkOpenMode {
    if (cachedMode === null) {
        const stored = typeof localStorage !== 'undefined'
            ? localStorage.getItem(STORAGE_KEY)
            : null
        cachedMode = (stored as LinkOpenMode) || 'ask'
    }
    return cachedMode
}

/** 更新缓存（供设置页面调用） */
export function setLinkOpenMode(mode: LinkOpenMode): void {
    cachedMode = mode
    if (typeof localStorage !== 'undefined') {
        localStorage.setItem(STORAGE_KEY, mode)
    }
}

/** 获取当前链接打开方式 */
export function getLinkOpenMode(): LinkOpenMode {
    return getCachedMode()
}

// ── AI 浏览器侧边栏自动展开管理 ──
// （后端读取已并入 browserViewport 的 loadBrowserSettings：browser 分组启动期只拉一次）

/** 同步读取 autoShowSidebar 缓存（首次调用时从 localStorage 初始化） */
export function getAutoShowSidebar(): boolean {
    if (cachedAutoShowSidebar === null) {
        const stored = typeof localStorage !== 'undefined'
            ? localStorage.getItem(AUTO_SHOW_SIDEBAR_KEY)
            : null
        cachedAutoShowSidebar = stored === 'true'
    }
    return cachedAutoShowSidebar
}

/** 更新 autoShowSidebar 缓存（供设置页面调用） */
export function setAutoShowSidebar(val: boolean): void {
    cachedAutoShowSidebar = val
    if (typeof localStorage !== 'undefined') {
        localStorage.setItem(AUTO_SHOW_SIDEBAR_KEY, String(val))
    }
}

// ── 内部工具 ──

/** 判断是否为安全链接（仅允许 http/https） */
function isSafeUrl(url: string): boolean {
    try {
        const parsed = new URL(url)
        return parsed.protocol === 'http:' || parsed.protocol === 'https:'
    } catch {
        return false
    }
}

/** 弹窗询问用户选择打开方式 */
async function showLinkChoiceDialog(url: string): Promise<void> {
    const result = await openModal({
        title: t('session.workspace.selectLinkMode'),
        content: url,
        icon: 'info',
        size: 'xs',
        showCancel: true,
        confirmText: t('session.workspace.internalBrowser'),
        cancelText: t('session.workspace.externalBrowser'),
        closeOnClickModal: false,
    })

    if (result.action === 'confirm') {
        await previewUrl(url)
    } else if (result.action === 'cancel') {
        openInExternalBrowser(url)
    }
}

// ── 工作区数据产物 ──

export interface WorkspaceArtifact {
  name: string
  path: string
  mediaType: string
  bytes: number
  sha256?: string
}

export type WorkspaceArtifactAction = 'open' | 'download'

export type WorkspaceArtifactErrorCode =
  | 'INVALID_PATH'
  | 'UNSUPPORTED_TYPE'
  | 'UNSUPPORTED_ACTION'
  | 'MISSING_SESSION'
  | 'WORKSPACE_PATH'
  | 'NOT_FOUND'
  | 'ACCESS_DENIED'
  | 'TOO_LARGE'
  | 'NETWORK_ERROR'
  | 'OPEN_FAILED'

export class WorkspaceArtifactError extends Error {
  constructor(public readonly code: WorkspaceArtifactErrorCode, message: string) {
    super(message)
    this.name = 'WorkspaceArtifactError'
  }
}

const ARTIFACT_EXTENSIONS = new Set(['.docx', '.xlsx', '.csv', '.tsv', '.json'])

/** 清洗产物路径必须是会话工作区相对路径；拒绝盘符、绝对路径和目录穿越。 */
export function normalizeWorkspaceArtifactPath(filePath: string): string {
  const normalized = (filePath || '').trim().replace(/\\/g, '/')
  const invalid = !normalized ||
    normalized.includes('\0') ||
    normalized.startsWith('/') ||
    /^[A-Za-z]:\//.test(normalized) ||
    normalized.split('/').some((segment) => segment === '..')
  if (invalid) {
    throw new WorkspaceArtifactError('INVALID_PATH', t('chat.workspace.artifactInvalidPath'))
  }
  const relativePath = normalized.replace(/^\.\/+/, '')
  if (!relativePath || !ARTIFACT_EXTENSIONS.has(`.${relativePath.split('.').pop()?.toLowerCase()}`)) {
    throw new WorkspaceArtifactError('UNSUPPORTED_TYPE', t('chat.workspace.artifactUnsupportedType'))
  }
  return relativePath
}

/** 从工具结果 meta.artifacts 收窄出可点击产物，忽略历史会话中的不完整条目。 */
export function parseWorkspaceArtifacts(meta: unknown): WorkspaceArtifact[] {
  if (!meta || typeof meta !== 'object') return []
  const artifacts = (meta as Record<string, unknown>).artifacts
  if (!Array.isArray(artifacts)) return []

  const result: WorkspaceArtifact[] = []
  const seen = new Set<string>()
  for (const raw of artifacts) {
    if (!raw || typeof raw !== 'object') continue
    const item = raw as Record<string, unknown>
    if (typeof item.path !== 'string' || typeof item.name !== 'string') continue
    const bytes = Number(item.bytes)
    if (!Number.isFinite(bytes) || bytes < 0) continue
    try {
      const path = normalizeWorkspaceArtifactPath(item.path)
      if (seen.has(path)) continue
      seen.add(path)
      result.push({
        name: item.name,
        path,
        mediaType: typeof item.mediaType === 'string' ? item.mediaType : 'application/octet-stream',
        bytes,
        ...(typeof item.sha256 === 'string' ? { sha256: item.sha256 } : {}),
      })
    } catch {
      // 单条坏产物不应阻止同一工具结果里的其它文件展示。
    }
  }
  return result
}

export function formatWorkspaceArtifactSize(bytes: number): string {
  if (!Number.isFinite(bytes) || bytes <= 0) return '0 B'
  if (bytes < 1024) return `${Math.round(bytes)} B`
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`
  if (bytes < 1024 * 1024 * 1024) return `${(bytes / 1024 / 1024).toFixed(1)} MB`
  return `${(bytes / 1024 / 1024 / 1024).toFixed(1)} GB`
}

function electronArtifactError(code: string | undefined, fallback: string): WorkspaceArtifactError {
  const normalizedCode = code || 'OPEN_FAILED'
  const messageKey: Record<string, string> = {
    INVALID_PATH: 'chat.workspace.artifactInvalidPath',
    NOT_FOUND: 'chat.workspace.artifactNotFound',
    OUTSIDE_WORKSPACE: 'chat.workspace.artifactOutsideWorkspace',
    UNSUPPORTED_TYPE: 'chat.workspace.artifactUnsupportedType',
    OPEN_FAILED: 'chat.workspace.artifactOpenFailed',
  }
  const knownCode = Object.prototype.hasOwnProperty.call(messageKey, normalizedCode)
    ? normalizedCode as WorkspaceArtifactErrorCode
    : 'OPEN_FAILED'
  return new WorkspaceArtifactError(knownCode, t(messageKey[normalizedCode] || 'chat.workspace.artifactOpenFailed') || fallback)
}

/** Web 先用 HEAD 验证同一鉴权端点，再用带 download 响应头的链接交给浏览器。 */
async function openRemoteArtifact(
  sessionId: string,
  filePath: string,
  fileName: string,
  action: WorkspaceArtifactAction,
): Promise<void> {
  const checkUrl = apiService.getWorkspaceRawFileUrl(sessionId, filePath)
  let response: Response
  try {
    response = await fetch(checkUrl, { method: 'HEAD', credentials: 'include' })
  } catch {
    throw new WorkspaceArtifactError('NETWORK_ERROR', t('chat.workspace.artifactNetworkError'))
  }
  if (response.status === 404) {
    throw new WorkspaceArtifactError('NOT_FOUND', t('chat.workspace.artifactNotFound'))
  }
  if (response.status === 403 || response.status === 401) {
    throw new WorkspaceArtifactError('ACCESS_DENIED', t('chat.workspace.artifactAccessDenied'))
  }
  if (response.status === 413) {
    throw new WorkspaceArtifactError('TOO_LARGE', t('chat.workspace.artifactTooLarge'))
  }
  if (!response.ok) {
    throw new WorkspaceArtifactError('OPEN_FAILED', t('chat.workspace.artifactOpenFailed'))
  }

  const url = apiService.getWorkspaceRawFileUrl(sessionId, filePath, { download: action === 'download' })
  const link = document.createElement('a')
  link.href = url
  link.rel = 'noopener noreferrer'
  if (action === 'download') link.download = fileName
  else link.target = '_blank'
  document.body.appendChild(link)
  link.click()
  link.remove()
}

/** 打开或下载当前会话工作区内的清洗产物；失败时抛出可本地化的明确错误。 */
export async function openWorkspaceArtifact(
  sessionId: string,
  filePath: string,
  action: WorkspaceArtifactAction = 'open',
): Promise<void> {
  const normalizedPath = normalizeWorkspaceArtifactPath(filePath)
  if (!sessionId) {
    throw new WorkspaceArtifactError('MISSING_SESSION', t('chat.workspace.artifactMissingSession'))
  }

  if (typeof window !== 'undefined' && window.electronAPI?.openPath) {
    if (action === 'download') {
      throw new WorkspaceArtifactError('UNSUPPORTED_ACTION', t('chat.workspace.artifactDownloadLocalOnly'))
    }
    const workspacePath = await useWorkspaceTreeStore().ensureWorkspacePath(sessionId)
    if (!workspacePath) {
      throw new WorkspaceArtifactError('WORKSPACE_PATH', t('chat.workspace.workspacePathError'))
    }
    const result = await window.electronAPI.openPath(workspacePath, normalizedPath)
    if (!result.success) {
      throw electronArtifactError(result.code, result.error || t('chat.workspace.artifactOpenFailed'))
    }
    return
  }

  const fileName = normalizedPath.split('/').pop() || normalizedPath
  await openRemoteArtifact(sessionId, normalizedPath, fileName, action)
}

// ── 预览 API（统一入口） ──

/**
 * 预览工作区文件（打开文件预览标签）
 *
 * 直接通过 tabStore 操作：添加标签 + 选中 + 进入预览模式。
 * WorkspaceSidebar 的 watch 会自动加载文件内容。
 */
export async function previewFile(filePath: string): Promise<void> {
    const sessionStore = useSessionStore()
    if (!sessionStore.activeSessionId) return

    const layoutStore = useLayoutStore()
    const wasVisible = layoutStore.workspaceVisible
    layoutStore.workspaceVisible = true

    // 侧边栏从隐藏→可见时，WorkspaceSidebar 需要一个 tick 完成挂载并注册 watch
    if (!wasVisible) {
        await nextTick()
    }

    const tabStore = useTabStore()
    const name = filePath.replace(/\\/g, '/').split('/').pop() || filePath
    const ext = name.includes('.') ? name.substring(name.lastIndexOf('.')).toLowerCase() : ''

    // 打开到唯一的预览标签（复用已有预览标签，不新建/改动持久标签）
    tabStore.openFilePreview({ path: filePath, name, extension: ext, size: 0 })
}

/**
 * 预览 URL（在内置浏览器中打开）
 *
 * 创建浏览器窗口，setActive 后 tabStore 的 watch 自动同步标签。
 */
export async function previewUrl(url: string): Promise<void> {
    const isElectron = typeof window !== 'undefined' && window.electronAPI !== undefined
    if (!isElectron || !window.electronAPI?.createBrowserWindow) {
        window.open(url, '_blank', 'noopener,noreferrer')
        return
    }

    try {
        let sessionId: string | undefined
        try {
            const sessionStore = useSessionStore()
            sessionId = sessionStore.activeSessionId || undefined
        } catch {
            // store 未初始化时忽略
        }

        const result = await window.electronAPI!.createBrowserWindow(url, {
            sessionId,
            createdBy: sessionId,
        })

        if (result.success && result.window?.windowId) {
            const layoutStore = useLayoutStore()
            const wasVisible = layoutStore.workspaceVisible
            layoutStore.workspaceVisible = true

            // 侧边栏从隐藏→可见时，WorkspaceSidebar 需要一个 tick 完成挂载
            if (!wasVisible) {
                await nextTick()
            }

            const tabStore = useTabStore()
            tabStore.selectTab(`browser:${result.window.windowId}`)
        }
    } catch (error) {
        console.error('[workspacePreview] Failed to open URL:', error)
        window.electronAPI?.openExternal?.(url)
    }
}

/**
 * 打开链接（根据用户偏好自动选择方式）
 *
 * - internal: 内置浏览器预览
 * - external: 外部浏览器
 * - ask: 每次询问
 *
 * 非 http/https 链接始终通过外部浏览器打开。
 */
export async function openLink(url: string): Promise<void> {
    if (!url) return

    if (!isSafeUrl(url)) {
        openInExternalBrowser(url)
        return
    }

    const mode = getCachedMode()
    switch (mode) {
        case 'internal':
            await previewUrl(url)
            break
        case 'external':
            openInExternalBrowser(url)
            break
        case 'ask':
        default:
            await showLinkChoiceDialog(url)
            break
    }
}

/**
 * 智能预览：自动判断是文件路径还是 URL
 * - http(s):// → 内置浏览器
 * - 其他 → 工作区文件预览
 */
export function preview(target: string): void {
    if (/^https?:\/\//i.test(target)) {
        void previewUrl(target)
    } else {
        void previewFile(target)
    }
}
