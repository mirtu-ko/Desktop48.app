/**
 * 全站直播状态共享 store（模块级单例）。Lives 与 Rooms 都要「当前有哪些人在播」，
 * 这里统一负责分页拉取、180s 轮询、并发去重与新鲜度判断，避免两页各自轮询重复请求 getLiveList。
 * Rooms 用它匹配房间 LIVE 状态与分享消息的直播/回放选路；Lives 列表与空态检测也读它（一次拉全量，最多 10 页）。
 * 轮询按「最近一次实际刷新完成时刻」重排：任何来源触发的刷新（手动/自动/页面恢复）都会把下一次自动刷新延后 180s。
 */
import type { PocketLiveAlert } from '@preload/ipc-contract'
import type { LiveListItem } from '@renderer/services/api-types'
import type { RequestOptions } from '@renderer/services/apis'
import Apis from '@renderer/services/apis'
import { debugLog } from '@renderer/utils/debug'
import Tools from '@renderer/utils/tools'
import { computed, ref } from 'vue'

/** 轮询/新鲜期间隔：每次实际刷新落定后，至少间隔 180s 才会自动刷新 */
export const LIVE_STATUS_POLL_MS = 180_000
/** 分页上限：防接口异常时无限翻页 */
const MAX_LIVE_PAGES = 10

const liveItems = ref<LiveListItem[]>([])
const loaded = ref(false)
const refreshing = ref(false)
const lastFetchedAt = ref(0)

/**
 * 本会话内被判定下架（直播不存在/已下播）的 liveId。服务端列表或缓存里可能仍短暂留有该场，
 * 必须同步摘掉并在后续拉取结果中持续过滤，否则空态轮询会拿旧条目把列表重刷回来。
 * liveId 不会复用，因此本会话内永久过滤即可。
 */
const removedLiveIds = new Set<string>()

/** 进行中的全量刷新：并发调用共用；inflightSilent 用于前台显式刷新失败时兜底补拉。 */
let inflight: Promise<LiveListItem[]> | null = null
let inflightSilent = true
/** 轮询消费者引用计数：没人需要时停定时器 */
let pollConsumers = 0
let pollTimer: ReturnType<typeof setTimeout> | null = null
/** 最近一次实际刷新尝试（含失败）完成时刻：自动轮询据此延后 LIVE_STATUS_POLL_MS */
let lastRefreshAt = 0

/** userId → 当前直播；用于 Rooms 按成员匹配。 */
const liveByUserId = computed(() => {
  const map = new Map<number, LiveListItem>()
  for (const item of liveItems.value) {
    const userId = Tools.normalizeUserId(item.userInfo?.userId)
    if (Number.isFinite(userId) && !map.has(userId))
      map.set(userId, item)
  }
  return map
})

/** 当前直播 liveId 集合；null = 尚未成功加载过。 */
const liveIdSet = computed<Set<string> | null>(() => {
  if (!loaded.value)
    return null
  return new Set(liveItems.value.map(item => String(item.liveId)))
})

// 后台只确认首页，不覆盖全量缓存，不续订轮询。完整刷新也可以复用正在确认的首页。
let hintPage: ReturnType<typeof Apis.lives> | undefined
let hintRequests: number[] = []
let alertSession = 0
let inflightSession = 0
let cachedSession = 0

/** 换号后公开列表仍可用于展示。提醒只认本次登录发起的查询，后台请求限额跨账号累计。 */
export function resetLiveHintSession(): void {
  alertSession++
  hintPage = undefined
}

export function canReportLiveStatus(): boolean {
  return cachedSession === alertSession
}

function nextHintRequestAt(now: number): number {
  hintRequests = hintRequests.filter(time => now - time < 3600_000)
  return Math.max(
    now,
    hintRequests.length ? hintRequests[hintRequests.length - 1] + 60_000 : 0,
    hintRequests.length >= 6 ? hintRequests[0] + 3600_000 : 0,
  )
}

