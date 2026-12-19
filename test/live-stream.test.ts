import { describe, expect, it } from 'vitest'
import { isHlsSourceUrl } from '../src/renderer/src/composables/use-playback-engine'
import {
  BilibiliStreamError,
  buildPlaybackUrl,
  describeLoadFailure,
  getRiskRetryDelayMs,
  getStreamRetryDelay,
  isBilibiliQnUnavailable,
  isEndedLiveDetail,
  isLiveEndedMessage,
  isLiveRemovedMessage,
  isPlaybackStarving,
  isRetryableStreamError,
  isRiskCooldownError,
  nextRetryAttempt,
  normalizeCarouselTime,
  pickPreferredStream,
  pickPreferredVodStream,
  readPlaybackProgress,
  resolveBilibiliQnCap,
  resolveCarouselImages,
  resolveRecordSourceUrl,
} from '../src/renderer/src/utils/live-stream'

describe('pickPreferredStream（开放公演流选择）', () => {
  it('优先选高清流（streamType 2）', () => {
    const streams = [
      { streamPath: '/low.flv', streamType: 1 },
      { streamPath: '/hd.flv', streamType: 2 },
    ]
    expect(pickPreferredStream(streams)?.streamPath).toBe('/hd.flv')
  })

  it('无高清时取第一条有地址的流', () => {
    const streams = [
      { streamPath: '', streamType: 2 },
      { streamPath: '/only.flv', streamType: 1 },
    ]
    expect(pickPreferredStream(streams)?.streamPath).toBe('/only.flv')
  })

  it('空列表 / undefined 返回 null', () => {
    expect(pickPreferredStream([])).toBeNull()
    expect(pickPreferredStream(undefined)).toBeNull()
  })
})

describe('pickPreferredVodStream（开放公演回放流选择）', () => {
  it('优先超清（streamType 3），回落高清（2）', () => {
    const streams = [
      { streamPath: '/hd.flv', streamType: 2 },
      { streamPath: '/uhd.flv', streamType: 3 },
    ]
    expect(pickPreferredVodStream(streams)?.streamPath).toBe('/uhd.flv')
    expect(pickPreferredVodStream([
      { streamPath: '/hd.flv', streamType: 2 },
      { streamPath: '/low.flv', streamType: 1 },
    ])?.streamPath).toBe('/hd.flv')
  })

  it('只有无类型流时取第一条有地址的流', () => {
    expect(pickPreferredVodStream([{ streamPath: '/any.flv', streamType: 0 }])?.streamPath).toBe('/any.flv')
  })

  it('全空返回 null', () => {
    expect(pickPreferredVodStream([{ streamPath: '', streamType: 3 }])).toBeNull()
    expect(pickPreferredVodStream(undefined)).toBeNull()
  })
})

describe('buildPlaybackUrl（本地 FLV 播放地址）', () => {
  it('拼接防缓存时间戳与重启序号', () => {
    expect(buildPlaybackUrl('http://127.0.0.1:8080/live/a.flv', 3, 1000)).toBe(
      'http://127.0.0.1:8080/live/a.flv?t=1000&r=3',
    )
  })

  it('默认使用当前时间', () => {
    const url = buildPlaybackUrl('http://x/a.flv', 1)
    expect(url).toMatch(/^http:\/\/x\/a\.flv\?t=\d+&r=1$/)
  })
})

describe('normalizeCarouselTime（轮播间隔归一化）', () => {
  it('合法值原样返回', () => {
    expect(normalizeCarouselTime(8000)).toBe(8000)
    expect(normalizeCarouselTime('6000')).toBe(6000)
  })

  it('缺省 / 非法值回退 5 秒', () => {
    expect(normalizeCarouselTime(undefined)).toBe(5000)
    expect(normalizeCarouselTime(null)).toBe(5000)
    expect(normalizeCarouselTime('')).toBe(5000)
    expect(normalizeCarouselTime('abc')).toBe(5000)
    expect(normalizeCarouselTime(-1)).toBe(5000)
  })
})

