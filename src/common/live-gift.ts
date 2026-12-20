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

/** 网络结果不明的赠送。主进程在请求前落盘，重启后仍须由用户核对并解除 */
export interface LiveGiftPendingReview {
  id: string
  createdAt: number
  liveId: string
  memberName: string
  giftName: string
  quantity: number
  pocket: boolean
}

export interface LiveGiftQuantities {
  choices: number[]
  custom: boolean
}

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

export type LiveGiftResult
  = | { status: 'sent', balance?: number }
    | { status: 'uncertain', pendingReview: LiveGiftPendingReview }

export const MAX_LIVE_GIFT_QUANTITY = 999

/** 展示与提交共用一套校验。背包和付费礼物不可互相代扣。 */
export function giftOrderIssue(
  gift: LiveGift,
  count: number,
  quantities: LiveGiftQuantities,
  balance?: number,
  options?: { balancePending?: boolean },
): string {
  if (gift.restriction)
    return gift.restriction
  if (!Number.isSafeInteger(count) || count < 1 || count > MAX_LIVE_GIFT_QUANTITY)
    return `请输入 1–${MAX_LIVE_GIFT_QUANTITY} 的整数`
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