/** 仅限流或复用在途旧快照时，告知调用方未命中的线索最早何时能发起自己的请求。 */
export async function confirmLiveHints(hints: Map<string, number>, defer?: (at: number) => void): Promise<LiveListItem[]> {
  const session = alertSession
  const matches = (item: LiveListItem) => hints.get(String(item.liveId)) === Number(item.userInfo?.userId)
    && !removedLiveIds.has(String(item.liveId)) && Number(item.liveMode ?? 0) === 0
  const now = Date.now()
  if (inflight && inflightSession === session) {
    defer?.(nextHintRequestAt(now))
    const items = await inflight
    return session === alertSession ? items.filter(matches) : []
  }
  const cached = canReportLiveStatus() && now - lastFetchedAt.value < LIVE_STATUS_POLL_MS ? liveItems.value.filter(matches) : []
  if (cached.length === [...hints.keys()].filter(id => !removedLiveIds.has(id)).length)
    return cached
  const nextAt = nextHintRequestAt(now)
  if (hintPage || nextAt > now) {
    defer?.(nextAt)
    if (!hintPage)
      return cached
  }
  else {
    hintRequests.push(now)
    hintPage = Apis.lives('0', { silent: true, retries: 0 }).finally(() => {
      if (session === alertSession)
        hintPage = undefined
    })
  }
  const { liveList } = await hintPage
  if (session !== alertSession)
    return []
  const results = new Map(cached.map(item => [String(item.liveId), item]))
  for (const item of liveList ?? []) {
    if (matches(item))
      results.set(String(item.liveId), item)
  }
  return [...results.values()]
}

/** 点击历史通知时单独查在播列表，避免读到 180 秒缓存或因点击再次触发开播提醒。 */
export async function resolveAlertLive(original: PocketLiveAlert): Promise<PocketLiveAlert> {
  let latest = original
  let timer: ReturnType<typeof setTimeout> | undefined
  try {
    const items = await Promise.race([
      inflight ?? fetchAllLiveItems({ silent: true, retries: 0 }),
      new Promise<LiveListItem[]>((resolve) => {
        timer = setTimeout(resolve, 2000, [])
      }),
    ])
    for (const item of items) {
      const liveId = String(item.liveId)
      const startTime = Number(item.ctime)
      if (Number(item.userInfo?.userId) !== original.userId || Number(item.liveMode ?? 0) !== 0
        || !/^[1-9]\d{0,23}$/.test(liveId) || removedLiveIds.has(liveId)) {
        continue
      }
      // 跨重启的通知链接不带直播标题，原场次仍在播时从这次查询补齐。
      if (liveId === original.liveId) {
        if (latest === original && !original.title && item.title?.trim())
          latest = { ...original, title: item.title.trim() }
        continue
      }
      if (!Number.isFinite(startTime) || startTime <= latest.startTime || startTime > Date.now() + 10_000)
        continue
      latest = { userId: original.userId, liveId, startTime, title: item.title?.trim(), liveType: Number(item.liveType) || 1 }
    }
  }
  catch (error) {
    debugLog('room-alerts', '查询最新直播失败，打开通知原场次', error)
  }
  finally {
    clearTimeout(timer)
  }
  return latest
}

/** 拉取全站直播并分页去重。 */
async function fetchAllLiveItems(options: RequestOptions): Promise<LiveListItem[]> {
  const items: LiveListItem[] = []
  let next = '0'
  for (let page = 0; page < MAX_LIVE_PAGES; page++) {
    const content = page === 0 && hintPage
      ? await hintPage.catch(() => Apis.lives(next, options))
      : await Apis.lives(next, options)
    items.push(...(content.liveList || []))
    if (!content.next || content.next === '0' || !(content.liveList || []).length)
      break
    next = content.next
  }

  const unique = new Map<string, LiveListItem>()
  for (const item of items) {
    if (item.liveId && !unique.has(item.liveId))
      unique.set(item.liveId, item)
  }
  return [...unique.values()]
}

/**
 * 刷新共享直播状态。force=true 用于手动刷新或到点自动轮询；否则在 180s 新鲜期内直接复用缓存。
 * silent 默认 true（后台轮询不弹窗）；前景列表显式加载/手动刷新可传 false。
 * 每次实际发出并落定的刷新都会重置自动轮询计时（成功或失败都从完成时刻顺延 180s）。
 */
