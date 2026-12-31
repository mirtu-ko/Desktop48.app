/**
 * 应用配置的键 / 类型 / 默认值，唯一来源（主进程、preload 契约、渲染端共用）。
 * 「未设置」= 缺失 / 空串 / 非字符串，一律按默认值生效。
 */

/** 弹幕摆放：video = 画面内；left = 移到左侧黑边（黑边不够宽会自动回落 video） */
export type DanmakuPlacement = 'video' | 'left'

/** 弹幕堆叠容量，同时也是可设置的最大驻留条数 */
export const MAX_DANMAKU_ITEMS = 30

/** 关闭主窗口的行为（仅 Windows 托盘模式生效）：on = 最小化到托盘；off = 按原逻辑关闭退出 */
export type TrayOnClose = 'on' | 'off'

/** 独立播放窗置顶策略：always = 始终置顶；playing = 仅播放时置顶；never = 从不置顶 */
export type FloatTopmost = 'always' | 'playing' | 'never'

/** 房间消息字号档位：紧凑 / 标准 / 大（房间聊天流与私信共用一套） */
export type MessageFontSize = 'compact' | 'normal' | 'large'

/** 公演直播源：pocket = 48 官方流（默认）；bilibili = 优先 B 站官方直播间并回落 48 源 */
export type ShowLiveSource = 'pocket' | 'bilibili'

/** 弹幕显示开关取值：on = 显示（默认）；off = 隐藏/关闭 */
export type DanmakuDisplayToggle = 'on' | 'off'

/** 房间消息显示开关取值：on = 显示（默认）；off = 隐藏/关闭 */
export type RoomMessageDisplayToggle = 'on' | 'off'

/** 外观主题：system = 跟随系统（默认）；light = 浅色；dark = 深色 */
export type ThemeMode = 'system' | 'light' | 'dark'

export const THEME_MODE_OPTIONS: readonly { value: ThemeMode, label: string }[] = [
  { value: 'system', label: '跟随系统' },
  { value: 'light', label: '浅色' },
  { value: 'dark', label: '深色' },
]

/** 弹幕显示可单独控制的四项键名 */
export type DanmakuDisplayKey
  = | 'danmakuShowBadges'
    | 'danmakuShowSkins'
    | 'danmakuShowEntryEffects'
    | 'danmakuShowGiftEffects'

export const DANMAKU_DISPLAY_KEYS: readonly DanmakuDisplayKey[] = [
  'danmakuShowBadges',
  'danmakuShowSkins',
  'danmakuShowEntryEffects',
  'danmakuShowGiftEffects',
]

/** 房间消息可单独控制的装饰键名（字号由 messageFontSize 独立控制） */
export type RoomMessageDisplayKey
  = | 'roomMessageShowAvatarFrames'
    | 'roomMessageShowBubbleSkins'
    | 'roomMessageShowBackground'

export const ROOM_MESSAGE_DISPLAY_KEYS: readonly RoomMessageDisplayKey[] = [
  'roomMessageShowAvatarFrames',
  'roomMessageShowBubbleSkins',
  'roomMessageShowBackground',
]

/**
 * 每个配置键的生效值类型。
 * 用映射类型而不是 `Record<ConfigKey, string>`：`getConfig('danmakuPlacement')` 直接拿到
 * `'video' | 'left'`，消费侧不必再到处做运行时收窄；路径类仍是 string（空串表示未配置）。
 */
export interface AppConfigTypes {
  downloadDirectory: string
  ffmpegDirectory: string
  danmakuPlacement: DanmakuPlacement
  danmakuRetainedCount: string
  trayOnClose: TrayOnClose
  floatTopmost: FloatTopmost
  messageFontSize: MessageFontSize
  showLiveSource: ShowLiveSource
  danmakuShowBadges: DanmakuDisplayToggle
  danmakuShowSkins: DanmakuDisplayToggle
  danmakuShowEntryEffects: DanmakuDisplayToggle
  danmakuShowGiftEffects: DanmakuDisplayToggle
  roomMessageShowAvatarFrames: RoomMessageDisplayToggle
  roomMessageShowBubbleSkins: RoomMessageDisplayToggle
  roomMessageShowBackground: RoomMessageDisplayToggle
  themeMode: ThemeMode
}

/** 配置生效值类型：init() 补齐默认值后读取不会缺键 */
export type AppConfig = AppConfigTypes

/** 配置的合法键（固定集合，IPC 侧以运行时校验防渲染端乱传） */
export type ConfigKey = keyof AppConfigTypes

