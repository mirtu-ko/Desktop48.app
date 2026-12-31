import { describe, expect, expectTypeOf, it } from 'vitest'
import { CONFIG_DEFAULTS, CONFIG_ENUMS, DANMAKU_DISPLAY_KEYS, isConfigKey, isConfigValueAllowed, isDanmakuDisplayKey, isFloatTopmost, isRoomMessageDisplayKey, isThemeMode, MESSAGE_FONT_TIERS, messageFontPx, parseConfigValue, ROOM_MESSAGE_DISPLAY_KEYS, THEME_MODE_OPTIONS } from '../src/common/app-config'

describe('parseConfigValue（配置值运行时收窄）', () => {
  it('枚举型键：登记过的取值原样返回，并收窄成精确类型', () => {
    const placement = parseConfigValue('danmakuPlacement', 'left')
    expect(placement).toBe('left')
    // 收窄后不是宽泛的 string：调用方不需要再断言
    expectTypeOf(placement).toEqualTypeOf<'video' | 'left'>()
  })

  it('枚举型键：未登记的取值抛错，不落库', () => {
    expect(() => parseConfigValue('floatTopmost', 'sometimes')).toThrow('Invalid config value for floatTopmost')
    expect(() => parseConfigValue('trayOnClose', 'maybe')).toThrow('Invalid config value for trayOnClose')
  })

  it('公演直播源：默认 pocket，只接受 pocket / bilibili', () => {
    expect(CONFIG_DEFAULTS.showLiveSource).toBe('pocket')
    expect(parseConfigValue('showLiveSource', 'bilibili')).toBe('bilibili')
    expect(parseConfigValue('showLiveSource', 'pocket')).toBe('pocket')
    expect(() => parseConfigValue('showLiveSource', 'other')).toThrow('Invalid config value for showLiveSource')
    expect(CONFIG_ENUMS.showLiveSource).toEqual(['pocket', 'bilibili'])
  })

  it('路径类键：任意字符串通过（空串表示未配置，由读取侧兜底）', () => {
    expect(parseConfigValue('downloadDirectory', '/tmp/downloads')).toBe('/tmp/downloads')
    expect(parseConfigValue('ffmpegDirectory', '')).toBe('')
  })

  it('非字符串一律拒绝', () => {
    expect(() => parseConfigValue('downloadDirectory', 42)).toThrow('Invalid config value')
    expect(() => parseConfigValue('downloadDirectory', null)).toThrow('Invalid config value')
  })

  it('未知键拒绝，含原型链上的键名', () => {
    expect(() => parseConfigValue('toString' as never, 'x')).toThrow('Invalid config key')
    expect(() => parseConfigValue('constructor' as never, 'x')).toThrow('Invalid config key')
    expect(() => parseConfigValue('userAgent' as never, 'x')).toThrow('Invalid config key')
  })
})

/** 键 / 取值校验的纯函数：主进程 init 与 IPC 入口共用同一套判定 */
describe('配置校验辅助函数', () => {
  it('isConfigKey 只认固定集合内的自有键', () => {
    for (const key of Object.keys(CONFIG_DEFAULTS))
      expect(isConfigKey(key)).toBe(true)
    expect(isConfigKey('toString')).toBe(false)
    expect(isConfigKey('')).toBe(false)
    expect(isConfigKey(undefined)).toBe(false)
  })

  it('isConfigValueAllowed：未登记取值集合的键不受限，枚举键只认登记值', () => {
    expect(isConfigValueAllowed('downloadDirectory', '')).toBe(true)
    expect(isConfigValueAllowed('downloadDirectory', '/any/path')).toBe(true)
    expect(isConfigValueAllowed('danmakuPlacement', 'left')).toBe(true)
    expect(isConfigValueAllowed('danmakuPlacement', 'right')).toBe(false)
  })

  it('isFloatTopmost 收窄裸字符串', () => {
    expect(isFloatTopmost('playing')).toBe(true)
    expect(isFloatTopmost('legacy')).toBe(false)
    expect(isFloatTopmost(null)).toBe(false)
  })
})

