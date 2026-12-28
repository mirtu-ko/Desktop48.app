/**
 * 口袋48直播聊天室消息归一化（纯函数，node 环境可单测）。
 *
 * 消息经网易云信到达，字段是「多层 JSON 套字符串」：类型标识（messageType）在 attach/custom
 * 承载的业务扩展里，发送者资料在扩展的 user 字段里，且各类型的扩展结构不一致，需逐字段兜底。
 * 归一成五类：弹幕 / 礼物 / 系统 / 榜单 / 连麦；榜单（LIVEUPDATE）与连麦贡献值
 * （MICROPHONE_CONNECTION_SCORE）不进气泡层，由调用方路由到榜单面板；LIVEUPDATE 同报文的
 * 实时在线人数与累计礼物流水经 liveOnline / liveAllMoney 透传。
 *
 * 归一失败（无法识别类型且无文本）返回 null，调用方丢弃；下播（CLOSELIVE）与换流信号
 * （INFORM_PULL_STREAM）同样不进气泡层，由宿主执行关播 / 重建。
 */

import { revivePocketId } from '@common/pocket-ids'

export interface LiveAnnouncement {
  text: string
  time?: number
}

/** 归一后的聊天室消息 */
export interface PocketChatMessage {
  kind: 'barrage' | 'gift' | 'system' | 'rank' | 'cohost'
  /** 云信消息 ID（聊天室帧属性 1）；发送回执认领自发回推时按它精确比对 */
  uuid?: string
  /** 展示文本：弹幕为消息内容，礼物为「赠送 N × 「礼物名」🎁」；昵称一律放 nick */
  text: string
  /** 发送者昵称；系统消息为空串 */
  nick: string
  userId: string
  /** 发送者等级（扩展 user.level）；服务端未给或为 0 时不携带 */
  level?: number
  /** 发送者头像 URL（扩展 user.avatar）；服务端未给时不携带 */
  avatar?: string
  /** 发送者装饰（徽章/粉丝牌/名牌/头像框/榜单身份）；无任何装饰时不携带 */
  decorations?: PocketSenderDecorations
  /** 进场横幅与特效（EVENT_VIP_ENTER / EVENT_NOHEAD_ENTER 等进场事件携带；普通弹幕即使带 liveIntoPrompt* 也不挂此字段） */
  entry?: PocketEntryBanner
  /** 全屏礼物特效（PRESENT_FULLSCREEN_TWO：zipPath 指向 PAG 特效包）；普通礼物不携带 */
  giftEffect?: PocketGiftEffect
  /** kind='rank' 时的互动榜单用户（按名次升序）；其余 kind 不携带 */
  rankUsers?: PocketRankUser[]
  /** kind='cohost' 时的多成员连麦数据（按贡献值降序；空数组 = 清空）；其余 kind 不携带 */
  cohostUsers?: PocketCohostUser[]
  /** LIVEUPDATE 实时在线人数（liveUpdateInfo.online）；非榜单消息不携带 */
  liveOnline?: number
  /** LIVEUPDATE 累计礼物流水（liveUpdateInfo.allMoney）；非榜单消息不携带 */
  liveAllMoney?: number
  /** 禁言/拉黑通知（DISABLE_SPEAK）：宿主门控后按 op 动作，不进气泡层 */
  disableSpeak?: PocketDisableNotice
  /** 主播下播（CLOSELIVE）：宿主立即关播，不进气泡层 */
  liveEnd?: boolean
  /** 连麦/PK 换流信号（INFORM_PULL_STREAM）：宿主拉详情重建流，不进气泡层 */
  liveRestream?: boolean
  announcement?: LiveAnnouncement
}

/**
 * 禁言/拉黑/踢出通知（DISABLE_SPEAK，对应官方 DisableNotify）。
 * 官方有两条通道：消息版（本链路）只对 KITOUT 有动作，通知版（CustomNotify）才对 MUTE/BLACK
 * 有动作，但我们未订阅该通道 —— 故消息版照单全收，服务端若双通道下发，禁言/拉黑同样生效（无害冗余）。
 * 门控放宿主：管理员操作需与房主 userId 比对，踢出需与本人 userId 比对
 */
export interface PocketDisableNotice {
  /** 操作类型（官方 OpTypeEnum）：1=禁言（提示+重取详情） 2=拉黑（提示+关播） 3=踢出（提示+关播） */
  op: 1 | 2 | 3
  /** 操作者类型：1=成员 2=管理员；缺失按成员放行（报文未实测，保功能优先） */
  operatorType: number
  /** 操作者 userId：管理员操作时需与房主比对；缺失为空串（管理员门控不放过） */
  operatorId: string
  /** 被操作者 userId（踢出门控用）：与当前登录用户比对，非本人则忽略；缺失为空串（按本人兜底） */
  targetId: string
}
export interface PocketRankUser {
  userId: string
  userName: string
  /** 头像 URL（相对/完整路径，Tools.sourceUrl 归一）；服务端未给时为空串 */
  avatar: string
  /** 用户等级（条目 user.level）；服务端未给或为 0 时不携带 */
  level?: number
  /** 贡献值（条目顶层 money）；服务端未给或为 0 时不携带 */
  money?: number
}