describe('resolveCarouselImages（轮播图列表）', () => {
  const toUrl = (u: string) => `https://cdn/${u}`

  it('非电台模式返回空数组', () => {
    expect(resolveCarouselImages(false, ['a.jpg'], 'cover.jpg', toUrl)).toEqual([])
  })

  it('接口返回 carousels 时逐个转 URL', () => {
    expect(resolveCarouselImages(true, ['a.jpg', 'b.jpg'], 'cover.jpg', toUrl)).toEqual([
      'https://cdn/a.jpg',
      'https://cdn/b.jpg',
    ])
  })

  it('无 carousels 时回退封面图单张', () => {
    expect(resolveCarouselImages(true, undefined, 'cover.jpg', toUrl)).toEqual(['https://cdn/cover.jpg'])
    expect(resolveCarouselImages(true, [], '', toUrl)).toEqual([])
  })
})

describe('nextRetryAttempt（重试决策）', () => {
  it('未达上限返回下一次序号', () => {
    expect(nextRetryAttempt(0, 3)).toBe(1)
    expect(nextRetryAttempt(2, 3)).toBe(3)
  })

  it('已达上限返回 null（交给耗尽处理）', () => {
    expect(nextRetryAttempt(3, 3)).toBeNull()
    expect(nextRetryAttempt(4, 3)).toBeNull()
  })
})
describe('直播终结业务文案分流', () => {
  it('两类文案分流：下播进结束卡，删除才关窗', () => {
    expect(isLiveEndedMessage('回放生成中')).toBe(true)
    expect(isLiveEndedMessage('该成员直播已被删除')).toBe(false)
    expect(isLiveRemovedMessage('该成员直播已被删除')).toBe(true)
    expect(isLiveRemovedMessage('回放生成中')).toBe(false)
  })

  it('网络/参数/普通业务错误两类都不命中', () => {
    expect(isLiveEndedMessage('参数错误')).toBe(false)
    expect(isLiveRemovedMessage('参数错误')).toBe(false)
    expect(isLiveEndedMessage('网络请求失败')).toBe(false)
    expect(isLiveRemovedMessage('网络请求失败')).toBe(false)
    expect(isLiveEndedMessage('')).toBe(false)
    expect(isLiveRemovedMessage('')).toBe(false)
  })
})

describe('isEndedLiveDetail（详情状态判决）', () => {
  const streaming = { review: false, playStreamPath: 'rtmp://idol.tv.48.cn/live/abc' }

  it('user 源下播后 review=true 或 VOD 地址判为结束', () => {
    expect(isEndedLiveDetail({ review: true, playStreamPath: 'https://idol-vod.48.cn/a.m3u8' }, 'user')).toBe(true)
    expect(isEndedLiveDetail({ review: true, playStreamPath: 'rtmp://idol.tv.48.cn/live/abc' }, 'user')).toBe(true)
    expect(isEndedLiveDetail({ review: false, playStreamPath: 'https://idol-vod.48.cn/a.m3u8' }, 'user')).toBe(true)
  })

  it('进行中 rtmp + review=false 不判结束', () => {
    expect(isEndedLiveDetail(streaming, 'user')).toBe(false)
  })

  it('地址缺失或异常协议不判结束（留给重试链）', () => {
    expect(isEndedLiveDetail({ review: false, playStreamPath: '' }, 'user')).toBe(false)
    expect(isEndedLiveDetail({ review: false, playStreamPath: 'ftp://x/a.flv' }, 'user')).toBe(false)
  })

  it('open 源恒不判结束（详情归一后 review 恒 true）', () => {
    expect(isEndedLiveDetail({ review: true, playStreamPath: 'https://vod/abc.m3u8' }, 'open')).toBe(false)
    expect(isEndedLiveDetail({ review: true, playStreamPath: 'rtmp://live/abc' }, 'open')).toBe(false)
  })
})

