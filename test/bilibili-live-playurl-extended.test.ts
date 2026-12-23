import { beforeEach, describe, expect, it, vi } from 'vitest'

const getBilibiliCookieMock = vi.fn<() => Promise<string>>()

vi.mock('../src/main/bilibili/cookie-store', () => ({
  getBilibiliCookie: () => getBilibiliCookieMock(),
}))

const {
  BilibiliLiveError,
  clearBilibiliLiveCache,
  pickBilibiliFlvSelection,
  resolveBilibiliLiveStream,
} = await import('../src/main/bilibili/live-playurl')

function jsonResponse(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'Content-Type': 'application/json' },
  })
}

function multiCandidatePlayResponse() {
  return jsonResponse({
    code: 0,
    data: {
      live_status: 1,
      playurl_info: {
        playurl: {
          g_qn_desc: [
            { qn: 250, desc: '超清' },
            { qn: 10000, desc: '原画' },
          ],
          stream: [
            {
              protocol_name: 'http_stream',
              format: [{
                format_name: 'flv',
                codec: [
                  {
                    codec_name: 'hevc',
                    current_qn: 10000,
                    base_url: '/live/hevc.flv?',
                    url_info: [{ host: 'https://hevc.bilivideo.com', extra: 'qn=10000' }],
                  },
                  {
                    codec_name: 'avc',
                    current_qn: 250,
                    accept_qn: [10000, 400, 250],
                    base_url: '/live/stream.flv?',
                    url_info: [
                      { host: 'https://slow.bilivideo.com', extra: 'qn=250&cdn=slow' },
                      { host: 'https://fast.bilivideo.com', extra: 'qn=250&cdn=fast' },
                      { host: 'https://outside.example.com', extra: 'qn=250' },
                    ],
                  },
                ],
              }],
            },
            {
              protocol_name: 'http_hls',
              format: [{
                format_name: 'ts',
                codec: [{ codec_name: 'avc', current_qn: 10000, base_url: '/live/x.m3u8', url_info: [{ host: 'https://hls.bilivideo.com', extra: '' }] }],
              }],
            },
          ],
        },
      },
    },
  })
}

describe('pickBilibiliFlvSelection（多候选 / 画质档位）', () => {
  it('只收集 http_stream/flv/avc 候选，跳过 hevc/fmp4/非白名单，合并 accept_qn 与 g_qn_desc 标签', () => {
    const selection = pickBilibiliFlvSelection({
      g_qn_desc: [
        { qn: 10000, desc: '原画' },
        { qn: 250, desc: '超清' },
      ],
      stream: [
        {
          protocol_name: 'http_stream',
          format: [
            {
              format_name: 'flv',
              codec: [
                {
                  codec_name: 'avc',
                  current_qn: 250,
                  accept_qn: [10000, 400, 250],
                  base_url: '/live/a.flv?',
                  url_info: [
                    { host: 'https://a.bilivideo.com', extra: 'qn=250' },
                    { host: 'https://a.bilivideo.com', extra: 'qn=250' },
                    { host: 'https://b.bilivideo.com', extra: '&qn=250' },
                  ],
                },
                {
                  codec_name: 'hevc',
                  current_qn: 10000,
                  base_url: '/live/h.flv?',
                  url_info: [{ host: 'https://c.bilivideo.com', extra: 'qn=10000' }],
                },
              ],
            },
            {
              format_name: 'fmp4',
              codec: [{ codec_name: 'avc', current_qn: 10000, base_url: '/live/x.m4s', url_info: [{ host: 'https://d.bilivideo.com', extra: '' }] }],
            },
          ],
        },
      ],
    })
    expect(selection?.qn).toBe(250)
    expect(selection?.candidates).toEqual([
      'https://a.bilivideo.com/live/a.flv?qn=250',
      'https://b.bilivideo.com/live/a.flv?&qn=250',
    ])
    expect(selection?.qualities).toEqual([
      { qn: 10000, label: '原画' },
      { qn: 400, label: '蓝光' },
      { qn: 250, label: '超清' },
    ])
    expect(selection?.fallbackCandidates).toEqual([])
  })

  it('收集 http_hls/ts/avc 作为 FLV 失败时的兜底候选，跳过 hevc 与非白名单', () => {
    const selection = pickBilibiliFlvSelection({
      stream: [
        {
          protocol_name: 'http_stream',
          format: [{
            format_name: 'flv',
            codec: [{
              codec_name: 'avc',
              current_qn: 250,
              base_url: '/live/a.flv?',
              url_info: [{ host: 'https://a.bilivideo.com', extra: 'qn=250' }],
            }],
          }],
        },
        {
          protocol_name: 'http_hls',
          format: [
            {
              format_name: 'ts',
              codec: [
                {
                  codec_name: 'avc',
                  current_qn: 250,
                  base_url: '/live/a.m3u8?',
                  url_info: [
                    { host: 'https://hls1.bilivideo.com', extra: 'qn=250' },
                    { host: 'https://evil.example.com', extra: 'qn=250' },
                  ],
                },
                {
                  codec_name: 'hevc',
                  base_url: '/live/hevc.m3u8',
                  url_info: [{ host: 'https://hls2.bilivideo.com', extra: 'qn=250' }],
                },
              ],
            },
            {
              format_name: 'fmp4',
              codec: [{ codec_name: 'avc', base_url: '/live/x.m3u8', url_info: [{ host: 'https://hls3.bilivideo.com', extra: '' }] }],
            },
          ],
        },
      ],
    })
    expect(selection?.fallbackCandidates).toEqual([
      'https://hls1.bilivideo.com/live/a.m3u8?qn=250',
    ])
  })
})