/** MICROPHONE_CONNECTION_SCORE 的多成员连麦数据（multiMicUserInfoList 单条） */
export interface PocketCohostUser {
  userId: string
  userName: string
  /** 头像 URL（相对/完整路径，Tools.sourceUrl 归一）；服务端未给时为空串 */
  avatar: string
  /** 连麦贡献值（score，缺失按 0） */
  score: number
  /** 官方锚点是否展示贡献值（scoreSwitch）；连麦榜统一展示全部成员分数，不据此隐藏 */
  scoreSwitch?: number
  /** 成员所在直播间 liveId */
  liveId?: string
  /** 连麦分组 ID（multiMicId） */
  multiMicId?: string
}

/** 粉丝牌（monthCardBadge）：对该场主播的粉丝等级牌，实测字段为底板图 + 主播名 + 等级 + 配色 */
export interface PocketFanBadge {
  /** 牌面文字（实测为主播名） */
  text: string
  /** 粉丝等级（样本 1~33） */
  level: number
  /** 牌面底板/图标（相对/完整路径混杂，展示前过 Tools.sourceUrl） */
  img: string
  /** 等级区文字色（无 # 前缀，如 "7A6AE4"） */
  levelColor: string
  /** 牌面文字色（无 # 前缀，如 "ffffff"） */
  textColor: string
}

/**
 * 名牌（nameplateList 单条）：categoryId=1 为图片名牌（图片自带文字，只渲图）；
 * categoryId=2 为等级名牌（纯色底板，需叠文字与等级图标）。
 */
export interface PocketNameplate {
  /** 所属主播 userId；服务端数字/字符串混排，统一为字符串 */
  starId: string
  /** 名牌文字（实测为主播名） */
  text: string
  /** 等级（categoryId=2 时 4~26；categoryId=1 恒 0） */
  level: number
  /** 名牌图片（相对/完整路径） */
  img: string
  /** 1=图片名牌（自带文字）；2=等级名牌（底板需叠字） */
  categoryId: number
  /** 等级图标（categoryId=2 才有） */
  levelImg?: string
  /** 等级文字色（categoryId=2 才有，无 # 前缀） */
  levelColor?: string
  /** 牌面文字色（categoryId=2 才有，无 # 前缀） */
  textColor?: string
}

/** 聊天气泡皮肤引用（liveBubbleId + 双端 zip URL）；id "0"/空串 = 默认皮肤，不携带 */
export interface PocketBubbleRef {
  /** 皮肤 id（大整数雪花 ID，保持字符串原文；同 id 可能对应多套资源，不能当缓存键） */
  id: string
  /** iOS 皮肤包 zip 路径（桌面端优先消费；config.json + @2x/@3x 底板） */
  iosUrl: string
  /** Android 皮肤包 zip 路径（.9.png；桌面端暂不支持，仅保留字段） */
  androidUrl: string
}

/**
 * 发送者装饰：每条消息附带的当条快照（实测同一用户可能中途升级/换徽章，不能按用户缓存）。
 * 数组字段始终存在（可为空数组）；可选字段只在有值时出现，避免污染无装饰消息的精确断言。
 */
export interface PocketSenderDecorations {
  /** 通用徽章（user.badge，0~2 枚） */
  badges: string[]
  /** seine 平台徽章（user.seineBadge，常为 badges 的超集） */
  seineBadges: string[]
  /** 专属徽章（specialBadge，按主播房间维度，弹幕中 0~1 枚） */
  specialBadges: string[]
  /** 粉丝牌（monthCardBadge） */
  fanBadge?: PocketFanBadge
  /** 名牌（nameplateList，可多条） */
  nameplates: PocketNameplate[]
  /** 头像框（user.pfUrl，相对/完整 URL 混杂） */
  avatarFrame?: string
  /** VIP 会员 */
  vip?: boolean
  /** 当前在互动榜 Top3（实测 inTop=true ⟺ 发送者出现在 LIVEUPDATE topList） */
  inTop?: boolean
  /** 当前互动榜名次（liveRank，1=榜一；-1=未上榜不携带） */
  liveRank?: number
  /** 聊天气泡皮肤引用（liveBubbleId + 双端 zip；默认皮肤不携带） */
  bubble?: PocketBubbleRef
}