describe('resolveRecordSourceUrl（录制取源判决）', () => {
  it('仍在直播中的 rtmp 地址原样返回', () => {
    expect(resolveRecordSourceUrl({ review: false, playStreamPath: 'rtmp://idol.tv.48.cn/live/abc' }, 'user'))
      .toBe('rtmp://idol.tv.48.cn/live/abc')
  })

  it('下播后的回放 VOD 返回空串，表示应结束录制', () => {
    expect(resolveRecordSourceUrl({ review: true, playStreamPath: 'https://idol-vod.48.cn/a.m3u8' }, 'user')).toBe('')
    expect(resolveRecordSourceUrl({ review: true, playStreamPath: 'rtmp://idol.tv.48.cn/live/abc' }, 'user')).toBe('')
    expect(resolveRecordSourceUrl({ review: false, playStreamPath: 'https://idol-vod.48.cn/a.m3u8' }, 'user')).toBe('')
  })

  it('暂时拿不到地址返回 null（交给主进程按无人应答回退旧地址）', () => {
    expect(resolveRecordSourceUrl({ review: false, playStreamPath: '' }, 'user')).toBeNull()
    expect(resolveRecordSourceUrl({ review: false, playStreamPath: '' }, 'open')).toBeNull()
  })

  it('open 源恒不判结束，直播流地址照常返回', () => {
    expect(resolveRecordSourceUrl({ review: true, playStreamPath: 'rtmp://live/abc' }, 'open')).toBe('rtmp://live/abc')
  })
})

describe('describeLoadFailure（失败卡文案）', () => {
  it('三种来源都有完整文案与操作入口', () => {
    for (const kind of ['stream', 'detail', 'offline'] as const) {
      const view = describeLoadFailure(kind)
      expect(view.title).not.toBe('')
      expect(view.hint).not.toBe('')
      expect(view.action).not.toBe('')
    }
  })

  it('离线单独说明会自动重连，其余两种只给重试入口', () => {
    expect(describeLoadFailure('offline').title).toBe('网络连接已断开')
    expect(describeLoadFailure('offline').hint).toContain('自动')
    expect(describeLoadFailure('stream').title).toBe('直播暂时无法加载')
    expect(describeLoadFailure('detail').hint).toContain('直播信息')
  })
})

describe('isHlsSourceUrl（HLS 播放地址识别）', () => {
  it('识别普通及带 query/hash 防盗链参数的 .m3u8 地址', () => {
    expect(isHlsSourceUrl('https://idol-vod.48.cn/live/abc.m3u8')).toBe(true)
    expect(isHlsSourceUrl('https://idol-vod.48.cn/live/abc.m3u8?wsSecret=123&wsTime=456')).toBe(true)
    expect(isHlsSourceUrl('https://idol-vod.48.cn/live/abc.m3u8#t=10')).toBe(true)
    expect(isHlsSourceUrl('https://idol-vod.48.cn/live/abc.M3U8?token=xyz#part')).toBe(true)
  })

  it('兼容非法 URL 或相对路径形式', () => {
    expect(isHlsSourceUrl('/vod/replay.m3u8?sign=abc#top')).toBe(true)
    expect(isHlsSourceUrl('replay.m3u8')).toBe(true)
  })

  it('非 HLS 地址返回 false（即使 query 中包含 .m3u8 字样）', () => {
    expect(isHlsSourceUrl('https://idol-vod.48.cn/live/abc.mp4')).toBe(false)
    expect(isHlsSourceUrl('https://idol-vod.48.cn/live/abc.mp4?fallback=test.m3u8')).toBe(false)
    expect(isHlsSourceUrl('http://127.0.0.1:8080/live/abc.flv')).toBe(false)
    expect(isHlsSourceUrl('')).toBe(false)
  })
})

