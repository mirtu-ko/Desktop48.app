import type { BilibiliFollowedRoom } from '@common/bilibili-rooms'
import type { LiveListItem, LiveListItemView, OpenLive } from '@renderer/services/api-types'
import { useActiveFollows } from '@renderer/composables/use-pocket-follow'
import Apis from '@renderer/services/apis'
import { LIVE_STATUS_POLL_MS, useLiveStatusStore } from '@renderer/stores/live-status'
import { useBlockedMembersStore } from '@renderer/stores/member-flags'
import { debugLog } from '@renderer/utils/debug'
import Tools from '@renderer/utils/tools'
import { useIntervalFn } from '@vueuse/core'
import dayjs from 'dayjs'
import { computed, onActivated, onDeactivated, onMounted, onUnmounted, ref, watch } from 'vue'
import { useBilibiliAccess } from './use-bilibili-access'
import { enrichLiveItem } from './use-paged-live-list'
import { isTodayShow, pickOngoingShows } from './use-show-actions'

const MAX_PREVIEW_SHOWS = 4

const MAX_PREVIEW_PLAYBACKS = 5

/** 空态里的 B 站关注直播只作预览：最多露出几条，其余走「查看全部」进 Bilibili 子页 */
const MAX_PREVIEW_BILIBILI_ROOMS = 5

const MAX_FOLLOWED_PLAYBACK_PAGES = 5

export interface UseLiveIdleOptions {
  /** 列表是否处于空态（已加载完且无数据）：只有空态才需要轮询与公演预告 */
  isEmpty: () => boolean
  /** 轮询发现新直播时回调：由页面刷新列表接管展示 */
  onLiveFound: () => void
  /** 除空态外是否也需要 B 站关注直播（直播页列表态在播较少时伴随展示） */
  wantBilibiliRooms?: () => boolean
}

/**
 * 直播页空态：静默轮询开播 + 公演/回放预告；仅页面可见且空态时运行，由 keep-alive 生命周期启停。
 * B 站关注直播预览在空态与「列表态在播较少」时共用同一份加载/校验逻辑。
 */