/** 进场横幅与特效（EVENT_VIP_ENTER / EVENT_NOHEAD_ENTER 等）；缺省特效资源时为空对象 {}（仍按进场横幅样式渲染） */
export interface PocketEntryBanner {
  /** 进场特效 id（大整数雪花 ID，保持字符串原文） */
  id?: string
  /** iOS 进场特效包 zip 路径（实测内含 giftpag.pag 横幅动效） */
  iosUrl?: string
  /** Android 进场特效包 zip 路径（保留字段） */
  androidUrl?: string
  /** 昵称文字色（liveIntoPromptNameTextColor，如 #ffffff / #FFE3AC） */
  nameColor?: string
  /** 描述文字色（liveIntoPromptDescribeTextColor，如 #ffffff / #FFE3AC） */
  describeColor?: string
}

/** 全屏礼物特效（PRESENT_FULLSCREEN_TWO）：zipPath 指向 PAG 动画包（zip 内 giftpag.pag） */
export interface PocketGiftEffect {
  /** 礼物名（如 心锁） */
  giftName: string
  /** 礼物数量 */
  num: number
  /** 礼物图标路径（giftInfo.picPath，相对/完整路径） */
  icon: string
  /** 特效包 zip 路径（giftInfo.zipPath） */
  zipPath: string
  /** 特效包 MD5（giftInfo.zipMd5；缺省不校验） */
  zipMd5?: string
  /** 播放时长（秒，giftInfo.playTime，样本 5/7） */
  playTime: number
  /** 收礼主播/成员名（acceptUser.starName → userName，可空） */
  acceptName: string
}

const BARRAGE_PREFIX = 'BARRAGE_'
/** 富文本进场 / 顶部通知横幅（如 BARRAGE_NOTIFY_2023）：text 为 HTML 片段，不能按普通弹幕原样上屏 */
const BARRAGE_NOTIFY_PREFIX = 'BARRAGE_NOTIFY'
const GIFT_PREFIXES = ['PRESENT_', 'GIFT_']
const ENTRY_TYPES = new Set(['EVENT_VIP_ENTER', 'EVENT_HAVEHEAD_ENTER', 'EVENT_NOHEAD_ENTER'])

/**
 * 连麦/PK 其余消息类型（官方 z7/a 门禁集合 + 类型表）：官方明确不进聊天列表，
 * 除 INFORM_PULL_STREAM（换流信号，宿主拿它拉详情重建）与已接管的
 * MICROPHONE_CONNECTION_SCORE（连麦榜）外全部静默丢弃，避免兜底分支把它们刷成系统气泡
 */
const COHOST_SILENT_TYPES = new Set([
  'MICROPHONE_CONNECTION_AGREE_V2',
  'MICROPHONE_CONNECTION_FINISH_V2',
  'MICROPHONE_CONNECTION_SETTLEMENT',
  'MULTI_MIC_PK_AGREE',
  'MULTI_MIC_PK_FINISH',
  'MULTI_MIC_PK_REFUSE',
  'MULTI_MIC_PK_SCORE',
  'MULTI_MIC_PK_START',
  'MULTI_MIC_PK_SUCCESS',
  'MULTI_MIC_PK_TIMEOUT',
  'SETTLEMENT_HOST_EXIT',
  'SETTLEMENT_MEMBER_EXIT',
])

/**
 * 解析 DISABLE_SPEAK 通知：opType / operatorType / operatorId / targetId 平铺在 custom JSON
 * （官方 AppIMMessage 同名字段）。opType 缺失保守按禁言；targetId 缺失为空串，由宿主按本人兜底
 */
function extractDisableNotice(extension: Record<string, unknown>): PocketDisableNotice {
  const rawOp = toFiniteCount(extension.opType ?? extension.op_type)
  return {
    op: rawOp === 2 ? 2 : rawOp === 3 ? 3 : 1,
    operatorType: toFiniteCount(extension.operatorType ?? extension.operator_type) ?? 1,
    operatorId: strLoose(extension.operatorId ?? extension.operator_id),
    targetId: strLoose(extension.targetId ?? extension.target_id),
  }
}

/** 解析 LIVEUPDATE 的实时在线人数与累计礼物流水：liveUpdateInfo.online / .allMoney */
export function extractLiveUpdateStats(extension: Record<string, unknown>): { online?: number, allMoney?: number } {
  const updateInfo = parseJson(extension.liveUpdateInfo) || parseJson(extension.liveUpdate) || {}
  return {
    online: toFiniteCount(updateInfo.online),
    allMoney: toFiniteCount(updateInfo.allMoney),
  }
}

