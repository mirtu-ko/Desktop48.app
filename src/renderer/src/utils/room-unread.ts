import { ROOM_MESSAGE_LIMIT } from '@common/pocket-rooms'

/**
 * 房间未读的展示口径与「贴底自愈」判定（纯函数）。
 *
 * 未读有两个数不能混用：角标数来自主进程检测轮（60s 一轮，进房时快照），可见区域数是消息列
 * 表里比已读水位新的条数（首屏即时）。进房瞬间又到的新消息只在后者里，同一屏只能出现一个数。
 */

/** 未读数字文案：检测侧按一页封顶，触顶即「至少这么多」，收敛为 50+ */
export function unreadBadgeText(count: number): string {
  return count >= ROOM_MESSAGE_LIMIT ? `${ROOM_MESSAGE_LIMIT}+` : String(count)
}

/**
 * 分割线与底部胶囊共用的条数：以可见区域为准。
 * 水位落在未加载区域（beyond）时可见区域只是「当前窗口」、不代表全部，
 * 退回进房时的角标快照。
 */
export function unreadShownCount(input: { region: number, snapshot: number, beyond: boolean }): number {
  return input.beyond ? input.snapshot : input.region
}

/** 条数文案：非 beyond 报可见区域实数（补页后可超 50），beyond 退回角标快照并用 50+ */
export function unreadShownText(input: { region: number, snapshot: number, beyond: boolean }): string {
  const count = unreadShownCount(input)
  return input.beyond ? unreadBadgeText(count) : String(count)
}

/**
 * 贴底自愈：镜像里当前房间、当前频道又冒出未读时，是否该再标一次已读。
 *
 * 贴底标记（进房 / 回底 / 收到新消息）与主进程 60s 检测轮有竞态：标记时主进程还没探测到这条
 * 消息，count 为 0，`markRead` 只清零、不推进已读水位；随后检测轮把它数出来，角标就挂在用户
 * 已经看过的消息上。这里在角标回来时再标一次（此时 count>0，主进程会清零并把水位推到最新）。
 * 只在「用户确实正看着最新一条」时成立：贴底、窗口可见、有消息、且不在进房 / 切频道收尾
 * 期间（收尾要截旧水位画分割线，不能先清）。
 */
export function shouldAutoMarkSeen(input: {
  unread: number
  atBottom: boolean
  pageVisible: boolean
  hasMessages: boolean
  entryBusy: boolean
}): boolean {
  return input.unread > 0
    && input.atBottom
    && input.pageVisible
    && input.hasMessages
    && !input.entryBusy
}