describe('readPlaybackProgress（播放饥饿采样）', () => {
  const ranges = (...pairs: [number, number][]) => ({
    length: pairs.length,
    end: (index: number) => pairs[index][1],
  })

  it('取最后一段缓冲的结束时刻（多段时不能取第一段）', () => {
    const sample = readPlaybackProgress({
      paused: false,
      ended: false,
      currentTime: 12,
      buffered: ranges([0, 10], [10.5, 14]),
    })
    expect(sample.bufferedEnd).toBe(14)
  })

  it('无缓冲区间时 bufferedEnd 为 0', () => {
    const sample = readPlaybackProgress({
      paused: false,
      ended: false,
      currentTime: 0,
      buffered: ranges(),
    })
    expect(sample.bufferedEnd).toBe(0)
  })
})

describe('isPlaybackStarving（播放冻结判定）', () => {
  const sample = (over: Partial<{ paused: boolean, ended: boolean, currentTime: number, bufferedEnd: number }> = {}) => ({
    paused: false,
    ended: false,
    currentTime: 30,
    bufferedEnd: 31.5,
    ...over,
  })

  it('位置正常前进不算饥饿', () => {
    expect(isPlaybackStarving(sample({ currentTime: 30 }), sample({ currentTime: 31 }))).toBe(false)
  })

  it('位置原地不动即为饥饿（无论缓冲是否还有余量）', () => {
    expect(isPlaybackStarving(sample({ currentTime: 30 }), sample({ currentTime: 30 }))).toBe(true)
    expect(isPlaybackStarving(sample({ currentTime: 30 }), sample({ currentTime: 30, bufferedEnd: 40 }))).toBe(true)
  })

  it('用户暂停、已 ended、尚未起播都不上报', () => {
    expect(isPlaybackStarving(sample({ currentTime: 0 }), sample({ paused: true }))).toBe(false)
    expect(isPlaybackStarving(sample({ currentTime: 0 }), sample({ ended: true }))).toBe(false)
    expect(isPlaybackStarving(sample({ currentTime: 0 }), sample({ currentTime: 0 }))).toBe(false)
  })

  it('追帧（1.1x）造成的超量推进也算前进，不误判', () => {
    expect(isPlaybackStarving(sample({ currentTime: 30 }), sample({ currentTime: 31.1 }))).toBe(false)
  })

  it('epsilon 边界：差值恰为 0.05 不算冻结（严格小于），差 0.049 算', () => {
    expect(isPlaybackStarving(sample({ currentTime: 0 }), sample({ currentTime: 0.05 }))).toBe(false)
    expect(isPlaybackStarving(sample({ currentTime: 0 }), sample({ currentTime: 0.049 }))).toBe(true)
  })
})

describe('bilibiliStreamError（B 站拉流错误映射）', () => {
  it('根据错误码映射结束态，与错误文案无关', () => {
    const ended = new BilibiliStreamError({ code: 'not_live', message: 'offline' })
    const removed = new BilibiliStreamError({ code: 'not_found', message: 'missing' })
    expect(ended.message).toBe('回放生成中')
    expect(removed.message).toBe('该成员直播已被删除')
    expect(isRetryableStreamError(ended)).toBe(false)
    expect(isRetryableStreamError(removed)).toBe(false)
  })

  it('根据错误码和截止时间处理冷却及网络重试', () => {
    const retryAt = Date.now() + 42_000
    const risk = new BilibiliStreamError({ code: 'api_risk', message: 'rate limited', retryAt })
    expect(isRiskCooldownError(risk)).toBe(true)
    expect(getRiskRetryDelayMs(risk)).toBeGreaterThan(41_000)
    expect(getRiskRetryDelayMs(risk)).toBeLessThanOrEqual(42_000)
    const network = new BilibiliStreamError({ code: 'network', message: 'unavailable' })
    expect(getStreamRetryDelay(network, 2)).toBe(4000)
    expect(isRiskCooldownError(new BilibiliStreamError({ code: 'no_stream', message: '风控，约 12 秒后重试' }))).toBe(false)
  })
})

