import Apis from '@renderer/services/apis'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

const { messageMock } = vi.hoisted(() => ({ messageMock: vi.fn() }))
vi.mock('element-plus', () => ({ ElMessage: { error: messageMock } }))
vi.mock('@renderer/utils/debug', () => ({ debugLog: vi.fn() }))

interface NetRequestOptions {
  url: string
  method?: string
  headers?: Record<string, string>
}

function stubNet(body: string) {
  const netRequest = vi.fn(async (_options: NetRequestOptions) => ({ status: 200, body, headers: {} }))
  vi.stubGlobal('window', { mainAPI: { netRequest } })
  return netRequest
}

beforeEach(() => {
  vi.spyOn(console, 'error').mockImplementation(() => {})
})

afterEach(() => {
  vi.unstubAllGlobals()
  vi.clearAllMocks()
  vi.restoreAllMocks()
})

describe('apis.officialSiteVideos', () => {
  it('以 GET 请求官网 JSONP 接口，携带 Referer 并解析出规整数据', async () => {
    const netRequest = stubNet('desktop48OfficialSiteVideo({"status":"200","desc":{"g1":[{"id":"1","title":"MV","href":"https://www.bilibili.com/video/BV1","image":"/a.jpg","group":"snh","add_time":"100","catname":"官方MV"}],"type":[{"id":"1","catid":"mv","catname":"官方MV"}]}})')

    const data = await Apis.officialSiteVideos(1)

    expect(netRequest).toHaveBeenCalledTimes(1)
    const request = netRequest.mock.calls[0][0]
    expect(request).toMatchObject({ method: 'GET' })
    expect(request.url).toContain('https://api.snh48.com/getvideolist.php?gid=1')
    expect(request.url).toContain('callback=desktop48OfficialSiteVideo')
    expect(request.url).toContain('&_=')
    expect(request.headers?.Referer).toBe('https://www.snh48.com/')
    expect(data.items).toHaveLength(1)
    expect(data.items[0]).toMatchObject({
      id: '1',
      title: 'MV',
      gid: 1,
      groupKey: 'snh',
      addTime: 100,
      categoryKey: 'mv',
    })
  })

  it('官网返回 status=201 时抛业务错误，由面板展示失败状态', async () => {
    stubNet('cb({"status":"201","desc":null})')

    await expect(Apis.officialSiteVideos(1)).rejects.toThrow('SNH48暂无官网视频')
  })

  it('jSONP 外壳损坏时抛出解析错误', async () => {
    stubNet('cb(not-json)')

    await expect(Apis.officialSiteVideos(2)).rejects.toThrow()
  })
})
