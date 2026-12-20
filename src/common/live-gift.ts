/** 个人直播送礼。跨进程只传展示数据和用户确认的选择，凭证与聊天室路由留在主进程。 */
export interface LiveGift {
  id: string
  name: string
  image: string
  category: string
  price: number
  pocket: boolean
  stock: number
  restriction?: string
}

export interface LiveGiftCatalog {
  liveId: string
  memberId: string
  memberName: string
  account: string
  verificationIssue: string
  gifts: LiveGift[]
}

/** 房间送礼目录：收礼人固定为房主，凭据与路由同样只留在主进程。 */
export interface RoomGiftCatalog {
  channelId: string
  memberId: string
  memberName: string
  account: string
  verificationIssue: string
  gifts: LiveGift[]
}

/** 网络结果不明的赠送。主进程在请求前落盘，重启后仍须由用户核对并解除。直播待核对记录沿用 liveId 字段。 */
export interface LiveGiftPendingReview {
  id: string
  createdAt: number
  liveId: string
  memberName: string
  giftName: string
  quantity: number
  pocket: boolean
}

/** 房间待核对记录：与直播共用账号级锁定，但落盘带 kind/roomId 以区别业务。 */
export interface RoomGiftPendingReview {
  id: string
  createdAt: number
  kind: 'room'
  roomId: string
  memberName: string
  giftName: string
  quantity: number
  pocket: boolean
}

export type GiftPendingReview = LiveGiftPendingReview | RoomGiftPendingReview

export interface LiveGiftQuantities {
  choices: number[]
  custom: boolean
}

export type RoomGiftQuantities = LiveGiftQuantities

export interface LiveGiftOrder {
  liveId: string
  memberId: string
  account: string
  giftId: string
  name: string
  pocket: boolean
  price: number
  quantity: number
}

export interface RoomGiftOrder {
  channelId: string
  memberId: string
  account: string
  giftId: string
  name: string
  pocket: boolean
  price: number
  quantity: number
}

export type LiveGiftResult
  = | { status: 'sent', balance?: number }
    | { status: 'uncertain', pendingReview: LiveGiftPendingReview }

export type RoomGiftResult
  = | { status: 'sent', balance?: number }
    | { status: 'uncertain', pendingReview: RoomGiftPendingReview }

export const MAX_LIVE_GIFT_QUANTITY = 999
/** APK 房间礼物面板是固定档位 + 自定义；自定义上限按客户端数量对话框的 100 收紧。 */
export const MAX_ROOM_GIFT_QUANTITY = 100
export const ROOM_GIFT_QUANTITIES: readonly number[] = [1, 20, 48, 60, 99]

/** 展示与提交共用一套校验。背包和付费礼物不可互相代扣。 */
export function giftOrderIssue(
  gift: LiveGift,
  count: number,
  quantities: LiveGiftQuantities,
  balance?: number,
  options?: { balancePending?: boolean, maxQuantity?: number },
): string {
  if (gift.restriction)
    return gift.restriction
  const maxQuantity = options?.maxQuantity ?? MAX_LIVE_GIFT_QUANTITY
  if (!Number.isSafeInteger(count) || count < 1 || count > maxQuantity)
    return `请输入 1–${maxQuantity} 的整数`
  if (!quantities.custom && !quantities.choices.includes(count))
    return '请选择可赠送的数量'
  if (gift.pocket)
    return count > gift.stock ? '背包库存不足' : ''
  if (balance === undefined)
    return options?.balancePending ? '' : '暂时无法确认鸡腿余额，请稍后重试'
  if (!Number.isSafeInteger(count * gift.price) || count * gift.price > balance)
    return '鸡腿不足，请在口袋48 App 内充值'
  return ''
}