/** 消息字号：档位表是「UI 文案 / 配置枚举 / 实际 px」的唯一来源，三者不许各说各话 */
describe('消息字号档位', () => {
  it('三档分别映射到 12 / 13 / 15，且与 CONFIG_ENUMS 登记值一致', () => {
    expect(MESSAGE_FONT_TIERS.map(tier => tier.value)).toEqual(['compact', 'normal', 'large'])
    expect(MESSAGE_FONT_TIERS.map(tier => tier.px)).toEqual([12, 13, 15])
    expect(CONFIG_ENUMS.messageFontSize).toEqual(MESSAGE_FONT_TIERS.map(tier => tier.value))
  })

  it('默认标准档与重构前的硬编码正文字号一致', () => {
    expect(CONFIG_DEFAULTS.messageFontSize).toBe('normal')
    expect(messageFontPx(CONFIG_DEFAULTS.messageFontSize)).toBe(13)
  })

  it('messageFontPx 对旧库脏值 / 未知档位回落标准档', () => {
    expect(messageFontPx('compact')).toBe(12)
    expect(messageFontPx('large')).toBe(15)
    expect(messageFontPx('huge')).toBe(13)
    expect(messageFontPx(undefined)).toBe(13)
    expect(messageFontPx(15)).toBe(13)
  })

  it('配置值校验：只认三档，写入前拦住非法值', () => {
    expect(parseConfigValue('messageFontSize', 'large')).toBe('large')
    expect(() => parseConfigValue('messageFontSize', 'huge')).toThrow('Invalid config value for messageFontSize')
    expect(isConfigValueAllowed('messageFontSize', 'compact')).toBe(true)
    expect(isConfigValueAllowed('messageFontSize', '15px')).toBe(false)
  })
})

describe('弹幕显示独立开关配置', () => {
  it('四项开关默认全开且仅接受 on / off', () => {
    for (const key of DANMAKU_DISPLAY_KEYS) {
      expect(isDanmakuDisplayKey(key)).toBe(true)
      expect(CONFIG_DEFAULTS[key]).toBe('on')
      expect(CONFIG_ENUMS[key]).toEqual(['on', 'off'])
      expect(parseConfigValue(key, 'off')).toBe('off')
      expect(parseConfigValue(key, 'on')).toBe('on')
      expect(() => parseConfigValue(key, 'yes')).toThrow(`Invalid config value for ${key}`)
    }
    expect(isDanmakuDisplayKey('danmakuPlacement')).toBe(false)
  })
})

describe('房间消息显示独立开关配置', () => {
  it('头像框 / 气泡皮肤 / 房间背景默认关闭且仅接受 on / off', () => {
    expect(ROOM_MESSAGE_DISPLAY_KEYS).toEqual(['roomMessageShowAvatarFrames', 'roomMessageShowBubbleSkins', 'roomMessageShowBackground'])
    for (const key of ROOM_MESSAGE_DISPLAY_KEYS) {
      expect(isRoomMessageDisplayKey(key)).toBe(true)
      expect(CONFIG_DEFAULTS[key]).toBe('off')
      expect(CONFIG_ENUMS[key]).toEqual(['on', 'off'])
      expect(parseConfigValue(key, 'off')).toBe('off')
      expect(() => parseConfigValue(key, 'yes')).toThrow(`Invalid config value for ${key}`)
    }
    expect(isRoomMessageDisplayKey('roomMessageShowFont')).toBe(false)
  })
})

describe('外观主题配置（themeMode）', () => {
  it('默认跟随系统，选项顺序与 CONFIG_ENUMS 一致', () => {
    expect(CONFIG_DEFAULTS.themeMode).toBe('system')
    expect(THEME_MODE_OPTIONS.map(item => item.value)).toEqual(['system', 'light', 'dark'])
    expect(CONFIG_ENUMS.themeMode).toEqual(THEME_MODE_OPTIONS.map(item => item.value))
  })

  it('isThemeMode 与 parseConfigValue 严格收窄合法值', () => {
    expect(isThemeMode('system')).toBe(true)
    expect(isThemeMode('light')).toBe(true)
    expect(isThemeMode('dark')).toBe(true)
    expect(isThemeMode('auto')).toBe(false)
    expect(isThemeMode(null)).toBe(false)

    expect(parseConfigValue('themeMode', 'dark')).toBe('dark')
    expect(parseConfigValue('themeMode', 'light')).toBe('light')
    expect(() => parseConfigValue('themeMode', 'auto')).toThrow('Invalid config value for themeMode')
  })
})