/** 解析 LIVEUPDATE 消息的互动榜单：liveUpdateInfo.topList[].user */
export function extractRankUsers(extension: Record<string, unknown>): PocketRankUser[] {
  const updateInfo = parseJson(extension.liveUpdateInfo) || parseJson(extension.liveUpdate) || {}
  const topList = (Array.isArray(updateInfo.topList) ? updateInfo.topList : []) as unknown[]
  const users: PocketRankUser[] = []
  for (const entry of topList) {
    if (!entry || typeof entry !== 'object')
      continue
    const user = (entry as Record<string, unknown>).user
    const profile = parseJson(user) || (user && typeof user === 'object' ? user as Record<string, unknown> : null) || {}
    const userId = strLoose(profile.userId) || strLoose((entry as Record<string, unknown>).userId)
    const userName = strLoose(profile.userName) || strLoose(profile.nickName) || strLoose(profile.nickname)
    // 头像候选：实测 userAvatar（2026-10-14 报文），其余为历史兜底
    const avatar = str(profile.userAvatar) || str(profile.avatar) || str(profile.headerUrl)
      || str(profile.uImg) || str(profile.userImg) || str(profile.imgUrl)
      || str(profile.headImg) || str(profile.avatarUrl)
    // level 在 user 里、money 在条目顶层（2026-10 报文）
    const level = Number(profile.level ?? 0) || 0
    const money = Number((entry as Record<string, unknown>).money ?? 0) || 0
    if (userName || userId)
      users.push({ userId, userName, avatar, level: level || undefined, money: money || undefined })
  }
  return users
}

/**
 * 解析多成员连麦贡献值：MICROPHONE_CONNECTION_SCORE.multiMicUserInfoList。
 * 官方锚点用 scoreSwitch 控制是否展示单人分数；连麦榜按 score 降序展示全部成员，
 * 等分保持服务端顺序。
 */
export function extractCohostUsers(extension: Record<string, unknown>): PocketCohostUser[] {
  const list = Array.isArray(extension.multiMicUserInfoList) ? extension.multiMicUserInfoList : []
  const users: PocketCohostUser[] = []
  for (const entry of list) {
    if (!entry || typeof entry !== 'object')
      continue
    const item = entry as Record<string, unknown>
    const userId = strLoose(item.userId)
    const userName = strLoose(item.nickname) || strLoose(item.nickName) || strLoose(item.userName)
    if (!userId && !userName)
      continue
    const avatar = str(item.avatar) || str(item.userAvatar) || str(item.headerUrl)
      || str(item.uImg) || str(item.userImg) || str(item.imgUrl)
      || str(item.headImg) || str(item.avatarUrl)
    const score = toFiniteCount(item.score) ?? 0
    const scoreSwitch = toFiniteCount(item.scoreSwitch ?? item.score_switch)
    const liveId = strLoose(item.liveId)
    const multiMicId = strLoose(item.multiMicId ?? item.multi_mic_id)
    users.push({
      userId,
      userName,
      avatar,
      score,
      ...(scoreSwitch !== undefined ? { scoreSwitch } : {}),
      ...(liveId ? { liveId } : {}),
      ...(multiMicId ? { multiMicId } : {}),
    })
  }
  users.sort((a, b) => b.score - a.score)
  return users
}

/** 数值字段宽松转换：数字或数字字符串均可；缺失 / 非有限数返回 undefined */
function toFiniteCount(value: unknown): number | undefined {
  if (value === null || value === undefined || value === '')
    return undefined
  const num = typeof value === 'number' ? value : Number.parseFloat(String(value))
  return Number.isFinite(num) ? num : undefined
}

/** 深度解析 JSON 字符串；非字符串或解析失败返回 null */
function parseJson(value: unknown): Record<string, unknown> | null {
  if (value && typeof value === 'object' && !Array.isArray(value))
    return value as Record<string, unknown>
  if (typeof value !== 'string' || !value.trim())
    return null
  try {
    const parsed = JSON.parse(value, revivePocketId)
    return parsed && typeof parsed === 'object' && !Array.isArray(parsed)
      ? (parsed as Record<string, unknown>)
      : null
  }
  catch {
    return null
  }
}

/**
 * 合并解析业务扩展字段：SDK 不同消息类型把扩展放在不同属性
 * （attach / custom / remoteExtension / msg_attach_ …），逐候选合并、再展开一层嵌套。
 */
export function parseMessageExtension(msg: Record<string, unknown>): Record<string, unknown> {
  // 云信文本帧的属性 3 同时映射为 attach 和 text。用户输入的 JSON 不是业务扩展。
  const attach = msg.type === 'text' && msg.attach === msg.text ? undefined : msg.attach
  const candidates = [
    msg.msg_attach_,
    msg.msgAttach,
    msg.attachment,
    typeof attach === 'string' ? attach : null,
    msg.custom,
    msg.remoteExtension,
    msg.ext,
    parseJson(attach)?.custom,
  ]
  let extension: Record<string, unknown> = {}
  for (const candidate of candidates) {
    const parsed = parseJson(candidate)
    if (parsed)
      extension = { ...extension, ...parsed }
  }
  const nested = parseJson(extension.data) || parseJson(extension.ext) || parseJson(extension.custom)
  if (nested)
    extension = { ...extension, ...nested }
  return extension
}

/** 取字符串字段；对象/null 兜底空串 */
function str(value: unknown): string {
  return typeof value === 'string' ? value.trim() : ''
}