/** 各键初始默认值：init() 缺项补齐并写盘（仅此一处写默认值） */
export const CONFIG_DEFAULTS: AppConfig = {
  /** 空串表示「未配置」：下载前由 use-download-guard 提示用户去设置页配置 */
  downloadDirectory: '',
  /** 空串表示「未配置」：首次启动由 Initialize 引导下载/选择 ffmpeg */
  ffmpegDirectory: '',
  /** 弹幕摆放偏好：竖屏直播是否移到左侧黑边，默认留在画面内 */
  danmakuPlacement: 'video',
  /** 旧版常驻条数配置键：直播与回放已统一改为常驻滚动流，仅保留键位兼容旧配置文件 */
  danmakuRetainedCount: '0',
  /** 关闭主窗口是否最小化到 Windows 系统托盘 */
  trayOnClose: 'on',
  /** 独立播放窗置顶策略：默认沿用「播放中置顶、暂停让出层级」 */
  floatTopmost: 'playing',
  /** 房间消息字号：标准档 = 与重构前硬编码的 13px 完全一致 */
  messageFontSize: 'normal',
  /** 公演直播源：默认沿用 48 官方流 */
  showLiveSource: 'pocket',
  /** 弹幕徽章（粉丝牌/名牌/榜单标/头衔徽章）：默认显示 */
  danmakuShowBadges: 'on',
  /** 弹幕气泡皮肤：默认显示 */
  danmakuShowSkins: 'on',
  /** 直播进场特效横幅：默认显示 */
  danmakuShowEntryEffects: 'on',
  /** 直播全屏礼物特效：默认显示 */
  danmakuShowGiftEffects: 'on',
  /** 房间消息头像框：默认关闭 */
  roomMessageShowAvatarFrames: 'off',
  /** 房间消息气泡皮肤：默认关闭 */
  roomMessageShowBubbleSkins: 'off',
  /** 房间消息背景：默认关闭（无自定义背景时使用应用默认背景） */
  roomMessageShowBackground: 'off',
  /** 外观主题：默认跟随系统 */
  themeMode: 'system',
}

/** 枚举型配置的合法取值：载入与写入两侧共用，拦住脏值落盘 */
export const CONFIG_ENUMS: Partial<Record<ConfigKey, readonly string[]>> = {
  danmakuPlacement: ['video', 'left'],
  danmakuRetainedCount: Array.from({ length: MAX_DANMAKU_ITEMS + 1 }, (_, count) => String(count)),
  trayOnClose: ['on', 'off'],
  floatTopmost: ['always', 'playing', 'never'],
  messageFontSize: ['compact', 'normal', 'large'],
  showLiveSource: ['pocket', 'bilibili'],
  danmakuShowBadges: ['on', 'off'],
  danmakuShowSkins: ['on', 'off'],
  danmakuShowEntryEffects: ['on', 'off'],
  danmakuShowGiftEffects: ['on', 'off'],
  roomMessageShowAvatarFrames: ['on', 'off'],
  roomMessageShowBubbleSkins: ['on', 'off'],
  roomMessageShowBackground: ['on', 'off'],
  themeMode: ['system', 'light', 'dark'],
}

/**
 * 消息字号档位的展示表：设置页分段控件与 CSS 变量注入都读这一份，
 * 避免 UI 上的「大」和实际 px 各自漂移。px 是正文基准，其余刻度在 app.scss 里从它派生。
 */
export const MESSAGE_FONT_TIERS: readonly { value: MessageFontSize, label: string, px: number }[] = [
  { value: 'compact', label: '紧凑', px: 12 },
  { value: 'normal', label: '标准', px: 13 },
  { value: 'large', label: '大', px: 15 },
]

/** 档位 → 正文字号（px）。旧库 / 手改配置里的未知取值按标准档 */
export function messageFontPx(value: unknown): number {
  return MESSAGE_FONT_TIERS.find(tier => tier.value === value)?.px ?? 13
}

/** 取值收窄：跨 IPC 传来的裸字符串与旧配置都靠它兜住 */
export function isFloatTopmost(value: unknown): value is FloatTopmost {
  return value === 'always' || value === 'playing' || value === 'never'
}

export function isThemeMode(value: unknown): value is ThemeMode {
  return value === 'system' || value === 'light' || value === 'dark'
}

export function isDanmakuDisplayKey(key: unknown): key is DanmakuDisplayKey {
  return typeof key === 'string' && (DANMAKU_DISPLAY_KEYS as readonly string[]).includes(key)
}

export function isRoomMessageDisplayKey(key: unknown): key is RoomMessageDisplayKey {
  return typeof key === 'string' && (ROOM_MESSAGE_DISPLAY_KEYS as readonly string[]).includes(key)
}

/** 键校验。必须用 hasOwn：`in` 会沿原型链放行 `'toString'` 这类键 */
export function isConfigKey(value: unknown): value is ConfigKey {
  return typeof value === 'string' && Object.hasOwn(CONFIG_DEFAULTS, value)
}

/** 键校验的断言版：IPC 入口与读取侧共用，失败即抛 */
export function assertConfigKey(key: unknown): asserts key is ConfigKey {
  if (!isConfigKey(key))
    throw new Error(`Invalid config key: ${String(key)}`)
}

/** 枚举型配置的取值校验：未登记取值集合的键（路径类）不受限；空串仍算「未设置」由读取侧兜底 */
export function isConfigValueAllowed(key: ConfigKey, value: string): boolean {
  const allowed = CONFIG_ENUMS[key]
  return !allowed || allowed.includes(value)
}

/**
 * 运行时收窄：未知键 / 非字符串 / 未登记的枚举取值一律抛错。配置值的唯一收窄口——
 * IPC 传来的裸字符串与旧库脏值都走这里，通过后可直接赋值给 `AppConfig[K]`，调用方无需断言。
 */
export function parseConfigValue<K extends ConfigKey>(key: K, raw: unknown): AppConfig[K] {
  assertConfigKey(key)
  if (typeof raw !== 'string' || !isConfigValueAllowed(key, raw))
    throw new Error(`Invalid config value for ${key}: ${String(raw)}`)
  return raw as AppConfig[K]
}
