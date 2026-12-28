import type { BilibiliFollowedRoom } from '@common/bilibili-rooms'
import type { OpenLive } from '@renderer/services/api-types'
import { useBilibiliAccess } from '@renderer/composables/use-bilibili-access'
import { isTodayShow, pickOngoingShows } from '@renderer/composables/use-show-actions'
import Apis from '@renderer/services/apis'
import { LIVE_STATUS_POLL_MS } from '@renderer/stores/live-status'
import { debugLog } from '@renderer/utils/debug'
import Tools from '@renderer/utils/tools'
import { useIntervalFn } from '@vueuse/core'
import { computed, ref, watch } from 'vue'

const MAX_PREVIEW_SHOWS = 4

/** 空态里的 B 站关注直播只作预览：最多露出几条，其余走「查看全部」进 Bilibili 子页 */
const MAX_PREVIEW_BILIBILI_ROOMS = 5

export interface UseLiveCompanionFeedsOptions {
  /** 当前页面是否可见（keep-alive 激活中） */
  pageActive: () => boolean
  /** 当前是否需要拉取 B 站关注直播预览（空态或列表态在播较少） */
  wantBilibiliRooms: () => boolean
}

/**
 * 直播页伴随数据源：公演排期缓存与 B 站关注直播预览。
 * 服务于「空态等待位」与「列表态在播较少（<10）」两个场景。
 */
export function useLiveCompanionFeeds({ pageActive, wantBilibiliRooms }: UseLiveCompanionFeedsOptions) {
  const { bilibiliEnabled, refreshBilibiliAccess } = useBilibiliAccess()

  /** 首轮加载完成标记：防加载中闪现「暂无公演」 */
  const shows = ref<OpenLive[]>([])
  const showsLoaded = ref(false)

  /**
   * 顺带展示的 B 站关注直播（只含正在开播的房间）。
   * 只在「页面可见 + 空态 / 列表态在播较少」期间拉取；Cookie 无效或拉取失败时为空，不展示分区。
   */
  const bilibiliRooms = ref<BilibiliFollowedRoom[]>([])
  let bilibiliRequestSeq = 0
  let lastBilibiliLoadAt = 0

  /** 今日开演的公演：有则优先展示，否则退回全部排期 */
  const todayShows = computed(() => shows.value.filter(show => isTodayShow(show)))

  const previewShows = computed(() => (todayShows.value.length ? todayShows.value : shows.value).slice(0, MAX_PREVIEW_SHOWS))

  const previewTitle = computed(() => (todayShows.value.length ? `今晚公演 · ${todayShows.value.length} 场` : '近期公演'))

  const hasShows = computed(() => previewShows.value.length > 0)

  /** 空态预览条数；标题计数用全量（与公演预告的 previewShows / shows 同口径） */
  const previewBilibiliRooms = computed(() => bilibiliRooms.value.slice(0, MAX_PREVIEW_BILIBILI_ROOMS))

  const bilibiliRoomCount = computed(() => bilibiliRooms.value.length)

  const hasBilibiliRooms = computed(() => bilibiliRooms.value.length > 0)

  /** 正在进行的公演；与空态共用同一份排期缓存 */
  const ongoingShows = computed(() => pickOngoingShows(shows.value))

  let lastShowsFetchedAt = 0
  let showsRequestSeq = 0

  /** 拉取公演排期：复用 LIVE_STATUS_POLL_MS 新鲜期，序号防覆盖；失败静默 */
  async function refreshShows(force = false): Promise<void> {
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
   * 拉取 B 站关注直播（空态 / 列表态在播较少时的附加内容）：
   * - 先校验 Cookie，未配置 / 失效时清空房间且不请求关注接口；
   * - 失败静默：等待位 / 列表都不摆错误态，完整列表 / 错误提示 / 重试都在 Bilibili 子页；
   * - 请求序号：stopBilibiliRooms 递增序号，离开条件 / 页面后在途回包直接丢弃，不写回过期房间。
   */
  async function refreshBilibiliRooms(force = false): Promise<void> {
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

  // B 站关注直播刷新节拍：空态 / 列表态在播较少时都生效；沿用 180 秒新鲜期，
  // 主进程对关注列表有 60 秒缓存与 15 秒强制刷新冷却，未过期 / 冷却中会直接回缓存
  const { pause: pauseBilibiliRefresh, resume: resumeBilibiliRefresh } = useIntervalFn(() => {
    if (Date.now() - lastBilibiliLoadAt >= LIVE_STATUS_POLL_MS)
      void refreshBilibiliRooms()
  }, 30_000, { immediate: false })

  function stopBilibiliRooms(): void {
    pauseBilibiliRefresh()
    // 离开条件 / 页面：作废在途请求并清掉旧房间，回来时重新校验 Cookie 再拉
    bilibiliRequestSeq += 1
    bilibiliRooms.value = []
  }

  const needBilibiliRooms = computed(() => pageActive() && wantBilibiliRooms())

  // 空态与「列表态在播较少」共用同一份 B 站关注直播状态
  watch(
    needBilibiliRooms,
    (shouldLoad) => {
      if (!shouldLoad) {
        stopBilibiliRooms()
        return
      }
      resumeBilibiliRefresh()
      void refreshBilibiliRooms()
    },
    { immediate: true },
  )

  return {
    shows: previewShows,
    showsTitle: previewTitle,
    showsLoaded,
    hasShows,
    ongoingShows,
    refreshShows,
    removeShow,
    previewBilibiliRooms,
    bilibiliRoomCount,
    hasBilibiliRooms,
    refreshBilibiliRooms,
  }
}
