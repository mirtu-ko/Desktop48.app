import type { LiveGift, LiveGiftCatalog, LiveGiftOrder, LiveGiftQuantities, LiveGiftResult } from '@common/live-gift'
import { giftOrderIssue, MAX_LIVE_GIFT_QUANTITY } from '@common/live-gift'
import { pocketAccountKey } from '@common/pocket-accounts'
import {
  LIVE_GIFT_LIST_URL,
  LIVE_GIFT_QUANTITY_URL,
  LIVE_GIFT_SEND_URL,
  LIVE_GIFT_STATE_URL,
  LIVE_ONE_URL,
  TOKEN_CHECK_URL,
} from '@common/pocket-api-urls'
import { revivePocketId } from '@common/pocket-ids'
import { getAuthState, getToken, isEnvelopeOk, postPocket, throwAuthExpired, TOKEN_INVALID_STATUSES } from './pocket-auth-core'
import { getMoneyTotal, readVerification, REALNAME_REQUIRED, walletAmount } from './pocket-consumption'

type Row = Record<string, unknown>

function row(value: unknown): Row {
  return value && typeof value === 'object' && !Array.isArray(value) ? value as Row : {}
}

function text(value: unknown) {
  return typeof value === 'string' ? value.trim() : ''
}

function id(value: unknown) {
  const raw = typeof value === 'number' && Number.isSafeInteger(value) ? String(value) : text(value)
  return /^[1-9]\d{0,31}$/.test(raw) ? raw : ''
}

function integer(value: unknown) {
  const n = typeof value === 'number' ? value : /^\d+$/.test(text(value)) ? Number(value) : -1
  return Number.isSafeInteger(n) && n >= 0 ? n : -1
}

function requireSession(token: string) {
  if (!token || token !== getToken())
    throw new Error('登录状态已变化，请重新打开礼物面板')
}

async function read(token: string, url: string, body: object) {
  requireSession(token)
  const result = await postPocket(url, body, token, undefined, revivePocketId)
  requireSession(token)
  if (result.status !== undefined && TOKEN_INVALID_STATUSES.has(result.status))
    throwAuthExpired()
  if (!isEnvelopeOk(result) || (result.success !== undefined && result.success !== true))
    throw new Error(result.message || '礼物信息加载失败')
  return result.content
}

function normalizeGifts(data: unknown, user: Row): LiveGift[] {
  const seen = new Set<string>()
  const gifts: LiveGift[] = []
  for (const group of Array.isArray(data) ? data : [data]) {
    const { typeId, typeName, giftList } = row(group)
    if (!Array.isArray(giftList) || Number(typeId) === 888)
      continue
    for (const item of giftList) {
      const g = row(item)
      // 投票和需要附加玩法数据的礼物不能按普通付费礼物发送。
      if (Number(g.typeId) === 888 || Number(g.isVote) === 1 || Number(g.additionalData) === 1 || Number(g.hasSkill) === 1)
        continue
      const giftId = id(g.giftId) || id(g.id)
      const name = text(g.giftName) || text(g.name)
      const kind = integer(g.isPocketGift ?? 0)
      const pocket = kind === 1
      const stock = pocket ? integer(g.giftTotal) : 0
      const price = pocket ? 0 : integer(g.money)
      const key = `${giftId}:${kind}`
      if (!giftId || !name || ![0, 1].includes(kind) || seen.has(key) || price < 0 || (pocket && stock < 1))
        continue
      seen.add(key)
      const restriction = Number(g.adaptUser) === 1 && Number(user.vip) !== 1
        ? 'VIP 专享'
        : Number(g.adaptUser) === 2 && Number(user.card) !== 1 ? '卡用户专享' : undefined
      gifts.push({
        id: giftId,
        name,
        pocket,
        stock,
        price,
        restriction,
        category: pocket ? '背包' : text(typeName) || '礼物',
        image: text(g.picPath),
      })
    }
  }
  return gifts
}

async function loadCatalog(token: string, liveId: string) {
  if (!liveId || liveId !== id(liveId))
    throw new Error('直播 ID 无效')
  const session = getAuthState()
  const account = pocketAccountKey(session)
  const [detail, profile] = await Promise.all([
    read(token, LIVE_ONE_URL, { type: 1, userId: '0', liveId }),
    read(token, TOKEN_CHECK_URL, { from: 'appstart' }),
  ])
  const live = row(detail)
  if ((live.liveId != null && id(live.liveId) !== liveId)
    || (live.review != null && live.review !== false && live.review !== 'false' && integer(live.review) !== 0)
    || /^https?:\/\//i.test(text(live.playStreamPath))) {
    throw new Error('直播已结束或发生变化')
  }
  const host = row(live.user ?? live.userInfo)
  const memberId = id(host.userId) || id(host.id) || id(live.ownerId)
  const memberName = text(host.userName) || text(host.nickName) || text(host.nickname)
  const crm = text(live.crm)
  const sendToRoomId = id(live.chatroomId) || id(live.roomId)
  if (!memberId || !memberName || (!crm && !sendToRoomId))
    throw new Error('无法确认收礼成员或直播间')
  const user = row(row(profile).userInfo ?? row(profile).user ?? profile)
  const userId = id(user.userId) || id(user.id)
  if (!userId || userId !== session.userId)
    throw new Error('无法确认付款账号，请在设置中验证登录后重新打开礼物面板')
  const businessCode = Number(live.liveType) === 5 ? 7 : 0
  const [data, state, balance] = await Promise.all([
    read(token, LIVE_GIFT_LIST_URL, { memberId, businessCode, businessId: liveId }),
    read(token, LIVE_GIFT_STATE_URL, {
      moduleType: 5,
      starIds: memberId,
      msgType: [2, 3, 4, 5].includes(Number(user.userRole)) ? 2 : 1,
    }),
    getMoneyTotal(token),
  ])
  const receive = row(state)
  if (integer(receive.receiveGiftStatus) !== 1)
    throw new Error(text(receive.receiveGiftTips) || '当前直播间暂不能收礼')
  const gifts = normalizeGifts(data, user)
  const verified = readVerification(user.verification)
  const verificationIssue = verified === undefined ? '暂时无法确认实名状态，请重新加载' : verified ? '' : REALNAME_REQUIRED
  const catalog: LiveGiftCatalog = { account, liveId, memberId, memberName, balance, gifts, verificationIssue }
  return { catalog, businessCode, routing: crm ? { crm } : { sendToRoomId } }
}