/**
 * 宽松取字符串：数字等标量也转字符串。ID 类字段时而是数字，str() 只收字符串会丢值。
 */
function strLoose(value: unknown): string {
  if (value === null || value === undefined)
    return ''
  if (typeof value === 'string')
    return value.trim()
  if (typeof value === 'number' || typeof value === 'boolean')
    return String(value)
  return ''
}

/**
 * 提取发送者资料：扩展 user 优先，SDK 的 fromNick 兜底；昵称字段 userName（进场/LIVEUPDATE）
 * 与 nickName（弹幕）逐级兜底，level / avatar 取不到为 0 / 空。
 */
function extractUser(msg: Record<string, unknown>, extension: Record<string, unknown>): { nick: string, userId: string, level: number, avatar: string } {
  const user = parseJson(extension.user) || (extension.user as Record<string, unknown> | null) || {}
  return {
    nick: str(user.nickName) || str(user.nickname) || str(user.nick) || str(user.userName) || str(user.name)
      || str(extension.nickName) || str(extension.nickname) || str(extension.userName)
      || str(msg.fromNick) || str(msg.nick),
    userId: strLoose(user.userId) || strLoose(extension.userId),
    level: Number(user.level ?? user.userLevel ?? 0) || 0,
    // 头像字段候选：榜单/进场消息实测为 userAvatar（2026-10-14 报文），其余为历史兜底
    avatar: str(user.userAvatar) || str(user.avatar) || str(user.headerUrl) || str(user.uImg) || str(user.userImg)
      || str(user.imgUrl) || str(user.headImg) || str(user.avatarUrl) || str(msg.fromAvatar),
  }
}

function extractGift(extension: Record<string, unknown>): { name: string, num: number } {
  const giftInfo = parseJson(extension.giftInfo) || parseJson(extension.presentInfo)
    || parseJson(extension.present) || parseJson(extension.gift) || {}
  const gift = parseJson(giftInfo.gift) || {}
  const name = str(giftInfo.giftName) || str(giftInfo.presentName) || str(giftInfo.name)
    || str(gift.name) || str(extension.giftName) || str(extension.presentName) || '礼物'
  const num = Number(
    giftInfo.giftNum ?? giftInfo.presentNum ?? giftInfo.num ?? giftInfo.count
    ?? extension.giftNum ?? extension.num ?? extension.count ?? 1,
  ) || 1
  return { name, num }
}

/**
 * 全屏礼物特效：giftInfo 带 zipPath（实测仅 PRESENT_FULLSCREEN_TWO：special=true / resourceType=3）才触发。
 * playTime 为设计播放秒数（样本 5/7；缺失兜底 5）；zipMd5 缺失时不校验。
 */
function extractGiftEffect(extension: Record<string, unknown>, gift: { name: string, num: number }): PocketGiftEffect | undefined {
  const giftInfo = parseJson(extension.giftInfo) || parseJson(extension.presentInfo)
    || parseJson(extension.present) || parseJson(extension.gift) || {}
  const zipPath = str(giftInfo.zipPath)
  if (!zipPath)
    return undefined
  const zipMd5 = str(giftInfo.zipMd5)
  const acceptUser = parseJson(giftInfo.acceptUser)
    || (giftInfo.acceptUser && typeof giftInfo.acceptUser === 'object' ? giftInfo.acceptUser as Record<string, unknown> : {})
  const playTimeRaw = toFiniteCount(giftInfo.playTime)
  const effect: PocketGiftEffect = {
    giftName: gift.name,
    num: gift.num,
    icon: str(giftInfo.picPath),
    zipPath,
    playTime: playTimeRaw !== undefined && playTimeRaw > 0 ? playTimeRaw : 5,
    acceptName: str(acceptUser.starName) || str(acceptUser.userName),
  }
  if (zipMd5)
    effect.zipMd5 = zipMd5
  return effect
}

/** URL 列表：数组逐项取非空字符串（badge 数组实测混入过头像路径，交给渲染层加载失败兜底），单字符串也兼容 */
function extractUrlList(value: unknown): string[] {
  const list = Array.isArray(value) ? value : [value]
  return list.map(str).filter(Boolean)
}

/** 粉丝牌：{ img, setText, level, levelColor, textColor }；空对象/空值返回 undefined */
function extractFanBadge(value: unknown): PocketFanBadge | undefined {
  const raw = parseJson(value)
  if (!raw)
    return undefined
  const fan: PocketFanBadge = {
    text: str(raw.setText),
    level: toFiniteCount(raw.level) ?? 0,
    img: str(raw.img),
    levelColor: str(raw.levelColor),
    textColor: str(raw.textColor),
  }
  return fan.text || fan.img || fan.level > 0 ? fan : undefined
}

