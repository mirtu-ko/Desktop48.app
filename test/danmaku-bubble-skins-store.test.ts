import type { PocketBubbleSkin } from '../src/preload/ipc-contract'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { ensureDanmakuBubbleSkin, getDanmakuBubbleSkin, resetDanmakuBubbleSkins } from '../src/renderer/src/stores/danmaku-bubble-skins'

const { debugLogMock, pocketBubbleSkinMock } = vi.hoisted(() => ({
  debugLogMock: vi.fn(),
  pocketBubbleSkinMock: vi.fn(),
}))
vi.mock('@renderer/utils/debug', () => ({ debugLog: debugLogMock }))

const skin: PocketBubbleSkin = {
  image: 'data:image/png;base64,AAAA',
  scale: 3,
  textColor: 'ffffff',
  nickColor: 'ffffff',
  insets: { top: 0, left: 0, bottom: 0, right: 0 },
  minSize: { width: 0, height: 0 },
}

function stubMainApi() {
  vi.stubGlobal('window', { mainAPI: { pocketBubbleSkin: pocketBubbleSkinMock } })
}

describe('stores/danmaku-bubble-skins', () => {
  beforeEach(() => {
    resetDanmakuBubbleSkins()
    pocketBubbleSkinMock.mockReset()
    stubMainApi()
  })

  afterEach(() => {
    vi.unstubAllGlobals()
    resetDanmakuBubbleSkins()
  })

  it('按归一 URL 去重：并发 ensure 只调一次主进程；完成后 get 命中', async () => {
    let resolve!: (value: PocketBubbleSkin | null) => void
    pocketBubbleSkinMock.mockImplementationOnce(() => new Promise((res) => {
      resolve = res
    }))
    ensureDanmakuBubbleSkin('/backstage/x.zip')
    ensureDanmakuBubbleSkin('https://source.48.cn/backstage/x.zip')
    expect(pocketBubbleSkinMock).toHaveBeenCalledTimes(1)
    expect(pocketBubbleSkinMock).toHaveBeenCalledWith('https://source.48.cn/backstage/x.zip')
    // loading 期间回落默认气泡
    expect(getDanmakuBubbleSkin('/backstage/x.zip')).toBeUndefined()
    resolve(skin)
    await Promise.resolve()
    await Promise.resolve()
    expect(getDanmakuBubbleSkin('/backstage/x.zip')).toEqual(skin)
    ensureDanmakuBubbleSkin('/backstage/x.zip')
    expect(pocketBubbleSkinMock).toHaveBeenCalledTimes(1)
  })

  it('主进程返回 null / reject：记失败、不重试、回落默认', async () => {
    pocketBubbleSkinMock.mockResolvedValueOnce(null)
    ensureDanmakuBubbleSkin('https://source.48.cn/a.zip')
    await Promise.resolve()
    await Promise.resolve()
    expect(getDanmakuBubbleSkin('https://source.48.cn/a.zip')).toBeUndefined()
    ensureDanmakuBubbleSkin('https://source.48.cn/a.zip')
    expect(pocketBubbleSkinMock).toHaveBeenCalledTimes(1)

    pocketBubbleSkinMock.mockRejectedValueOnce(new Error('boom'))
    ensureDanmakuBubbleSkin('https://source.48.cn/b.zip')
    await Promise.resolve()
    await Promise.resolve()
    expect(getDanmakuBubbleSkin('https://source.48.cn/b.zip')).toBeUndefined()
    ensureDanmakuBubbleSkin('https://source.48.cn/b.zip')
    expect(pocketBubbleSkinMock).toHaveBeenCalledTimes(2)
    expect(debugLogMock).toHaveBeenCalled()
  })

  it('没有 mainAPI（无 Electron 环境）时静默失败，不抛错', () => {
    vi.stubGlobal('window', {})
    ensureDanmakuBubbleSkin('/backstage/c.zip')
    expect(pocketBubbleSkinMock).not.toHaveBeenCalled()
    expect(getDanmakuBubbleSkin('/backstage/c.zip')).toBeUndefined()
  })
})