async function refreshLiveStatus(force = false, options?: { silent?: boolean }): Promise<LiveListItem[]> {
  if (!force && loaded.value && Date.now() - lastFetchedAt.value < LIVE_STATUS_POLL_MS)
    return liveItems.value

  const silent = options?.silent ?? true
  if (inflight) {
    if (!silent && inflightSilent) {
      try {
        return await inflight
      }
      catch {
        // 静默请求失败时，前台显式刷新补发一次非静默请求以弹出提示
      }
    }
    else {
      return inflight
    }
  }

  const session = alertSession
  inflightSession = session
  refreshing.value = true
  inflightSilent = silent
  inflight = (async () => {
    try {
      const fetched = await fetchAllLiveItems({ silent })
      // 请求发出后才收到下架广播时，回包仍可能带着那一场：按最新 removedLiveIds 再过滤
      const items = fetched.filter(item => !removedLiveIds.has(String(item.liveId)))
      cachedSession = session
      liveItems.value = items
      loaded.value = true
      lastFetchedAt.value = Date.now()
      debugLog('live-status', `刷新完成：${items.length} 个直播`)
      return items
    }
    finally {
      refreshing.value = false
      lastRefreshAt = Date.now()
      schedulePollTimer()
    }
  })()

  try {
    return await inflight
  }
  finally {
    inflight = null
  }
}

/** 页面进入或恢复时使用：优先复用新鲜缓存。 */
function ensureLiveStatusFresh(): Promise<LiveListItem[]> {
  return refreshLiveStatus(false)
}

/**
 * 播放器链判定某场直播已不可用：立即从共享状态摘掉。同步更新很关键——空态轮询在列表摘空后马上读
 * liveItems，若留着旧条目会立刻触发 handleLiveFound → 列表重刷，把刚摘掉的直播又拉回来。
 */
function removeLive(liveId: string): void {
  const removed = String(liveId)
  removedLiveIds.add(removed)
  liveItems.value = liveItems.value.filter(item => String(item.liveId) !== removed)
}

function stopPollTimer(): void {
  if (!pollTimer)
    return
  clearTimeout(pollTimer)
  pollTimer = null
}

/**
 * 按最近一次实际刷新完成时刻重排下一次自动刷新：
 * 任何来源的实际刷新落定都会把下一次自动刷新顺延 LIVE_STATUS_POLL_MS；无消费者时不启动。
 */
function schedulePollTimer(): void {
  stopPollTimer()
  if (pollConsumers === 0)
    return
  const elapsed = lastRefreshAt ? Date.now() - lastRefreshAt : 0
  const delay = lastRefreshAt ? Math.max(0, LIVE_STATUS_POLL_MS - elapsed) : LIVE_STATUS_POLL_MS
  pollTimer = setTimeout(() => {
    pollTimer = null
    // 用 force 发起：到点即真实刷新，避免时钟回拨/定时器提前触发时命中缓存直接返回、导致定时器断档
    void refreshLiveStatus(true).catch(error => debugLog('live-status', '轮询失败', error))
  }, delay)
}

/**
 * 订阅共享轮询；返回释放函数。第一个消费者会立即检查一次新鲜度并按最近刷新重排 180s 定时器，
 * 最后一个释放时停止。
 */
function acquireLiveStatusPolling(): () => void {
  pollConsumers++
  if (pollConsumers === 1) {
    schedulePollTimer()
    void ensureLiveStatusFresh().catch(error => debugLog('live-status', '首次刷新失败', error))
  }

  let released = false
  return () => {
    if (released)
      return
    released = true
    pollConsumers = Math.max(0, pollConsumers - 1)
    if (pollConsumers === 0)
      stopPollTimer()
  }
}

export function useLiveStatusStore() {
  return {
    liveItems,
    liveByUserId,
    liveIdSet,
    loaded,
    refreshing,
    lastFetchedAt,
    refreshLiveStatus,
    ensureLiveStatusFresh,
    removeLive,
    acquireLiveStatusPolling,
  }
}
