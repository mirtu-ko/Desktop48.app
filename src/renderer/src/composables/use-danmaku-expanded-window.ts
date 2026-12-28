import type { DanmakuAuthorTone } from '@renderer/composables/use-danmaku-overlay'
import type { PocketEntryBanner, PocketSenderDecorations } from '@renderer/utils/pocket-chat-message'
import { findBarrageIndex } from '@renderer/composables/use-danmaku-overlay'
import { computed, nextTick, onScopeDispose, ref, watch } from 'vue'

/** 打开面板时锚点行的闪烁时长（ms），同步注入 CSS 变量保证动画与类移除同拍 */
export const DANMAKU_CURRENT_FLASH_MS = 1200

const DANMAKU_WINDOW_BEFORE = 100
const DANMAKU_WINDOW_AFTER = 300
/** 搜索态从头看起，初始段只给前向行数 */
const DANMAKU_WINDOW_SEARCH_FORWARD = 400
/** 滚动扩展每次增删的行数 */
const DANMAKU_WINDOW_CHUNK = 300
/** 距已渲染段边缘不足此像素时提前扩展，避免滚到头需要等待 */
const DANMAKU_WINDOW_EXPAND_THRESHOLD = 1200
/** 直播展开态距底不超过此像素视为已贴底 */
const EXPANDED_BOTTOM_THRESHOLD_PX = 14

/** 展开面板的统一弹幕条目结构（兼容录播全量弹幕与直播历史弹幕） */
export interface ExpandedDanmakuEntry {
  id?: number
  content: string
  username: string
  /** 录播弹幕出现时刻（秒） */
  seconds?: number
  /** 直播弹幕收到时刻（毫秒时间戳） */
  receivedAt?: number
  tone?: DanmakuAuthorTone
  level?: number
  isSelf?: boolean
  /** 发送者头像（进场横幅用） */
  avatar?: string
  /** 进场横幅与着色配置 */
  entry?: PocketEntryBanner
  /** 发送者装饰（口袋直播弹幕才有，B 站 / 录播源不携带） */
  decorations?: PocketSenderDecorations
}

export interface UseDanmakuExpandedWindowOptions {
  mode: () => 'live' | 'vod'
  getEntries: () => ExpandedDanmakuEntry[]
  loaded: () => boolean
  expanded: () => boolean
  getCurrentTime: () => number
}

/** 单行估高：上下内边距 10px + 每行约 18px；超过约一行宽度的文本按每 20 字折一行（封顶八行） */
export function estimateDanmakuRowHeight(item: { content: string, username: string }): number {
  const chars = item.content.length + Math.min(item.username.length, 10)
  const lines = chars <= 20 ? 1 : Math.min(8, 1 + Math.ceil((chars - 20) / 20))
  return lines * 18 + 10
}

function sumEstimatedDanmakuHeight(entries: Array<{ content: string, username: string }>, from: number, to: number): number {
  let total = 0
  for (let i = Math.max(0, from); i < Math.min(entries.length, to); i++)
    total += estimateDanmakuRowHeight(entries[i])
  return total
}

/** 已播出的最后一条下标（还没播到第一条时为 0），录播定位与窗口重置共用 */
export function resolveDanmakuAnchorIndex(entries: Array<{ seconds?: number }>, atTime: number): number {
  if (entries.length === 0)
    return -1
  const timed = entries as Array<{ seconds: number }>
  return Math.min(entries.length - 1, Math.max(0, findBarrageIndex(timed, atTime) - 1))
}

/**
 * 直播 / 录播共用的「展开弹幕检索面板」窗口渲染状态机：
 * - 热门回放/直播弹幕可达数千至万级，只渲染视口附近一段，上下用估高占位块撑起滚动条；
 * - 录播态（vod）：锚定在当前播放头并展示「当前播放进度」分隔线，支持 seek 后自动跟随定位；
 * - 直播态（live）：默认贴底跟随新弹幕，用户上翻后暂停跟随并累计未读数（不触发 10s 自动回底）。
 */
