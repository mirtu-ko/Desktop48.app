import type {
  GiftPendingReview,
  LiveGift,
  LiveGiftCatalog,
  LiveGiftOrder,
  LiveGiftPendingReview,
  LiveGiftQuantities,
  LiveGiftResult,
  RoomGiftCatalog,
  RoomGiftOrder,
  RoomGiftPendingReview,
  RoomGiftQuantities,
  RoomGiftResult,
} from '@common/live-gift'
import { randomUUID } from 'node:crypto'
import { giftOrderIssue, MAX_LIVE_GIFT_QUANTITY, MAX_ROOM_GIFT_QUANTITY, ROOM_GIFT_QUANTITIES } from '@common/live-gift'
import { pocketAccountKey } from '@common/pocket-accounts'
import {
  LIVE_GIFT_LIST_URL,
  LIVE_GIFT_QUANTITY_URL,
  LIVE_GIFT_SEND_URL,
  LIVE_GIFT_STATE_URL,
  LIVE_ONE_URL,
  ROOM_INFO_URL,
  TOKEN_CHECK_URL,
} from '@common/pocket-api-urls'
import { revivePocketId } from '@common/pocket-ids'
import { debug, warn } from '../logger'
import { liveGiftReviews } from './live-gift-review-store'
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

/** 读取当前账号资料：付费/背包礼物都复用直播的实名预检，目录与发送前各查一次。 */
async function loadGiftProfile(token: string) {
  const profile = await read(token, TOKEN_CHECK_URL, { from: 'appstart' })
  const user = row(row(profile).userInfo ?? row(profile).user ?? profile)
  const userId = id(user.userId) || id(user.id)
  const session = getAuthState()
  if (!userId || userId !== session.userId)
    throw new Error('无法确认付款账号，请在设置中验证登录后重新打开礼物面板')
  const verified = readVerification(user.verification)
  const verificationIssue = verified === undefined ? '暂时无法确认实名状态，请重新加载' : verified ? '' : REALNAME_REQUIRED
  return { user, userId, verificationIssue }
}