describe('resolveBilibiliLiveStream（多 CDN 探测排序 / Referer）', () => {
  beforeEach(() => {
    clearBilibiliLiveCache()
    getBilibiliCookieMock.mockReset()
    getBilibiliCookieMock.mockResolvedValue('SESSDATA=test; buvid3=test')
    vi.restoreAllMocks()
    vi.unstubAllGlobals()
  })

  it('探测候选 CDN 并把健康线路排前，返回完整候选/画质/房间 Referer', async () => {
    const fetchMock = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input)
      if (url.includes('get_info'))
        return jsonResponse({ code: 0, data: { room_id: 5050, title: '测试直播', live_status: 1 } })
      if (url.includes('/nav'))
        return jsonResponse({ code: 0, data: { wbi_img: { img_url: 'https://i0.hdslb.com/a.png', sub_url: 'https://i0.hdslb.com/b.png' } } })
      if (url.includes('getRoomPlayInfo')) {
        const headers = init?.headers as Record<string, string>
        expect(headers.Referer).toBe('https://live.bilibili.com/5050')
        expect(headers.Cookie).toContain('buvid3=test')
        return multiCandidatePlayResponse()
      }
      if (url.includes('fast.bilivideo.com')) {
        expect((init?.headers as Record<string, string>).Range).toBe('bytes=0-262143')
        expect((init?.headers as Record<string, string>).Referer).toBe('https://live.bilibili.com/5050')
        return new Response(new Uint8Array([1, 2, 3]), { status: 206 })
      }
      // slow 线路探测失败
      return new Response('', { status: 503 })
    })
    vi.stubGlobal('fetch', fetchMock)

    const stream = await resolveBilibiliLiveStream(5050)
    expect(stream.qn).toBe(250)
    expect(stream.qualities).toEqual([
      { qn: 10000, label: '原画' },
      { qn: 400, label: '蓝光' },
      { qn: 250, label: '超清' },
    ])
    expect(stream.referer).toBe('https://live.bilibili.com/5050')
    expect(stream.candidates).toEqual([
      'https://fast.bilivideo.com/live/stream.flv?qn=250&cdn=fast',
      'https://slow.bilivideo.com/live/stream.flv?qn=250&cdn=slow',
    ])
    expect(stream.fallbackCandidates).toEqual(['https://hls.bilivideo.com/live/x.m3u8'])
    expect(stream.url).toBe(stream.candidates[0])
    // get_info + nav + playInfo + 两个 host 探测
    expect(fetchMock).toHaveBeenCalledTimes(5)
  })

  it('拒绝非法画质参数', async () => {
    await expect(resolveBilibiliLiveStream(5050, { qn: 0 })).rejects.toMatchObject({
      code: 'invalid_request',
    })
    await expect(resolveBilibiliLiveStream(5050, { qn: 1.5 })).rejects.toBeInstanceOf(BilibiliLiveError)
  })
})
