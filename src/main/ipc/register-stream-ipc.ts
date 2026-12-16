import { openBilibiliCookieLogin } from '../bilibili/cookie-login'
import { clearBilibiliCookie, getBilibiliCookieStatus, saveBilibiliCookie } from '../bilibili/cookie-store'
import { clearBilibiliCookieValidationCache, validateBilibiliCookie } from '../bilibili/cookie-validate'
import { resetBilibiliDanmakuAuth } from '../bilibili/danmaku-session'
import { clearBilibiliFollowCache, getBilibiliFollowedLiveRooms } from '../bilibili/follow-list'
/**
 * 直播播放 IPC 通道注册：会话与 FFmpeg 转流进程的生命周期归 stream.ts，这里只接线。
 * 注意：createLiveStream 只登记会话并返回本地播放地址，真正的 FFmpeg 拉流由
 * http-server.ts 在播放器发起 HTTP 请求时才触发（拉流即占用端口与进程）。
 */
import { BilibiliLiveError, clearBilibiliLiveCache } from '../bilibili/live-playurl'
import { handleCreateBilibiliLiveStream, handleCreateLiveStream, handleStopLiveStream } from '../stream'
import { handleTraced } from './trace'

export function registerStreamIPC(): void {
  handleTraced('createLiveStream', (_event, rtmpUrl: string, liveId: string) =>
    handleCreateLiveStream(rtmpUrl, liveId))
  handleTraced('createBilibiliLiveStream', async (_event, roomId: number, liveId: string, forceRefresh?: boolean, qn?: number) => {
    try {
      const session = await handleCreateBilibiliLiveStream(roomId, liveId, forceRefresh === true, typeof qn === 'number' ? qn : undefined)
      return { ok: true, session }
    }
    catch (err) {
      if (!(err instanceof BilibiliLiveError))
        throw err
      return { ok: false, error: { code: err.code, message: err.message, retryAt: err.retryAt } }
    }
  })
  handleTraced('stopLiveStream', (_event, liveId: string) =>
    handleStopLiveStream(liveId))
  handleTraced('getBilibiliCookieStatus', () =>
    getBilibiliCookieStatus())
  handleTraced('openBilibiliCookieLogin', async () => {
    const status = await openBilibiliCookieLogin()
    if (status) {
      clearBilibiliCookieValidationCache()
      clearBilibiliLiveCache()
      clearBilibiliFollowCache()
      resetBilibiliDanmakuAuth()
    }
    return status
  })
  handleTraced('validateBilibiliCookie', () =>
    validateBilibiliCookie())
  handleTraced('saveBilibiliCookie', async (_event, cookie: string) => {
    const status = await saveBilibiliCookie(cookie)
    clearBilibiliCookieValidationCache()
    clearBilibiliLiveCache()
    clearBilibiliFollowCache()
    resetBilibiliDanmakuAuth()
    return status
  })
  handleTraced('clearBilibiliCookie', async () => {
    const status = await clearBilibiliCookie()
    clearBilibiliCookieValidationCache()
    clearBilibiliLiveCache()
    clearBilibiliFollowCache()
    resetBilibiliDanmakuAuth()
    return status
  })
  handleTraced('getBilibiliFollowedLiveRooms', (_event, force?: boolean) =>
    getBilibiliFollowedLiveRooms(force === true))
}