export function useDanmakuExpandedWindow(options: UseDanmakuExpandedWindowOptions) {
  const bodyRef = ref<HTMLElement | null>(null)
  const keyword = ref('')
  const trimmedKeyword = computed(() => keyword.value.trim().toLowerCase())

  const displayEntries = computed<ExpandedDanmakuEntry[]>(() => {
    const entries = options.getEntries()
    const kw = trimmedKeyword.value
    if (!kw)
      return entries
    return entries.filter(item =>
      item.content.toLowerCase().includes(kw)
      || item.username.toLowerCase().includes(kw),
    )
  })

  const windowStart = ref(0)
  const windowEnd = ref(0)
  /** 录播进度分隔线所锚定的已播末条绝对下标（直播态 / 搜索态 / 无未播条目时为 -1） */
  const progressAnchorIndex = ref(-1)
  /** 直播展开态是否贴底跟随 */
  const atBottom = ref(true)
  /** 直播展开态离底后累计的新弹幕数 */
  const unreadCount = ref(0)

  const windowEntries = computed(() =>
    displayEntries.value.slice(windowStart.value, windowEnd.value),
  )

  const topSpacerHeight = computed(() =>
    sumEstimatedDanmakuHeight(displayEntries.value, 0, windowStart.value),
  )

  const bottomSpacerHeight = computed(() =>
    sumEstimatedDanmakuHeight(displayEntries.value, windowEnd.value, displayEntries.value.length),
  )

  let flashTimer: ReturnType<typeof setTimeout> | undefined
  let flashRow: HTMLElement | null = null
  let lastLiveMaxId = -1
  let programmaticScroll = false

  function clearFlash() {
    if (flashTimer)
      clearTimeout(flashTimer)
    flashTimer = undefined
    flashRow?.classList.remove('is-current-flash')
    flashRow = null
  }

  function flashRowElement(row: HTMLElement) {
    clearFlash()
    row.classList.remove('is-current-flash')
    void row.offsetHeight
    row.classList.add('is-current-flash')
    flashRow = row
    flashTimer = setTimeout(clearFlash, DANMAKU_CURRENT_FLASH_MS)
  }

  function syncLiveMaxId(entries: ExpandedDanmakuEntry[]) {
    if (entries.length === 0) {
      lastLiveMaxId = -1
      return
    }
    const last = entries[entries.length - 1]
    lastLiveMaxId = last.id ?? entries.length - 1
  }

  function updateProgressAnchor(entries: ExpandedDanmakuEntry[], atTime?: number) {
    if (options.mode() !== 'vod' || trimmedKeyword.value || entries.length === 0) {
      progressAnchorIndex.value = -1
      return
    }
    const now = atTime ?? options.getCurrentTime()
    const firstAfter = findBarrageIndex(entries as Array<{ seconds: number }>, now)
    // 仅当既有已播又有未播条目时展示进度分隔线，避免首尾多余横线
    progressAnchorIndex.value = firstAfter > 0 && firstAfter < entries.length ? firstAfter - 1 : -1
  }

  /** 把渲染窗口重置到目标锚点附近（搜索态从头开始；直播态贴底；录播态锚播放头） */
  function resetWindow(atTime?: number) {
    const entries = displayEntries.value
    updateProgressAnchor(entries, atTime)
    if (trimmedKeyword.value || entries.length === 0) {
      windowStart.value = 0
      windowEnd.value = Math.min(entries.length, DANMAKU_WINDOW_SEARCH_FORWARD)
      return
    }
    if (options.mode() === 'live') {
      const span = DANMAKU_WINDOW_BEFORE + DANMAKU_WINDOW_AFTER
      windowEnd.value = entries.length
      windowStart.value = Math.max(0, entries.length - span)
      syncLiveMaxId(entries)
      atBottom.value = true
      unreadCount.value = 0
      return
    }
    const anchor = resolveDanmakuAnchorIndex(entries, atTime ?? options.getCurrentTime())
    windowStart.value = Math.max(0, anchor - DANMAKU_WINDOW_BEFORE)
    windowEnd.value = Math.min(entries.length, anchor + DANMAKU_WINDOW_AFTER)
  }

  function scrollToBottom() {
    const entries = displayEntries.value
    if (options.mode() === 'live' && !trimmedKeyword.value && entries.length > 0) {
      const span = DANMAKU_WINDOW_BEFORE + DANMAKU_WINDOW_AFTER
      windowEnd.value = entries.length
      windowStart.value = Math.max(0, entries.length - span)
    }
    atBottom.value = true
    unreadCount.value = 0
    void nextTick(() => {
      const body = bodyRef.value
      if (!body)
        return
      programmaticScroll = true
      body.scrollTop = body.scrollHeight
      programmaticScroll = false
    })
  }

  function scrollToCurrent(atTime?: number) {
    if (trimmedKeyword.value)
      return
    const body = bodyRef.value
    const entries = displayEntries.value
    if (!body || entries.length === 0)
      return
    if (options.mode() === 'live') {
      programmaticScroll = true
      body.scrollTop = body.scrollHeight
      programmaticScroll = false
      atBottom.value = true
      unreadCount.value = 0
      return
    }
    const now = atTime ?? options.getCurrentTime()
    updateProgressAnchor(entries, now)
    const index = resolveDanmakuAnchorIndex(entries, now)
    const row = body.querySelector<HTMLElement>(`[data-danmaku-index="${index}"]`)
    if (!row)
      return
    const rowTopInBody = row.getBoundingClientRect().top - body.getBoundingClientRect().top + body.scrollTop
    programmaticScroll = true
    body.scrollTop = rowTopInBody - (body.clientHeight - row.offsetHeight) / 2
    programmaticScroll = false
    flashRowElement(row)
  }

  /** 录播展开态下拖进度条 / 快捷键跳转后跟一次定位+闪烁；直播态或搜索态跳过 */
  async function followAfterSeek(atTime: number) {
    if (options.mode() !== 'vod' || !options.expanded() || trimmedKeyword.value)
      return
    const entries = displayEntries.value
    if (entries.length === 0)
      return
    const anchor = resolveDanmakuAnchorIndex(entries, atTime)
    if (anchor < windowStart.value || anchor >= windowEnd.value)
      resetWindow(atTime)
    await nextTick()
    scrollToCurrent(atTime)
  }

  let expanding = false
  async function onScroll() {
    const body = bodyRef.value
    if (!body || expanding || !options.expanded())
      return
    const entries = displayEntries.value

    if (options.mode() === 'live' && !trimmedKeyword.value && !programmaticScroll) {
      const distance = body.scrollHeight - body.scrollTop - body.clientHeight
      if (distance <= EXPANDED_BOTTOM_THRESHOLD_PX && windowEnd.value >= entries.length) {
        atBottom.value = true
        unreadCount.value = 0
      }
      else {
        atBottom.value = false
      }
    }

    const gapAboveSegment = body.scrollTop - topSpacerHeight.value
    const gapBelowSegment = (body.scrollHeight - bottomSpacerHeight.value) - (body.scrollTop + body.clientHeight)

    // 跳转模式：拖滚动条一次落进未渲染占位区，按估高反算目标行并重置窗口
    if (entries.length > 0 && (gapAboveSegment < -body.clientHeight || gapBelowSegment < -body.clientHeight)) {
      expanding = true
      try {
        let target = entries.length - 1
        let intra = -1
        let offset = 0
        for (let i = 0; i < entries.length; i++) {
          const height = estimateDanmakuRowHeight(entries[i])
          if (offset + height > body.scrollTop) {
            target = i
            intra = body.scrollTop - offset
            break
          }
          offset += height
        }
        windowStart.value = Math.max(0, target - DANMAKU_WINDOW_BEFORE)
        windowEnd.value = Math.min(entries.length, target + DANMAKU_WINDOW_AFTER)
        await nextTick()
        const bodyAfter = bodyRef.value
        const row = bodyAfter?.querySelector<HTMLElement>(`[data-danmaku-index="${target}"]`)
        if (bodyAfter && row) {
          programmaticScroll = true
          bodyAfter.scrollTop = intra >= 0
            ? row.getBoundingClientRect().top - bodyAfter.getBoundingClientRect().top + bodyAfter.scrollTop - intra
            : bodyAfter.scrollHeight
          programmaticScroll = false
        }
      }
      finally {
        expanding = false
      }
      return
    }

    const expandUp = windowStart.value > 0 && gapAboveSegment < DANMAKU_WINDOW_EXPAND_THRESHOLD
    const expandDown = windowEnd.value < entries.length && gapBelowSegment < DANMAKU_WINDOW_EXPAND_THRESHOLD
    if (!expandUp && !expandDown)
      return
    expanding = true
    try {
      const oldStart = windowStart.value
      const oldFirstRow = expandUp
        ? body.querySelector<HTMLElement>(`[data-danmaku-index="${oldStart}"]`)
        : null
      const oldDelta = oldFirstRow
        ? oldFirstRow.getBoundingClientRect().top - body.getBoundingClientRect().top
        : 0
      if (expandUp)
        windowStart.value = Math.max(0, oldStart - DANMAKU_WINDOW_CHUNK)
      if (expandDown)
        windowEnd.value = Math.min(entries.length, windowEnd.value + DANMAKU_WINDOW_CHUNK)
      await nextTick()
      const bodyAfter = bodyRef.value
      if (expandUp && bodyAfter && oldFirstRow) {
        const newFirstRow = bodyAfter.querySelector<HTMLElement>(`[data-danmaku-index="${oldStart}"]`)
        if (newFirstRow) {
          const newDelta = newFirstRow.getBoundingClientRect().top - bodyAfter.getBoundingClientRect().top
          programmaticScroll = true
          bodyAfter.scrollTop += newDelta - oldDelta
          programmaticScroll = false
        }
      }
    }
    finally {
      expanding = false
    }
  }

  watch(options.expanded, async (expanded) => {
    if (!expanded) {
      clearFlash()
      windowStart.value = 0
      windowEnd.value = 0
      progressAnchorIndex.value = -1
      atBottom.value = true
      unreadCount.value = 0
      return
    }
    resetWindow()
    await nextTick()
    scrollToCurrent()
  }, { immediate: true })

  watch(options.loaded, async (loaded) => {
    if (!loaded || !options.expanded())
      return
    resetWindow()
    await nextTick()
    scrollToCurrent()
  })

  watch(trimmedKeyword, async (now, prev) => {
    if (!options.expanded())
      return
    resetWindow()
    await nextTick()
    if (now) {
      if (bodyRef.value) {
        programmaticScroll = true
        bodyRef.value.scrollTop = 0
        programmaticScroll = false
      }
    }
    else if (prev) {
      scrollToCurrent()
    }
  })

  // 直播展开态实时追踪新弹幕：贴底时自动跟随末尾，上翻看历史时累计未读数
  watch(options.getEntries, (entries) => {
    if (!options.expanded() || options.mode() !== 'live')
      return
    if (entries.length === 0) {
      lastLiveMaxId = -1
      windowStart.value = 0
      windowEnd.value = 0
      atBottom.value = true
      unreadCount.value = 0
      return
    }
    const prevMaxId = lastLiveMaxId
    let addedCount = 0
    let hasSelf = false
    for (let i = entries.length - 1; i >= 0; i--) {
      const id = entries[i].id ?? i
      if (id <= prevMaxId)
        break
      addedCount += 1
      if (entries[i].isSelf)
        hasSelf = true
    }
    syncLiveMaxId(entries)

    if (trimmedKeyword.value) {
      windowEnd.value = Math.min(displayEntries.value.length, Math.max(windowEnd.value, DANMAKU_WINDOW_SEARCH_FORWARD))
      return
    }

    if (hasSelf) {
      scrollToBottom()
      return
    }

    if (atBottom.value) {
      const span = DANMAKU_WINDOW_BEFORE + DANMAKU_WINDOW_AFTER
      windowEnd.value = entries.length
      if (windowEnd.value - windowStart.value > span + DANMAKU_WINDOW_CHUNK)
        windowStart.value = Math.max(0, windowEnd.value - span)
      void nextTick(() => {
        const body = bodyRef.value
        if (!body || !atBottom.value)
          return
        programmaticScroll = true
        body.scrollTop = body.scrollHeight
        programmaticScroll = false
      })
      return
    }

    if (addedCount > 0)
      unreadCount.value += addedCount
  })

  watch(displayEntries, () => clearFlash())

  onScopeDispose(clearFlash)

  return {
    bodyRef,
    keyword,
    trimmedKeyword,
    displayEntries,
    windowStart,
    windowEnd,
    windowEntries,
    topSpacerHeight,
    bottomSpacerHeight,
    progressAnchorIndex,
    atBottom,
    unreadCount,
    onScroll,
    scrollToBottom,
    scrollToCurrent,
    followAfterSeek,
    clearFlash,
  }
}