async function loadCatalog(token: string, liveId: string) {
  if (!liveId || liveId !== id(liveId))
    throw new Error('直播 ID 无效')
  const session = getAuthState()
  const account = pocketAccountKey(session)
  const [detail, profile] = await Promise.all([
    read(token, LIVE_ONE_URL, { type: 1, userId: '0', liveId }),
    loadGiftProfile(token),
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
  const businessCode = Number(live.liveType) === 5 ? 7 : 0
  const [data, state] = await Promise.all([
    read(token, LIVE_GIFT_LIST_URL, { memberId, businessCode, businessId: liveId }),
    read(token, LIVE_GIFT_STATE_URL, {
      moduleType: 5,
      starIds: memberId,
      msgType: [2, 3, 4, 5].includes(Number(profile.user.userRole)) ? 2 : 1,
    }),
  ])
  const receive = row(state)
  if (integer(receive.receiveGiftStatus) !== 1)
    throw new Error(text(receive.receiveGiftTips) || '当前直播间暂不能收礼')
  const gifts = normalizeGifts(data, profile.user)
  const catalog: LiveGiftCatalog = {
    account,
    liveId,
    memberId,
    memberName,
    gifts,
    verificationIssue: profile.verificationIssue,
  }
  return { catalog, businessCode, routing: crm ? { crm } : { sendToRoomId } }
}

export async function getLiveGifts(liveId: string) {
  return (await loadCatalog(getToken(), liveId)).catalog
}

const ROOM_GIFT_BUSINESS_CODE = 5

/** 正的安全整数 ID → 十进制字符串；不合法返回空串。用于房间礼物路由与数值字段。 */
function safePositiveId(value: unknown): string {
  const raw = typeof value === 'number' && Number.isSafeInteger(value) ? String(value) : text(value)
  if (!/^[1-9]\d*$/.test(raw))
    return ''
  const n = Number(raw)
  return Number.isSafeInteger(n) && n > 0 ? String(n) : ''
}

interface RoomGiftContext {
  channelId: string
  serverId: string
  ownerId: string
  ownerName: string
  sendGift: boolean
  hasMsgBoard: boolean | null
}

/**
 * 房间送礼上下文：每次直读 room/info，绝不使用 speaking 权限的 30s 缓存。
 * 只有回包明确 sendGift === true、房主/服务器/频道有效且房间未关闭才可继续。
 */
async function loadRoomContext(token: string, channelId: string): Promise<RoomGiftContext> {
  const requested = safePositiveId(channelId)
  if (!requested)
    throw new Error('房间频道 ID 无效')
  const content = row(await read(token, ROOM_INFO_URL, { channelId: requested }))
  // 仅开发 / verbose 输出，便于真机核对 userFunction.sendGift 是否下发；生产构建不会打印。
  debug('[pocket-gift] room/info 原始回包：', JSON.stringify(content))
  const channelInfo = row(content.channelInfo)
  const userFunction = row(content.userFunction)
  const echoed = channelInfo.channelId == null || channelInfo.channelId === ''
    ? requested
    : safePositiveId(channelInfo.channelId)
  if (!echoed || echoed !== requested)
    throw new Error('房间已变化，请重新打开礼物面板')
  const serverId = safePositiveId(channelInfo.serverId)
  const ownerId = safePositiveId(channelInfo.ownerId)
  const ownerName = text(channelInfo.ownerName)
  if (!serverId || !ownerId || !ownerName)
    throw new Error('无法确认房主或房间信息，请稍后重试')
  return {
    channelId: requested,
    serverId,
    ownerId,
    ownerName,
    sendGift: userFunction.sendGift === true,
    hasMsgBoard: typeof channelInfo.hasMsgBoard === 'number' ? channelInfo.hasMsgBoard > 0 : null,
  }
}

function assertRoomGiftAllowed(context: RoomGiftContext): void {
  if (context.hasMsgBoard === false)
    throw new Error('房间已关闭，不能赠送礼物')
  if (!context.sendGift)
    throw new Error('当前账号暂时不能在本房间赠送礼物')
}

async function loadRoomCatalog(token: string, channelId: string) {
  const [context, profile] = await Promise.all([
    loadRoomContext(token, channelId),
    loadGiftProfile(token),
  ])
  assertRoomGiftAllowed(context)
  // APK GiftListRequest 只有 businessCode 与 memberId；businessId 仅用于发送。
  const data = await read(token, LIVE_GIFT_LIST_URL, {
    businessCode: ROOM_GIFT_BUSINESS_CODE,
    memberId: context.ownerId,
  })
  // 原始目录用于核对 isPocketGift / giftTotal / adaptUser 等字段；生产构建不输出。
  debug('[pocket-gift] 房间礼物目录原始回包：', JSON.stringify(data))
  const catalog: RoomGiftCatalog = {
    account: pocketAccountKey(getAuthState()),
    channelId: context.channelId,
    memberId: context.ownerId,
    memberName: context.ownerName,
    gifts: normalizeGifts(data, profile.user),
    verificationIssue: profile.verificationIssue,
  }
  return { catalog, context }
}

export async function getRoomGifts(channelId: string): Promise<RoomGiftCatalog> {
  return (await loadRoomCatalog(getToken(), channelId)).catalog
}

function roomQuantities(): RoomGiftQuantities {
  return { choices: [...ROOM_GIFT_QUANTITIES], custom: true }
}

/** 房间礼物数量取 APK 1.3.6 的客户端固定档位；不依赖直播侧额外的 quantity_select。 */
export function getRoomGiftQuantities(giftId: string): RoomGiftQuantities {
  const normalized = id(giftId)
  if (!normalized || normalized !== giftId)
    throw new Error('礼物 ID 无效')
  return roomQuantities()
}

/** 独立读取当前账号钱包：目录加载不等待它；钱包故障只返回 undefined，让付费礼物暂不可用 */
export async function getLiveGiftBalance(account: string): Promise<number | undefined> {
  const token = getToken()
  requireSession(token)
  const state = getAuthState()
  if (account !== pocketAccountKey(state))
    throw new Error('账号已变化，请重新打开礼物面板')
  try {
    return await getMoneyTotal(token)
  }
  catch (error) {
    // 登录过期必须上抛；普通网络/字段异常只代表余额暂时未知。
    if (getToken() !== token)
      throw error
    return undefined
  }
}

function reviewOwner(): string {
  const state = getAuthState()
  const owner = state.userId || state.accountId
  if (!owner)
    throw new Error('无法识别当前账号，请重新登录口袋48账号')
  return owner
}

function reviewBlocked(review: GiftPendingReview): Error {
  return new Error(`请勿重复赠送：${review.giftName} × ${review.quantity} 的赠送结果待确认，请先在口袋48 App 核对送礼记录和余额，再解除限制`)
}

function releaseReview(owner: string): void {
  try {
    liveGiftReviews().clear(owner)
  }
  catch (error) {
    // 删不掉就保留锁定，宁可让用户再次核对，也不能静默放开重复扣费。
    warn('[live-gifts] 清除待核对记录失败，保留锁定:', error)
  }
}

/** 当前账号是否有结果待确认的赠送；换号后按新账号隔离 */
export function getLiveGiftReview(account: string): GiftPendingReview | null {
  requireSession(getToken())
  const state = getAuthState()
  if (account !== pocketAccountKey(state))
    throw new Error('账号已变化，请重新打开礼物面板')
  return liveGiftReviews().read(reviewOwner()) ?? null
}

/** 用户已核对送礼记录和余额后，显式解除当前账号的待确认锁定 */
export function clearLiveGiftReview(account: string, reviewId: string): void {
  requireSession(getToken())
  const state = getAuthState()
  if (account !== pocketAccountKey(state))
    throw new Error('账号已变化，请重新打开礼物面板')
  const owner = reviewOwner()
  const review = liveGiftReviews().read(owner)
  if (!review)
    return
  if (review.id !== reviewId)
    throw new Error('待核对记录已变化，请重新打开礼物面板')
  liveGiftReviews().clear(owner)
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

// 同一账号的多个播放窗不能并发扣费；结果不明时由落盘的待核对记录持续锁定到用户显式解除。
const pending = new Set<string>()
// 已确认成功的订单在短时间内拒绝完全相同的重复点击；结果不明的订单由 liveGiftReviews 管理。
const recent = new Map<string, number>()

type GiftSendOutcome<TReview extends GiftPendingReview>
  = | { status: 'sent', balance?: number }
    | { status: 'uncertain', pendingReview: TReview }

/** 发送前复查实名、目录/礼物一致性、严格余额与数量限制；返回目录中的最新礼物。 */
async function validateGiftForSend(
  token: string,
  catalog: Pick<LiveGiftCatalog, 'memberId' | 'gifts' | 'verificationIssue'>,
  order: Pick<LiveGiftOrder, 'memberId' | 'giftId' | 'name' | 'pocket' | 'price' | 'quantity'>,
  limits: LiveGiftQuantities,
  options?: { maxQuantity?: number },
): Promise<LiveGift> {
  // 直接调用 IPC 也必须通过本次复查，付费礼物和背包礼物遵循相同的实名规则。
  if (catalog.verificationIssue)
    throw new Error(catalog.verificationIssue)
  const gift = catalog.gifts.find(g => g.id === order.giftId && g.pocket === order.pocket)
  if (catalog.memberId !== order.memberId || !gift || gift.price !== order.price || gift.name !== order.name)
    throw new Error('成员或礼物信息已变化，请重新选择')
  // 背包礼物不依赖余额；付费礼物在提交前现查严格余额，查询失败直接拒绝，不进入扣费请求。
  const balance = gift.pocket ? undefined : await getMoneyTotal(token)
  const issue = giftOrderIssue(gift, order.quantity, limits, balance, options)
  if (issue)
    throw new Error(issue)
  return gift
}

function assertSessionForSend(token: string, account: string) {
  requireSession(token)
  if (pocketAccountKey(getAuthState()) !== account)
    throw new Error('账号已切换，请重新确认')
}

/** 成功信封仍须核对回执数量与已知业务字段；缺失或不一致都不能仅凭余额推断已送达。 */
function matchesReceipt(receipt: Row, body: Row, quantity: number, liveId: string | undefined) {
  return integer(receipt.giftNum) === quantity
    && (receipt.acceptUserId === undefined || id(receipt.acceptUserId) === id(body.acceptUserId))
    && (receipt.giftId === undefined || id(receipt.giftId) === id(body.giftId))
    && (receipt.businessId === undefined || id(receipt.businessId) === id(body.businessId))
    && (liveId === undefined || receipt.liveId === undefined || id(receipt.liveId) === liveId)
    && (receipt.businessCode === undefined || integer(receipt.businessCode) === integer(body.businessCode))
    && (receipt.isPocketGift === undefined || integer(receipt.isPocketGift) === integer(body.isPocketGift))
    && (receipt.money === undefined || walletAmount(receipt.money) !== undefined)
}

/**
 * 直播 / 房间共用的发送骨架：账号与待核对锁、recent 判重、写前落盘、发送及结果判定。
 * prepare 只负责各业务自己的目录/资格复查、待核对记录与请求体。
 */
async function submitGiftSend<TReview extends GiftPendingReview>(
  order: { account: string, quantity: number },
  duplicateKey: (account: string) => unknown[],
  prepare: (token: string, account: string) => Promise<{ review: TReview, body: object }>,
): Promise<GiftSendOutcome<TReview>> {
  const token = getToken()
  const account = pocketAccountKey(getAuthState())
  requireSession(token)
  if (account !== order.account)
    throw new Error('账号已切换，请重新打开礼物面板')
  const owner = reviewOwner()
  const existingReview = liveGiftReviews().read(owner)
  if (existingReview)
    throw reviewBlocked(existingReview)
  const key = JSON.stringify(duplicateKey(account))
  for (const [entry, until] of recent) {
    if (until <= Date.now())
      recent.delete(entry)
  }
  // 同一付款账号重新登录后仍共用一把在途互斥锁；不等同于落盘的长期待核对锁。
  if (pending.has(owner) || recent.has(key))
    throw new Error('请勿重复赠送，请先核对余额和送礼记录')
  pending.add(owner)
  try {
    const { review, body } = await prepare(token, account)
    // 写前日志：请求一旦可能到达服务端，任何崩溃/超时都要留下可恢复的待核对凭据。
    liveGiftReviews().begin(owner, review)
    const response = await postPocket<Row>(LIVE_GIFT_SEND_URL, body, token, undefined, revivePocketId).catch(() => null)
    if (!response || typeof response.status !== 'number' || (response.status >= 500 && response.status < 600))
      return { status: 'uncertain', pendingReview: review }
    if (TOKEN_INVALID_STATUSES.has(response.status)) {
      // 登录失效是明确拒绝，不是待核对；先尽力撤销写前记录，再按原口径结束旧会话。
      releaseReview(owner)
      if (getToken() === token)
        throwAuthExpired()
      throw new Error(response.message || '登录状态已变化，请重试')
    }
    if (response.content == null
      && response.success === false
      && [400, 403, 404, 422].includes(response.status)) {
      // 仅明确拒绝（content 为空且 success=false）才撤销待核对记录。
      releaseReview(owner)
      throw new Error(response.message || '赠送失败，请重新检查礼物信息')
    }
    const expectedLiveId = 'kind' in review && review.kind === 'room'
      ? undefined
      : (review as LiveGiftPendingReview).liveId
    const sent = isEnvelopeOk(response)
      && (response.success === undefined || response.success === true)
      && matchesReceipt(row(response.content), row(body), order.quantity, expectedLiveId)
    if (!sent)
      return { status: 'uncertain', pendingReview: review }
    releaseReview(owner)
    recent.set(key, Date.now() + 5000)
    // 余额只供参考，不参与是否成功的判断；会话已切换时也不再用旧 token 查询。
    const latestBalance = getToken() === token ? await getMoneyTotal(token).catch(() => undefined) : undefined
    return { status: 'sent', balance: latestBalance }
  }
  finally {
    pending.delete(owner)
  }
}

export async function sendLiveGift(order: LiveGiftOrder): Promise<LiveGiftResult> {
  return submitGiftSend<LiveGiftPendingReview>(
    order,
    account => ['live', account, order.liveId, order.giftId, order.pocket, order.quantity],
    async (token, account) => {
      const [{ catalog, routing, businessCode }, limits] = await Promise.all([
        loadCatalog(token, order.liveId),
        quantities(token, order.giftId),
      ])
      const gift = await validateGiftForSend(token, catalog, order, limits)
      assertSessionForSend(token, account)
      const review: LiveGiftPendingReview = {
        id: randomUUID(),
        createdAt: Date.now(),
        liveId: catalog.liveId,
        memberName: catalog.memberName,
        giftName: gift.name,
        quantity: order.quantity,
        pocket: gift.pocket,
      }
      return {
        review,
        body: {
          acceptUserId: catalog.memberId,
          businessId: catalog.liveId,
          businessCode,
          giftId: gift.id,
          giftNum: order.quantity,
          isPocketGift: gift.pocket ? 1 : 0,
          ...routing,
        },
      }
    },
  )
}

/**
 * 房间送礼：固定 businessCode=5、收礼人为房主、businessId=serverId、sendToRoomId=channelId。
 * 直播 / 房间共用账号级 pending 与 recent，任一业务结果不明都会阻止另一业务继续扣费。
 * 桌面额外保留实名、余额、礼物/房主/权限/关闭态的发送前复查；APK 仅做权限显隐与消费提醒。
 */
export async function sendRoomGift(order: RoomGiftOrder): Promise<RoomGiftResult> {
  return submitGiftSend<RoomGiftPendingReview>(
    order,
    account => ['room', account, order.channelId, order.giftId, order.pocket, order.quantity],
    async (token, account) => {
      // 目录加载每一次都重新读 room/info；直接调用 IPC 也必须通过相同的实名与权限复查。
      const { catalog, context } = await loadRoomCatalog(token, order.channelId)
      const gift = await validateGiftForSend(token, catalog, order, roomQuantities(), { maxQuantity: MAX_ROOM_GIFT_QUANTITY })
      // 礼物 ID 是 18 位雪花 ID，转 number 会丢精度，按字符串原样提交。
      const giftId = id(gift.id)
      const businessId = Number(context.serverId)
      const sendToRoomId = Number(context.channelId)
      if (!giftId || ![businessId, sendToRoomId].every(n => Number.isSafeInteger(n) && n > 0))
        throw new Error('房间或礼物信息无效，请稍后重试')
      assertSessionForSend(token, account)
      const review: RoomGiftPendingReview = {
        id: randomUUID(),
        createdAt: Date.now(),
        kind: 'room',
        roomId: context.channelId,
        memberName: catalog.memberName,
        giftName: gift.name,
        quantity: order.quantity,
        pocket: gift.pocket,
      }
      return {
        review,
        // 对齐 APK GiftSendBean 的全字段：数值型 long 用 number，crm 为空串且同时带 sendToRoomId。
        body: {
          acceptUserId: context.ownerId,
          businessCode: ROOM_GIFT_BUSINESS_CODE,
          businessId,
          giftId,
          giftNum: order.quantity,
          crm: '',
          isPocketGift: gift.pocket ? 1 : 0,
          isScore: 0,
          sendToRoomId,
          tpNum: '0',
        },
      }
    },
  )
}
