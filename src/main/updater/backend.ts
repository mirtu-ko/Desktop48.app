/**
 * 两套更新后端：in-app（包装 electron-updater）与 manual（只查版本号），只把事件式 API 压成
 * check/download/install 三个方法，状态机在 engine.ts。
 */
import type { ProgressInfo, UpdateCheckResult, UpdateInfo } from 'electron-updater'
import type { DownloadProgress, UpdateCandidate, UpdaterBackend } from './types'
import { app } from 'electron'
import electronUpdater, { CancellationToken } from 'electron-updater'
import { log } from '../logger'
import { isNewerVersion } from '../updater-version'
import { withRetry, withTimeout } from './errors'
import { fetchLatestManualRelease, fetchMirrorReleaseNotes, GITHUB_OWNER, GITHUB_REPO, MIRROR_BASE } from './sources'

/** 镜像单次检查超时：防止镜像挂起耗尽 20s 总预算 */
export const MIRROR_CHECK_TIMEOUT_MS = 5_000

/** electron-updater 是 CJS 包，运行时再取 autoUpdater */
function getAutoUpdater() {
  return electronUpdater.autoUpdater
}

type Feed = Parameters<ReturnType<typeof getAutoUpdater>['setFeedURL']>[0]

const FEED_MIRROR: Feed = { provider: 'generic', url: MIRROR_BASE } as Feed

const FEED_GITHUB: Feed = { provider: 'github', owner: GITHUB_OWNER, repo: GITHUB_REPO } as Feed

/** releaseNotes 可能是字符串，也可能是按版本分段的数组 */
function normalizeReleaseNotes(notes: UpdateInfo['releaseNotes']): string {
  if (!notes)
    return ''
  if (typeof notes === 'string')
    return notes
  return notes
    .map(note => (note.version ? `${note.version}\n${note.note ?? ''}` : note.note ?? ''))
    .join('\n')
    .trim()
}

function errorText(error: unknown): string {
  return error instanceof Error ? error.message : String(error)
}

/**
 * 检查：镜像一次（独立超时）→ 失败整体切 GitHub 并退避重试。镜像挂了基本是持续性的，原地重试
 * 只是白等，重试预算全留给 GitHub。
 */
async function checkInApp(signal?: AbortSignal): Promise<UpdateCandidate | null> {
  if (signal?.aborted)
    throw new Error('更新检查已取消')

  const updater = getAutoUpdater()
  let source: UpdateCandidate['source'] = 'mirror'
  let result: UpdateCheckResult | null

  updater.setFeedURL(FEED_MIRROR)
  try {
    result = await withTimeout(updater.checkForUpdates(), MIRROR_CHECK_TIMEOUT_MS, '镜像更新检查超时')
  }
  catch (error) {
    if (signal?.aborted)
      throw error
    log('[updater] 镜像检查失败，改用 GitHub：', errorText(error))
    source = 'github'
    updater.setFeedURL(FEED_GITHUB)
    result = await withRetry(() => updater.checkForUpdates(), { label: 'GitHub 更新检查', signal })
  }

  const version = result?.updateInfo?.version
  if (!version || !isNewerVersion(version, app.getVersion()))
    return null

  // latest.yml 通常无更新说明，用镜像清单补齐
  const releaseNotes = normalizeReleaseNotes(result?.updateInfo?.releaseNotes)
    || (signal?.aborted ? '' : await fetchMirrorReleaseNotes(version, signal))

  return {
    version,
    releaseNotes,
    delivery: 'in-app',
    source,
  }
}

/** 进度事件转给 onProgress，取消靠 AbortSignal → CancellationToken */
async function downloadInApp(
  candidate: UpdateCandidate,
  onProgress: (progress: DownloadProgress) => void,
  signal: AbortSignal,
): Promise<void> {
  const updater = getAutoUpdater()
  const cancellationToken = new CancellationToken()

  if (signal.aborted)
    throw new Error('下载已取消')

  const cancel = () => cancellationToken.cancel()
  signal.addEventListener('abort', cancel, { once: true })

  const listener = (info: ProgressInfo) => {
    onProgress({
      percent: info.percent,
      bytesPerSecond: info.bytesPerSecond,
      transferred: info.transferred,
      total: info.total,
    })
  }
  updater.on('download-progress', listener)

  try {
    log(`[updater] 开始下载 v${candidate.version}（来源 ${candidate.source}）`)
    await updater.downloadUpdate(cancellationToken)
  }
  finally {
    updater.off('download-progress', listener)
    signal.removeEventListener('abort', cancel)
  }
}

/** 应用内后端（有 app-update.yml 的安装包版：Windows 与 AppImage） */
export function createInAppBackend(): UpdaterBackend {
  const updater = getAutoUpdater()
  // 下载与退出时安装都交给 engine，避免出现两条安装路径
  updater.autoDownload = false
  updater.autoInstallOnAppQuit = false

  return {
    mode: 'in-app',
    check: checkInApp,
    download: downloadInApp,
    install: () => {
      // isSilent：Windows 静默安装；isForceRunAfter：装完自动拉起新版
      updater.quitAndInstall(true, true)
    },
  }
}

export function createManualBackend(): UpdaterBackend {
  return {
    mode: 'manual',
    async check(signal?: AbortSignal) {
      const release = await fetchLatestManualRelease(signal)
      if (!isNewerVersion(release.version, app.getVersion()))
        return null
      return { ...release, delivery: 'manual' }
    },
  }
}