export function useLiveIdle({ isEmpty, onLiveFound, wantBilibiliRooms }: UseLiveIdleOptions) {
  const { followedMembers, ensureFollowedLoaded, isFollowed } = useActiveFollows()
  const { ensureBlockedLoaded, isBlocked } = useBlockedMembersStore()
  const { liveItems, lastFetchedAt, refreshLiveStatus, acquireLiveStatusPolling } = useLiveStatusStore()
  const { bilibiliEnabled, refreshBilibiliAccess } = useBilibiliAccess()

  /** 首轮加载完成标记：防加载中闪现「暂无公演」 */
  const shows = ref<OpenLive[]>([])
  const showsLoaded = ref(false)

  const playbacks = ref<LiveListItemView[]>([])

  /**
   * 顺带展示的 B 站关注直播（只含正在开播的房间）。
   * 只在「页面可见 + 空态 / 列表态在播较少」期间拉取；Cookie 无效或拉取失败时为空，不展示分区。
   */
  const bilibiliRooms = ref<BilibiliFollowedRoom[]>([])
  let bilibiliRequestSeq = 0
  let lastBilibiliLoadAt = 0

  /** 回放来源：决定标题文案 */
  const playbackSource = ref<'followed' | 'latest'>('latest')

  const pageActive = ref(false)

  const waitingSince = ref(0)
  const lastCheckAt = ref(0)
  const clock = ref(Date.now())

  let releaseLiveStatusPolling: (() => void) | null = null

  const lastCheckText = computed(() => (lastCheckAt.value ? dayjs(lastCheckAt.value).format('HH:mm') : '—'))

  /** 不足 1 分钟统一说「刚刚开始等待」，免得盯着计数器变成看秒表 */
  const waitedText = computed(() => {
    if (!waitingSince.value)
      return '刚刚开始等待'
    const minutes = Math.floor((clock.value - waitingSince.value) / 60_000)
    return minutes >= 1 ? `已等待 ${minutes} 分钟` : '刚刚开始等待'
  })

  /** 今日开演的公演：有则优先展示，否则退回全部排期 */
  const todayShows = computed(() => shows.value.filter(show => isTodayShow(show)))

  const previewShows = computed(() => (todayShows.value.length ? todayShows.value : shows.value).slice(0, MAX_PREVIEW_SHOWS))

  const previewTitle = computed(() => (todayShows.value.length ? `今晚公演 · ${todayShows.value.length} 场` : '近期公演'))

  const hasShows = computed(() => previewShows.value.length > 0)

  const playbacksTitle = computed(() => (playbackSource.value === 'followed' ? '看看回放 · 你关注的成员' : '看看回放'))

  const hasPlaybacks = computed(() => playbacks.value.length > 0)

  /** 空态预览条数；标题计数用全量（与公演预告的 previewShows / shows 同口径） */
  const previewBilibiliRooms = computed(() => bilibiliRooms.value.slice(0, MAX_PREVIEW_BILIBILI_ROOMS))

  const hasBilibiliRooms = computed(() => bilibiliRooms.value.length > 0)

  /** 正在进行的公演；与空态共用同一份排期缓存 */
  const ongoingShows = computed(() => pickOngoingShows(shows.value))

  let lastShowsFetchedAt = 0
  let showsRequestSeq = 0

  /** 拉取公演排期：复用 LIVE_STATUS_POLL_MS 新鲜期，序号防覆盖；失败静默 */
  async function loadShows(force = false): Promise<void> {
    if (!force && lastShowsFetchedAt && Date.now() - lastShowsFetchedAt < LIVE_STATUS_POLL_MS)
      return
    const seq = ++showsRequestSeq
    try {
      const content = await Apis.openLives(0, '0', false, { silent: true })
      if (seq !== showsRequestSeq)
        return
      shows.value = [...(content.liveList || [])]
        .sort((a, b) => Number.parseInt(a.stime) - Number.parseInt(b.stime))
        .map(show => ({
          ...show,
          coverPath: show.coverPath ? Tools.sourceUrl(show.coverPath) : show.coverPath,
        }))
      lastShowsFetchedAt = Date.now()
      debugLog('list', `空态预告：公演 ${shows.value.length} 场（今日 ${todayShows.value.length} 场，进行中 ${ongoingShows.value.length} 场）`)
    }
    catch (e: any) {
      if (seq !== showsRequestSeq)
        return
      if (!showsLoaded.value)
        shows.value = []
      debugLog('list', `空态预告：公演排期拉取失败（静默忽略）: ${e?.message || e}`)
    }
    finally {
      if (seq === showsRequestSeq)
        showsLoaded.value = true
    }
  }

  /** 公演在播放窗内下播/下架时，同步从本地排期缓存移除 */
  function removeShow(liveId: string): void {
    if (!shows.value.length)
      return
    const next = shows.value.filter(show => show.liveId !== liveId)
    if (next.length !== shows.value.length)
      shows.value = next
  }

  /**
   * 逐页扫描全站回放，筛出关注成员的。
   * 每页过滤后累计，拿满预览条数或扫满 5 页即停。
   */
  async function fetchFollowedPlaybacks(): Promise<LiveListItem[]> {
    if (followedMembers.value.length === 0)
      return []

    await ensureBlockedLoaded()
    const picked: LiveListItem[] = []
    const seen = new Set<string>()
    let next = '0'

    for (let page = 0; page < MAX_FOLLOWED_PLAYBACK_PAGES && picked.length < MAX_PREVIEW_PLAYBACKS; page += 1) {
      const content = await Apis.playbackList({
        next,
        userId: '0',
        teamId: '0',
        groupId: '0',
      }, { silent: true }).catch((e: any) => {
        debugLog('list', `空态回放：关注成员扫描第 ${page + 1} 页失败（静默停止）: ${e?.message || e}`)
        return null
      })
      if (!content)
        break

      const items = content.liveList ?? []
      for (const item of items) {
        if (picked.length >= MAX_PREVIEW_PLAYBACKS)
          break
        if (seen.has(item.liveId) || isBlocked(item.userInfo?.userId) || !isFollowed(item.userInfo?.userId))
          continue
        seen.add(item.liveId)
        picked.push(item)
      }

      if (!items.length || !content.next || content.next === '0' || content.next === next)
        break
      next = content.next
    }

    return picked
  }

  /** 全站最新回放：关注成员没有可看的回放时兜底；失败静默降级 */
  async function fetchLatestPlaybacks(): Promise<LiveListItem[]> {
    const page = await Apis.playbackList({ next: '0', userId: '0', teamId: '0', groupId: '0' }, { silent: true })
    return page.liveList ?? []
  }

  async function pickRecentPlaybacks(raw: LiveListItem[]): Promise<LiveListItemView[]> {
    await ensureBlockedLoaded()
    const seen = new Set<string>()
    const picked = raw
      .filter(item => !isBlocked(item.userInfo?.userId))
      .filter((item) => {
        if (seen.has(item.liveId))
          return false
        seen.add(item.liveId)
        return true
      })
      .sort((a, b) => Number.parseInt(b.ctime) - Number.parseInt(a.ctime))
      .slice(0, MAX_PREVIEW_PLAYBACKS)
    return await Promise.all(picked.map(item => enrichLiveItem(item, 'fallback')))
  }

  async function loadPlaybacks(): Promise<void> {
    try {
      // 关注名单必须先就位：还在请求中时会被误判成「没有关注成员」，直接跳去全站最新
      await ensureFollowedLoaded()
      let raw = await fetchFollowedPlaybacks()
      let source: 'followed' | 'latest' = 'followed'
      if (raw.length === 0) {
        raw = await fetchLatestPlaybacks()
        source = 'latest'
      }
      debugLog('list', `空态回放：拉取 ${source}`, raw)
      playbacks.value = await pickRecentPlaybacks(raw)
      playbackSource.value = source
      debugLog('list', `空态回放：来源=${source}，展示 ${playbacks.value.length} 条（候选 ${raw.length} 条）`)
    }
    catch (e: any) {
      playbacks.value = []
      debugLog('list', `空态回放拉取失败（静默忽略）: ${e?.message || e}`)
    }
  }

  /**
   * 拉取 B 站关注直播（空态 / 列表态在播较少时的附加内容）：
   * - 先校验 Cookie，未配置 / 失效时清空房间且不请求关注接口；
   * - 失败静默：等待位 / 列表都不摆错误态，完整列表 / 错误提示 / 重试都在 Bilibili 子页；
   * - 请求序号：stopBilibiliRooms 递增序号，离开条件 / 页面后在途回包直接丢弃，不写回过期房间。
   */
  async function loadBilibiliRooms(force = false): Promise<void> {
    const seq = ++bilibiliRequestSeq
    lastBilibiliLoadAt = Date.now()
    try {
      await refreshBilibiliAccess()
      if (seq !== bilibiliRequestSeq)
        return
      if (!bilibiliEnabled.value) {
        bilibiliRooms.value = []
        return
      }
      const rooms = await window.mainAPI.getBilibiliFollowedLiveRooms(force)
      if (seq !== bilibiliRequestSeq)
        return
      bilibiliRooms.value = rooms
      debugLog('list', `B 站关注直播：${rooms.length} 个正在直播`)
    }
    catch (e: any) {
      if (seq !== bilibiliRequestSeq)
        return
      bilibiliRooms.value = []
      debugLog('list', `B 站关注直播拉取失败（静默忽略）: ${e?.message || e}`)
    }
  }

  function handleLiveFound(): void {
    debugLog('list', '空态轮询：检测到新直播 → 交回列表刷新')
    stopPolling()
    waitingSince.value = 0
    onLiveFound()
  }

  /** 是否有未被屏蔽的在播直播（防全站仅有被屏蔽主播时反复唤醒列表） */
  function hasVisibleLive(items: LiveListItem[]): boolean {
    return items.some(item => !isBlocked(item.userInfo?.userId))
  }

  /** 检查一次共享直播状态：有未被屏蔽的直播才交回列表，否则仅刷新「上次检查」 */
  async function checkLiveOnce(): Promise<void> {
    lastCheckAt.value = Date.now()
    clock.value = lastCheckAt.value
    try {
      await ensureBlockedLoaded()
      const items = await refreshLiveStatus()
      if (releaseLiveStatusPolling && pageActive.value && isEmpty() && hasVisibleLive(items))
        handleLiveFound()
    }
    catch (e: any) {
      debugLog('list', `空态轮询失败（静默忽略）: ${e?.message || e}`)
    }
  }

  // 灵动岛时钟：每 30 秒推进「已等待 N 分钟」，避免文案冻结
  const { pause: pauseClock, resume: resumeClock } = useIntervalFn(() => {
    clock.value = Date.now()
  }, 30_000, { immediate: false })

  // B 站关注直播刷新节拍：空态 / 列表态在播较少时都生效；沿用 120 秒新鲜期，
  // 主进程对关注列表有 60 秒缓存与 15 秒强制刷新冷却，未过期 / 冷却中会直接回缓存
  const { pause: pauseBilibiliRefresh, resume: resumeBilibiliRefresh } = useIntervalFn(() => {
    if (Date.now() - lastBilibiliLoadAt >= LIVE_STATUS_POLL_MS)
      void loadBilibiliRooms()
  }, 30_000, { immediate: false })

  function startPolling(): void {
    if (releaseLiveStatusPolling)
      return
    // 离开页面再回来沿用原等待周期；只有发现直播后重置，下一轮空态才重新计时
    if (!waitingSince.value) {
      waitingSince.value = Date.now()
      lastCheckAt.value = waitingSince.value
    }
    clock.value = Date.now()
    resumeClock()
    releaseLiveStatusPolling = acquireLiveStatusPolling()
    void checkLiveOnce()
    void loadShows()
    void loadPlaybacks()
  }

  function stopPolling(): void {
    pauseClock()
    releaseLiveStatusPolling?.()
    releaseLiveStatusPolling = null
  }

  function stopBilibiliRooms(): void {
    pauseBilibiliRefresh()
    // 离开条件 / 页面：作废在途请求并清掉旧房间，回来时重新校验 Cookie 再拉
    bilibiliRequestSeq += 1
    bilibiliRooms.value = []
  }

  const needBilibiliRooms = computed(() =>
    pageActive.value && (isEmpty() || Boolean(wantBilibiliRooms?.())))

  // 空态与「列表态在播较少」共用同一份 B 站关注直播状态
  watch(
    needBilibiliRooms,
    (shouldLoad) => {
      if (!shouldLoad) {
        stopBilibiliRooms()
        return
      }
      resumeBilibiliRefresh()
      void loadBilibiliRooms()
    },
    { immediate: true },
  )

  // 同步共享 store 120s 轮询的最近检查时刻（即便本轮仍无直播，灵动岛的「上次检查」也跟着更新）
  watch(lastFetchedAt, (at) => {
    if (!pageActive.value || !isEmpty() || !at)
      return
    lastCheckAt.value = at
    clock.value = Math.max(clock.value, at)
  })

  // 共享轮询发现有效开播后立即交回列表；以 releaseLiveStatusPolling 防双重唤醒
  watch(liveItems, async (items) => {
    if (!releaseLiveStatusPolling || !pageActive.value || !items.length || !isEmpty())
      return
    await ensureBlockedLoaded()
    if (!releaseLiveStatusPolling || !pageActive.value || !isEmpty() || !hasVisibleLive(items))
      return
    lastCheckAt.value = Date.now()
    clock.value = lastCheckAt.value
    handleLiveFound()
  })

  // 「可见 + 空态」才轮询：任一条件变化都重新判定
  watch(
    () => pageActive.value && isEmpty(),
    (shouldPoll) => {
      if (shouldPoll)
        startPolling()
      else
        stopPolling()
    },
    { immediate: true },
  )

  /** 页面可见：离开后回来若仍在等待则立即补查一次（不必等下一个 120s 节拍） */
  function activate(): void {
    const wasActive = pageActive.value
    pageActive.value = true
    if (!wasActive && waitingSince.value > 0 && isEmpty())
      void checkLiveOnce()
  }

  function deactivate(): void {
    pageActive.value = false
  }

  // keep-alive 页面不会 unmount，需同时兼容普通挂载与激活/停用。
  onMounted(activate)
  onActivated(activate)
  onDeactivated(deactivate)
  onUnmounted(deactivate)

  return {
    shows: previewShows,
    showsTitle: previewTitle,
    showsLoaded,
    hasShows,
    ongoingShows,
    refreshShows: loadShows,
    removeShow,
    playbacks,
    playbacksTitle,
    hasPlaybacks,
    previewBilibiliRooms,
    bilibiliRoomCount: computed(() => bilibiliRooms.value.length),
    hasBilibiliRooms,
    refreshBilibiliRooms: loadBilibiliRooms,
    lastCheckText,
    waitedText,
  }
}

export default useLiveIdle