export async function getLiveGifts(liveId: string) {
  return (await loadCatalog(getToken(), liveId)).catalog
}

async function quantities(token: string, giftId: string): Promise<LiveGiftQuantities> {
  if (!giftId || giftId !== id(giftId))
    throw new Error('礼物 ID 无效')
  const data = row(await read(token, LIVE_GIFT_QUANTITY_URL, { giftId }))
  if (data.giftId != null && id(data.giftId) !== giftId)
    throw new Error('礼物已变化，请重新选择')
  const custom = data.isCustomQuantity === true || integer(data.isCustomQuantity) === 1
  const items = custom && data.quantitySelectList === undefined ? [] : data.quantitySelectList
  if (!Array.isArray(items)
    || (data.isCustomQuantity !== undefined && !custom && data.isCustomQuantity !== false && integer(data.isCustomQuantity) !== 0)) {
    throw new Error('无法确认礼物数量规则，请重新选择')
  }
  const choices = [...new Set(items.map(item => integer(row(item).quantity)).filter(n => n > 0 && n <= MAX_LIVE_GIFT_QUANTITY))]
  if (!choices.length && !custom)
    throw new Error('该礼物暂无可选数量')
  return { choices, custom }
}

export function getLiveGiftQuantities(giftId: string) {
  return quantities(getToken(), giftId)
}

// 缺少数量或已返回字段与确认单冲突时，不能仅凭成功状态或余额推断已送达。
function matchesReceipt(receipt: Row, order: LiveGiftOrder, businessCode: number) {
  return integer(receipt.giftNum) === order.quantity
    && (receipt.acceptUserId === undefined || id(receipt.acceptUserId) === order.memberId)
    && (receipt.giftId === undefined || id(receipt.giftId) === order.giftId)
    && (receipt.businessId === undefined || id(receipt.businessId) === order.liveId)
    && (receipt.liveId === undefined || id(receipt.liveId) === order.liveId)
    && (receipt.businessCode === undefined || integer(receipt.businessCode) === businessCode)
    && (receipt.isPocketGift === undefined || integer(receipt.isPocketGift) === Number(order.pocket))
    && (receipt.money === undefined || walletAmount(receipt.money) !== undefined)
}

// 同一账号的多个播放窗口只在请求处理期间互斥。
const pending = new Set<string>()

export async function sendLiveGift(order: LiveGiftOrder): Promise<LiveGiftResult> {
  const token = getToken()
  const session = getAuthState()
  const account = pocketAccountKey(session)
  requireSession(token)
  if (account !== order.account)
    throw new Error('账号已切换，请重新打开礼物面板')
  const payer = id(session.userId)
  if (!payer)
    throw new Error('无法确认付款账号，请在设置中验证登录')
  if (pending.has(payer))
    throw new Error('正在赠送，请勿重复提交')
  pending.add(payer)
  try {
    const [{ catalog, routing, businessCode }, limits] = await Promise.all([
      loadCatalog(token, order.liveId),
      quantities(token, order.giftId),
    ])
    // 直接调用 IPC 也必须通过本次复查，付费礼物和背包礼物遵循相同的实名规则。
    if (catalog.verificationIssue)
      throw new Error(catalog.verificationIssue)
    const gift = catalog.gifts.find(g => g.id === order.giftId && g.pocket === order.pocket)
    if (catalog.memberId !== order.memberId || !gift || gift.price !== order.price || gift.name !== order.name)
      throw new Error('成员或礼物信息已变化，请重新选择')
    const issue = giftOrderIssue(gift, order.quantity, limits, catalog.balance)
    if (issue)
      throw new Error(issue)
    requireSession(token)
    if (pocketAccountKey(getAuthState()) !== account)
      throw new Error('账号已切换，请重新确认')
    const response = await postPocket<Row>(LIVE_GIFT_SEND_URL, {
      acceptUserId: catalog.memberId,
      businessId: catalog.liveId,
      businessCode,
      giftId: gift.id,
      giftNum: order.quantity,
      isPocketGift: gift.pocket ? 1 : 0,
      ...routing,
    }, token, undefined, revivePocketId).catch(() => null)
    if (response?.status !== undefined && response.content == null && (response.success === false || response.success === undefined)) {
      const expired = TOKEN_INVALID_STATUSES.has(response.status)
      if (expired && getToken() === token)
        throwAuthExpired()
      if (expired || (response.success === false && [400, 403, 404, 422].includes(response.status)))
        throw new Error(response.message || '赠送失败，请重新检查礼物信息')
    }
    // 余额只供用户参考。回执缺失或矛盾时，不根据余额变化推断成功，也不重发。
    const sent = response && isEnvelopeOk(response) && (response.success === undefined || response.success === true)
      && matchesReceipt(row(response.content), order, businessCode)
    const balance = getToken() === token ? await getMoneyTotal(token).catch(() => undefined) : undefined
    return { status: sent ? 'sent' : 'uncertain', balance }
  }
  finally {
    pending.delete(payer)
  }
}