/** 名牌列表：过滤缺图缺字的条目；数值字段统一宽松转数（服务端 starId 数/串混排） */
function extractNameplates(value: unknown): PocketNameplate[] {
  if (!Array.isArray(value))
    return []
  const nameplates: PocketNameplate[] = []
  for (const entry of value) {
    if (!entry || typeof entry !== 'object')
      continue
    const raw = entry as Record<string, unknown>
    const img = str(raw.img)
    const text = str(raw.setText)
    if (!img && !text)
      continue
    const levelImg = str(raw.levelImg)
    const levelColor = str(raw.levelColor)
    const textColor = str(raw.textColor)
    nameplates.push({
      starId: strLoose(raw.starId),
      text,
      level: toFiniteCount(raw.level) ?? 0,
      img,
      categoryId: toFiniteCount(raw.categoryId) ?? 0,
      ...(levelImg ? { levelImg } : {}),
      ...(levelColor ? { levelColor } : {}),
      ...(textColor ? { textColor } : {}),
    })
  }
  return nameplates
}

/** 气泡皮肤引用：liveBubbleIosUrl/AndroidUrl + liveBubbleId；默认皮肤（id "0"/空且无 URL）返回 undefined */
function extractBubbleRef(extension: Record<string, unknown>): PocketBubbleRef | undefined {
  const id = strLoose(extension.liveBubbleId)
  const iosUrl = str(extension.liveBubbleIosUrl)
  const androidUrl = str(extension.liveBubbleAndroidUrl)
  if (!iosUrl && !androidUrl)
    return undefined
  return { id: id || '0', iosUrl, androidUrl }
}

/** 进场横幅与特效字段：仅用于进场事件；缺失全部字段仍返回空对象 {} 以标识进场横幅 */
function extractEntryBanner(extension: Record<string, unknown>): PocketEntryBanner {
  const rawId = strLoose(extension.liveIntoPromptId)
  const id = rawId && rawId !== '0' ? rawId : undefined
  const iosUrl = str(extension.liveIntoPromptIosUrl)
  const androidUrl = str(extension.liveIntoPromptAndroidUrl)
  const nameColor = str(extension.liveIntoPromptNameTextColor)
  const describeColor = str(extension.liveIntoPromptDescribeTextColor)
  return {
    ...(id ? { id } : {}),
    ...(iosUrl ? { iosUrl } : {}),
    ...(androidUrl ? { androidUrl } : {}),
    ...(nameColor ? { nameColor } : {}),
    ...(describeColor ? { describeColor } : {}),
  }
}

/**
 * 发送者装饰：从扩展顶层（specialBadge/monthCardBadge/nameplateList/inTop/liveRank）与 user
 * （badge/seineBadge/pfUrl/vip）提取。全部为空返回 undefined —— 普通消息不带 decorations 字段。
 * 只做字段提取不做合并/截断（去重与展示上限归展示计划 `danmaku-decorations.ts`）。
 */
export function extractSenderDecorations(extension: Record<string, unknown>): PocketSenderDecorations | undefined {
  const user = parseJson(extension.user) || (extension.user && typeof extension.user === 'object' ? extension.user as Record<string, unknown> : {})
  const badges = extractUrlList(user.badge)
  const seineBadges = extractUrlList(user.seineBadge)
  const specialBadges = extractUrlList(extension.specialBadge)
  const fanBadge = extractFanBadge(extension.monthCardBadge)
  const nameplates = extractNameplates(extension.nameplateList)
  const bubble = extractBubbleRef(extension)
  const avatarFrame = str(user.pfUrl)
  const vip = user.vip === true
  const inTop = extension.inTop === true
  const liveRankRaw = toFiniteCount(extension.liveRank)
  const liveRank = liveRankRaw !== undefined && liveRankRaw > 0 ? liveRankRaw : undefined
  if (!badges.length && !seineBadges.length && !specialBadges.length && !fanBadge && !nameplates.length
    && !bubble && !avatarFrame && !vip && !inTop && liveRank === undefined) {
    return undefined
  }
  return {
    badges,
    seineBadges,
    specialBadges,
    nameplates,
    ...(fanBadge ? { fanBadge } : {}),
    ...(avatarFrame ? { avatarFrame } : {}),
    ...(vip ? { vip } : {}),
    ...(inTop ? { inTop } : {}),
    ...(liveRank !== undefined ? { liveRank } : {}),
    ...(bubble ? { bubble } : {}),
  }
}