describe('isRetryableStreamError / getStreamRetryDelay（B 站/断流重试分类）', () => {
  it('下播/不存在不重试，网络/风控错误可重试', () => {
    expect(isRetryableStreamError(new Error('回放生成中'))).toBe(false)
    expect(isRetryableStreamError(new Error('该成员直播已被删除'))).toBe(false)
    expect(isRetryableStreamError(new Error('BilibiliLiveError: B 站直播间当前未开播'))).toBe(false)
    expect(isRetryableStreamError(new Error('未找到对应的 B 站直播间'))).toBe(false)
    expect(isRetryableStreamError(new Error('B 站接口请求失败，请检查网络后重试'))).toBe(true)
    expect(isRetryableStreamError(new Error('B 站接口触发风控，请稍后重试'))).toBe(true)
    expect(isRetryableStreamError('unknown')).toBe(true)
  })

  it('风控等待冷却剩余时长（含主进程倒计时提示），网络指数退避，其他保持固定基础间隔', () => {
    // 主进程会附带「约 N 秒后重试」：重试必须等满这个冷却窗口
    expect(getStreamRetryDelay(new Error('B 站接口触发风控，约 42 秒后重试'), 1)).toBe(42000)
    // 兼容 WBI 等其他风控错误详情，只要有倒计时提示就按提示等待
    expect(getRiskRetryDelayMs(new Error('B 站 WBI 签名获取失败，约 12 秒后重试'))).toBe(12000)
    expect(getStreamRetryDelay(new Error('B 站 WBI 签名获取失败，约 12 秒后重试'), 2)).toBe(12000)
    // 没有倒计时数字的风控错误按主进程默认 60 秒冷却兜底（不能 5s/10s/20s 撞在冷却内）
    expect(getStreamRetryDelay(new Error('B 站接口触发风控'), 1)).toBe(60000)
    expect(getStreamRetryDelay(new Error('B 站接口触发风控，请稍后重试'), 4)).toBe(60000)
    expect(getStreamRetryDelay(new Error('B 站接口请求失败，请检查网络后重试'), 1)).toBe(2000)
    expect(getStreamRetryDelay(new Error('网络超时'), 2)).toBe(4000)
    expect(getStreamRetryDelay(new Error('网络超时'), 5)).toBe(15000)
    expect(getStreamRetryDelay(new Error('其他错误'), 3)).toBe(2000)
  })

  it('isRiskCooldownError 只识别风控/冷却提示错误，供加载提示显示倒计时', () => {
    expect(isRiskCooldownError(new Error('B 站接口触发风控，约 42 秒后重试'))).toBe(true)
    expect(isRiskCooldownError(new Error('B 站 WBI 签名获取失败，约 12 秒后重试'))).toBe(true)
    expect(isRiskCooldownError(new Error('B 站接口请求失败，请检查网络后重试'))).toBe(false)
    expect(isRiskCooldownError('普通错误')).toBe(false)
  })
})

describe('resolveBilibiliQnCap / isBilibiliQnUnavailable（B 站画质可用上限）', () => {
  it('请求画质被服务端降级时记录实际上限，未降级不设限', () => {
    expect(resolveBilibiliQnCap(null, 10000, 250)).toBe(250)
    expect(resolveBilibiliQnCap(null, 10000, 10000)).toBeNull()
  })

  it('上限只降不升：之后切低档不会重新放出原画', () => {
    expect(resolveBilibiliQnCap(250, 250, 250)).toBe(250)
    expect(resolveBilibiliQnCap(250, 10000, 250)).toBe(250)
  })

  it('超过上限的档位不可用（未登录时原画/蓝光置灰，超清可选）', () => {
    expect(isBilibiliQnUnavailable(10000, 250)).toBe(true)
    expect(isBilibiliQnUnavailable(400, 250)).toBe(true)
    expect(isBilibiliQnUnavailable(250, 250)).toBe(false)
    expect(isBilibiliQnUnavailable(10000, null)).toBe(false)
  })
})
