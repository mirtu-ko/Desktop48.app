import { Buffer } from 'node:buffer'
import { describe, expect, it, vi } from 'vitest'

vi.mock('electron', () => ({
  app: { getPath: () => '/tmp' },
  safeStorage: {
    isAsyncEncryptionAvailable: async () => false,
    encryptStringAsync: async () => Buffer.from(''),
    decryptStringAsync: async () => ({ result: '', shouldReEncrypt: false }),
  },
}))

const { BilibiliLiveError, buildBilibiliMediaUrl, pickBilibiliFlvUrl } = await import('../src/main/bilibili/live-playurl')
const { normalizeBilibiliCookie } = await import('../src/main/bilibili/cookie-store')

function playurlWith(codec: Record<string, unknown>) {
  return {
    stream: [{
      protocol_name: 'http_stream',
      format: [{
        format_name: 'flv',
        codec: [{ codec_name: 'avc', base_url: '/live/stream.flv?', current_qn: 250, url_info: [{ host: 'https://cn-hbwh-cm-01-01.bilivideo.com', extra: 'expires=1&qn=250' }], ...codec }],
      }],
    }],
  }
}

describe('buildBilibiliMediaUrl', () => {
  it('base_url 自带问号时直接拼 extra', () => {
    expect(buildBilibiliMediaUrl('https://a.bilivideo.com', '/live/1.flv?', 'expires=1&qn=250'))
      .toBe('https://a.bilivideo.com/live/1.flv?expires=1&qn=250')
  })

  it('extra 自带前导符时原样拼接', () => {
    expect(buildBilibiliMediaUrl('https://a.bilivideo.com', '/live/1.flv', '?expires=1'))
      .toBe('https://a.bilivideo.com/live/1.flv?expires=1')
    expect(buildBilibiliMediaUrl('https://a.bilivideo.com', '/live/1.flv?x=1', '&y=2'))
      .toBe('https://a.bilivideo.com/live/1.flv?x=1&y=2')
  })

  it('base_url 不带查询串时补问号，已有查询串时补 &', () => {
    expect(buildBilibiliMediaUrl('https://a.bilivideo.com', '/live/1.flv', 'expires=1'))
      .toBe('https://a.bilivideo.com/live/1.flv?expires=1')
    expect(buildBilibiliMediaUrl('https://a.bilivideo.com', '/live/1.flv?x=1', 'expires=1'))
      .toBe('https://a.bilivideo.com/live/1.flv?x=1&expires=1')
  })
})

describe('pickBilibiliFlvUrl', () => {
  it('选中 http_stream/flv/avc 并带上实际 qn', () => {
    const picked = pickBilibiliFlvUrl(playurlWith({ current_qn: 250 }))
    expect(picked).toEqual({
      url: 'https://cn-hbwh-cm-01-01.bilivideo.com/live/stream.flv?expires=1&qn=250',
      qn: 250,
    })
  })

  it('跳过 hevc / fmp4，没有可用候选返回 null', () => {
    expect(pickBilibiliFlvUrl(playurlWith({ codec_name: 'hevc' }))).toBeNull()
    expect(pickBilibiliFlvUrl({ stream: [{ protocol_name: 'http_stream', format: [{ format_name: 'fmp4', codec: [] }] }] })).toBeNull()
    expect(pickBilibiliFlvUrl(null)).toBeNull()
  })

  it('候选域名不在 bilivideo.com 白名单时抛 invalid_media_host', () => {
    const playurl = playurlWith({ url_info: [{ host: 'https://evil.example.com', extra: 'a=1' }] })
    expect(() => pickBilibiliFlvUrl(playurl)).toThrow(BilibiliLiveError)
    try {
      pickBilibiliFlvUrl(playurl)
    }
    catch (err) {
      expect((err as InstanceType<typeof BilibiliLiveError>).code).toBe('invalid_media_host')
    }
  })
})

describe('normalizeBilibiliCookie', () => {
  it('去掉 Cookie: 前缀和换行，去重后后者覆盖，保留 SESSDATA', () => {
    const normalized = normalizeBilibiliCookie('Cookie: SESSDATA=first; bili_jct=abc\nSESSDATA=second; DedeUserID=1')
    expect(normalized).toBe('SESSDATA=second; bili_jct=abc; DedeUserID=1')
  })

  it('缺少 SESSDATA 或含非法控制字符时拒绝，且错误信息不回显内容', () => {
    expect(() => normalizeBilibiliCookie('bili_jct=abc')).toThrow('Cookie 缺少 SESSDATA')
    expect(() => normalizeBilibiliCookie('SESSDATA=ok; bad=va\u0007lue')).toThrow('Cookie 含有非法控制字符')
    expect(() => normalizeBilibiliCookie('')).toThrow('请粘贴 B 站 Cookie')
  })
})