/** 剥离通知横幅里的 HTML 标签并解码常见实体，避免原始 <div>/<span> 源码上屏 */
function stripHtmlText(html: string): string {
  return html
    .replace(/<[^>]+>/g, '')
    .replace(/&nbsp;/gi, ' ')
    .replace(/&lt;/gi, '<')
    .replace(/&gt;/gi, '>')
    .replace(/&quot;/gi, '"')
    .replace(/&#39;|&apos;/gi, '\'')
    .replace(/&amp;/gi, '&')
    .replace(/\s+/g, ' ')
    .trim()
}

/** 弹幕正文：扩展 text/content 优先，礼物附言、SDK 文本与纯文本 attach 兜底 */
function extractBarrageText(msg: Record<string, unknown>, extension: Record<string, unknown>): string {
  const giftInfo = parseJson(extension.giftInfo) || {}
  // custom 帧的正文可能只在属性 3（attach）；JSON 附件不按正文处理。
  const attach = typeof msg.attach === 'string' && !parseJson(msg.attach) ? msg.attach : undefined
  const candidates = [
    extension.text,
    extension.content,
    parseJson(extension.attachData)?.text,
    parseJson(giftInfo.attachData)?.text,
    msg.text,
    attach,
  ]
  for (const value of candidates) {
    const text = typeof value === 'number' && Number.isFinite(value) ? String(value) : str(value)
    if (text)
      return text
  }
  return ''
}

/**
 * 归一一条聊天室消息。
 * 弹幕按 sourceId 归属，缺失时回退 liveId。控制消息仍校验所有场次字段。
 */
function normalizePocketMessage(
  msg: Record<string, unknown>,
  liveId?: string,
): PocketChatMessage | null {
  if (!msg || typeof msg !== 'object')
    return null
  const extension = parseMessageExtension(msg)
  const messageType = (str(extension.messageType) || str(extension.msgType) || str(extension.type))
    .toUpperCase()
  const explicitBarrage = messageType.startsWith(BARRAGE_PREFIX)
    || (msg.type === 'text' && (!messageType || messageType === 'TEXT'))
  const expected = liveId ? String(liveId) : ''
  if (expected) {
    for (const id of [extension.sourceId, extension.liveId]) {
      if (typeof id === 'number' && !Number.isSafeInteger(id))
        return null
      const sourceId = strLoose(id)
      if (!sourceId)
        continue
      if (sourceId !== expected)
        return null
      // 普通弹幕已由 sourceId 确认归属，不再让辅助字段 liveId 否决。
      if (explicitBarrage)
        break
    }
  }

  if (messageType === 'LIVE_ANNOUNCE') {
    // 明确的空正文是撤销公告，缺字段的报文不改变状态。
    const body = typeof extension.text === 'string' ? extension.text : msg.text
    if (typeof body !== 'string')
      return null
    const text = body.trim()
    const time = Number(msg.time)
    const announcement = { text, time: time > 0 && Number.isFinite(time) ? time : undefined }
    return { kind: 'system', text: '', nick: '', userId: '', announcement }
  }

  // 连麦/PK 换流信号：官方直接换流地址；我们的推流地址主体不变、token 变，
  // 故只当「拉详情换 token」的触发器，报文里的 pullStream 字段不采信
  if (messageType === 'INFORM_PULL_STREAM')
    return { kind: 'system', text: '', nick: '', userId: '', liveRestream: true }

  // 多成员连麦贡献值：不进气泡层，由宿主路由到互动榜（支持与 LIVEUPDATE 切换）
  if (messageType === 'MICROPHONE_CONNECTION_SCORE') {
    return {
      kind: 'cohost',
      text: '',
      nick: '',
      userId: '',
      cohostUsers: extractCohostUsers(extension),
    }
  }

  // 连麦/PK 其余消息：官方交 cohost 模块、不进消息流，静默丢弃
  if (COHOST_SILENT_TYPES.has(messageType))
    return null

  if (messageType === 'CLOSELIVE')
    return { kind: 'system', text: '直播已结束', nick: '', userId: '', liveEnd: true }

  // 禁言/拉黑/踢出：消息版只对踢出有动作，禁言/拉黑在通知版；两条通道都由 disableSpeak
  // 标记上抛给宿主门控，消息本身不进气泡层
  if (messageType === 'DISABLE_SPEAK') {
    const notice = extractDisableNotice(extension)
    const text = notice.op === 2 ? '你已被拉黑' : notice.op === 3 ? '你已经被踢出直播间' : '你已被禁言'
    return { kind: 'system', text, nick: '', userId: '', disableSpeak: notice }
  }

  // 互动榜单：不进气泡层（高频），由宿主路由到榜单面板；online / allMoney 与 topList 同报文
  // 但可独立变化，无榜单但有实时字段时仍要下发
  if (messageType === 'LIVEUPDATE') {
    const rankUsers = extractRankUsers(extension)
    const stats = extractLiveUpdateStats(extension)
    if (!rankUsers.length && stats.online === undefined && stats.allMoney === undefined)
      return null
    return { kind: 'rank', text: '', nick: '', userId: '', rankUsers, liveOnline: stats.online, liveAllMoney: stats.allMoney }
  }

  const user = extractUser(msg, extension)
  const decorations = extractSenderDecorations(extension)
  const hasGiftPayload = !!(extension.giftInfo || extension.presentInfo || extension.present || extension.gift)
  // 进场装扮字段也会随聊天、礼物等消息下发。只有无类型、无正文的旧报文才靠它推断进场。
  const intoDescribe = str(extension.liveIntoPromptDescribe)
  const legacyEntry = !messageType && intoDescribe && !hasGiftPayload && !extractBarrageText(msg, extension)
  if (ENTRY_TYPES.has(messageType) || legacyEntry) {
    // 官方进场视图在无特效资源/文案时仍展示默认「进入了房间」，不能因字段缺失丢弃。
    return {
      kind: 'system',
      text: intoDescribe || '进入了房间',
      nick: user.nick,
      userId: user.userId,
      level: user.level || undefined,
      avatar: user.avatar || undefined,
      entry: extractEntryBanner(extension),
      ...(decorations ? { decorations } : {}),
    }
  }

  const isGift = !explicitBarrage
    && (GIFT_PREFIXES.some(prefix => messageType.startsWith(prefix)) || hasGiftPayload)
  if (isGift) {
    const gift = extractGift(extension)
    const effect = extractGiftEffect(extension, gift)
    return {
      kind: 'gift',
      text: `赠送 ${gift.num} × 「${gift.name}」🎁`,
      nick: user.nick || '用户',
      userId: user.userId,
      level: user.level || undefined,
      avatar: user.avatar || undefined,
      ...(decorations ? { decorations } : {}),
      ...(effect ? { giftEffect: effect } : {}),
    }
  }

  // 富文本横幅（如 BARRAGE_NOTIFY_2023）：BARRAGE_ 开头但正文是 HTML，剥标签后按系统消息上屏；
  // nick 置空避免与正文里自带的昵称重复
  if (messageType.startsWith(BARRAGE_NOTIFY_PREFIX)) {
    const text = stripHtmlText(extractBarrageText(msg, extension))
    if (!text)
      return null
    return {
      kind: 'system',
      text,
      nick: '',
      userId: user.userId,
      level: user.level || undefined,
      avatar: user.avatar || undefined,
    }
  }

  const isBarrage = messageType.startsWith(BARRAGE_PREFIX) || msg.type === 'text' || !messageType
  if (isBarrage) {
    const text = extractBarrageText(msg, extension)
    if (!text)
      return null
    return {
      kind: 'barrage',
      text,
      nick: user.nick,
      userId: user.userId,
      level: user.level || undefined,
      avatar: user.avatar || undefined,
      ...(decorations ? { decorations } : {}),
    }
  }

  // 未知类型兜底：带正文的以系统气泡上屏（用户接受噪音），完全无文本只能丢弃
  const fallbackText = extractBarrageText(msg, extension)
  if (!fallbackText)
    return null
  return {
    kind: 'system',
    text: fallbackText,
    nick: user.nick,
    userId: user.userId,
    level: user.level || undefined,
    avatar: user.avatar || undefined,
  }
}

/**
 * 归一入口：补上消息 ID（`uuid`，发送端认领自己那条回推时要靠它，见 isSelfEcho）。
 */
export function normalizePocketChatMessage(
  msg: Record<string, unknown>,
  liveId?: string,
): PocketChatMessage | null {
  const normalized = normalizePocketMessage(msg, liveId)
  // 入参可能是 null / 非对象（上游直接透传 SDK 消息），取 ID 前先挡一道
  const uuid = msg && typeof msg === 'object' ? strLoose(msg.uuid) : ''
  return normalized && uuid ? { ...normalized, uuid } : normalized
}

/** 本地乐观上屏的一条自发弹幕：认领依据是发送回执 + 发送者身份 */
export interface SelfEchoClaim {
  /** 发送回执里的消息 ID（主进程按「服务端沿用值 → 本地生成值」兜底，不会为空） */
  uuid: string
  /** 本人口袋 userId；取不到为空串 */
  userId: string
  /** 发出的正文（服务端可能改写，仅作次级判据） */
  text: string
}

/**
 * 判断到达的消息是否「自己刚发的那条」的回推。
 *
 * 只比正文会误吞别人的消息（「666」「哈哈哈哈」撞车极常见，撞上就把对方那条静默丢弃、
 * 气泡记在自己名下），故按强度依次比对：
 * 1. 消息 ID 相同（服务端回推沿用发送时的 ID）—— 唯一确定，正文被改写也认；
 * 2. ID 对不上时退回「正文相同 **且** 双方 userId 都有值并相等」；
 * 3. 其余（缺 ID 或缺 userId）一律不认领：宁可自己那条回显两次，也不吞别人的消息。
 */
export function isSelfEcho(
  // 回推报文可能整段缺身份字段，故这里放宽为可选
  message: { text: string, userId?: string, uuid?: string },
  claim: SelfEchoClaim,
): boolean {
  const messageUuid = strLoose(message.uuid)
  if (claim.uuid && messageUuid && claim.uuid === messageUuid)
    return true
  if (message.text !== claim.text)
    return false
  return !!claim.userId && claim.userId === strLoose(message.userId)
}
