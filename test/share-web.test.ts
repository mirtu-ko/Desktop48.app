import { runInNewContext, Script } from 'node:vm'
import { describe, expect, it } from 'vitest'
import { buildPocketShareBridgePayload, buildShareWebPreloadSource, isHttpWebUrl, isPocketShareWebUrl } from '../src/common/share-web'

describe('share-web / 受信任 H5 与桥接载荷', () => {
  it('仅 https 的 h5.48.cn 走应用内分享窗；其他站点 / 协议不进桥接', () => {
    expect(isPocketShareWebUrl('https://h5.48.cn/2026apppage/christmas/report_star.html?starId=103679171')).toBe(true)
    expect(isPocketShareWebUrl('http://h5.48.cn/a')).toBe(false)
    expect(isPocketShareWebUrl('https://h5.48.cn.evil.example/a')).toBe(false)
    expect(isPocketShareWebUrl('https://evil.example/?next=h5.48.cn')).toBe(false)
    expect(isPocketShareWebUrl('file:///etc/passwd')).toBe(false)
    expect(isPocketShareWebUrl('not a url')).toBe(false)
  })

  it('外链放行判定只认 http(s)', () => {
    expect(isHttpWebUrl('https://www.48.cn/')).toBe(true)
    expect(isHttpWebUrl('http://example.com/')).toBe(true)
    expect(isHttpWebUrl('javascript:alert(1)')).toBe(false)
    expect(isHttpWebUrl('')).toBe(false)
  })

  it('桥接载荷按官方 H5 期望的 snhUserInfo 形状组装，并保留完整 token', () => {
    const payload = buildPocketShareBridgePayload(
      { userId: '8694792232', nickname: 'Mirtu', avatar: '/a.jpg' },
      'secret-token',
      { appName: 'pocket48', appVersion: '7.1.44' },
    )
    expect(payload.appInfo).toMatchObject({ appName: 'pocket48', appVersion: '7.1.44', os: 'android' })
    expect(payload.userInfo.token).toBe('secret-token')
    expect(payload.userInfo.userInfo).toMatchObject({
      userId: '8694792232',
      nickname: 'Mirtu',
      nickName: 'Mirtu',
      avatar: '/a.jpg',
      roleId: 1,
    })
    expect(payload.userInfo.userInfo.bigSmallInfo.bigUserInfo.userId).toBe('8694792232')
  })

  it('preload 源码可解析，并带桌面滚轮 / 鼠标拖动转滚动与触摸事件兼容', () => {
    const source = buildShareWebPreloadSource('payload-channel', 'nav-channel')

    expect(() => new Script(source)).not.toThrow()
    expect(source).toContain('ipcRenderer.sendSync(\'payload-channel\')')
    expect(source).toContain('ipcRenderer.send(\'nav-channel\', target)')
    expect(source).toContain('addEventListener(\'wheel\'')
    expect(source).toContain('addEventListener(\'mousedown\'')
    expect(source).toContain('dispatchTouch(\'touchstart\'')
    expect(source).toContain('dispatchTouch(\'touchmove\'')
    expect(source).toContain('dispatchTouch(\'touchend\'')
  })

  it('preload 可在最小 electron / DOM 环境执行（IIFE 不会被上一句调用吞掉）', () => {
    const source = buildShareWebPreloadSource('payload-channel', 'nav-channel')
    const exposed: Record<string, unknown> = {}
    const sandbox = {
      require: (name: string) => {
        if (name !== 'electron')
          throw new Error(`unexpected require: ${name}`)
        return {
          contextBridge: {
            exposeInMainWorld: (key: string, value: unknown) => {
              exposed[key] = value
            },
          },
          ipcRenderer: { sendSync: () => null, send: () => {} },
        }
      },
      window: { addEventListener: () => {} },
      document: {},
      setTimeout,
      clearTimeout,
    }

    expect(() => runInNewContext(source, sandbox)).not.toThrow()
    expect(exposed.ontouchstart).toBeNull()
    const bridge = exposed._dsbridge as { call: (method: string, args: string) => string }
    expect(JSON.parse(bridge.call('snhAppInfo', '{}'))).toEqual({ data: JSON.stringify({}) })
  })
})
