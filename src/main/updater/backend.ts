/**
 * 两套更新后端：in-app（包装 electron-updater）与 manual（只查版本号），只把事件式 API 压成
 * check/download/install 三个方法，状态机在 engine.ts。
 */
import type { AppUpdater, ProgressInfo, UpdateCheckResult, UpdateInfo } from 'electron-updater'
import type { DownloadProgress, UpdateCandidate, UpdaterBackend } from './types'
import { app } from 'electron'
import { AppImageUpdater, CancellationToken, NsisUpdater } from 'electron-updater'
import { log } from '../logger'
import { isNewerVersion } from '../updater-version'
import { withRetry, withTimeout } from './errors'
import { fetchLatestManualRelease, fetchMirrorReleaseNotes, GITHUB_OWNER, GITHUB_REPO, MIRROR_BASE } from './sources'

/** 镜像单次检查超时：防止镜像挂起耗尽 20s 总预算 */
export const MIRROR_CHECK_TIMEOUT_MS = 5_000

type Feed = Parameters<AppUpdater['setFeedURL']>[0]

const FEED_MIRROR: Feed = { provider: 'generic', url: MIRROR_BASE } as Feed

const FEED_GITHUB: Feed = { provider: 'github', owner: GITHUB_OWNER, repo: GITHUB_REPO } as Feed

/**
 * 每次检查都新建实例：electron-updater 会缓存进行中的 checkForUpdates Promise（单飞），
 * 超时后旧 Promise 仍挂在原 feed 上；共用单例会导致切 GitHub 时拿回同一个旧 Promise，
 * 且迟到结果会污染下一次检查/下载状态。独立实例超时后直接丢弃即可。
 */
function createConfiguredUpdater(feed: Feed): AppUpdater {
  const updater: AppUpdater = process.platform === 'win32'
    ? new NsisUpdater()
    : new AppImageUpdater()
  // 下载与退出时安装都交给 engine，避免出现两条安装路径
  updater.autoDownload = false
  updater.autoInstallOnAppQuit = false
  updater.setFeedURL(feed)
  return updater
}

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

interface UpdaterHandle {
  version: string
  updater: AppUpdater
}

/** 应用内后端（有 app-update.yml 的安装包版：Windows 与 AppImage） */
export function createInAppBackend(): UpdaterBackend {
  /** 最近一次成功检查出候选版本的实例，用于下载/重试下载 */
  let checked: UpdaterHandle | null = null
  /** 已完成下载的实例，用于退出安装；保留给「ready 后重新检查同版本」场景 */
  let ready: UpdaterHandle | null = null

  async function checkInApp(signal?: AbortSignal): Promise<UpdateCandidate | null> {
    if (signal?.aborted)
      throw new Error('更新检查已取消')

    let source: UpdateCandidate['source'] = 'mirror'
    let handle: { updater: AppUpdater, result: UpdateCheckResult | null }

    const mirrorUpdater = createConfiguredUpdater(FEED_MIRROR)
    try {
      const result = await withTimeout(mirrorUpdater.checkForUpdates(), MIRROR_CHECK_TIMEOUT_MS, '镜像更新检查超时')
      handle = { updater: mirrorUpdater, result }
    }
    catch (error) {
      if (signal?.aborted)
        throw error
      log('[updater] 镜像检查失败，改用 GitHub：', errorText(error))
      source = 'github'
      // 每次重试也用独立实例：上一次若挂起未结束，不能复用它（单飞会拿回旧 Promise）
      handle = await withRetry(async () => {
        const updater = createConfiguredUpdater(FEED_GITHUB)
        return { updater, result: await updater.checkForUpdates() }
      }, { label: 'GitHub 更新检查', signal })
    }

    if (signal?.aborted)
      throw new Error('更新检查已取消')

    const result = handle.result
    if (!result || !result.isUpdateAvailable) {
      checked = null
      return null
    }

    const version = result.updateInfo?.version
    if (!version || !isNewerVersion(version, app.getVersion())) {
      checked = null
      return null
    }

    // latest.yml 通常无更新说明，用镜像清单补齐
    const releaseNotes = normalizeReleaseNotes(result.updateInfo?.releaseNotes)
      || (signal?.aborted ? '' : await fetchMirrorReleaseNotes(version, signal))

    if (signal?.aborted)
      throw new Error('更新检查已取消')

    checked = { version, updater: handle.updater }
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
    if (signal.aborted)
      throw new Error('下载已取消')

    const target = ready?.version === candidate.version
      ? ready
      : checked?.version === candidate.version
        ? checked
        : null
    if (!target)
      throw new Error('更新检查结果已失效，请重新检查更新')

    const updater = target.updater
    const cancellationToken = new CancellationToken()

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
      if (signal.aborted)
        throw new Error('下载已取消')
      ready = { version: candidate.version, updater }
    }
    finally {
      updater.off('download-progress', listener)
      signal.removeEventListener('abort', cancel)
    }
  }

  return {
    mode: 'in-app',
    check: checkInApp,
    download: downloadInApp,
    install: () => {
      if (!ready) {
        log('[updater] 没有已下载完成的更新包，忽略安装')
        return
      }
      // isSilent：Windows 静默安装；isForceRunAfter：装完自动拉起新版
      ready.updater.quitAndInstall(true, true)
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
