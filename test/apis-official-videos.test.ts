import Apis from '@renderer/services/apis'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

const { messageMock } = vi.hoisted(() => ({ messageMock: vi.fn() }))
vi.mock('element-plus', () => ({ ElMessage: { error: messageMock } }))
vi.mock('@renderer/utils/debug', () => ({ debugLog: vi.fn() }))

function stubNet(body: string) {
  const netRequest = vi.fn(async () => ({ status: 200, body, headers: {} }))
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

describe('apis.officialVideos', () => {
  it('以 POST 请求视频列表接口，参数默认值齐备并返回 content', async () => {
    const netRequest = stubNet(JSON.stringify({
      status: 200,
      success: true,
      message: 'OK',
      content: { data: [{ videoId: 2958, ctime: 1_569_813_894_000 }], type: [] },
    }))

    const content = await Apis.officialVideos()

    expect(netRequest).toHaveBeenCalledTimes(1)
    expect(netRequest).toHaveBeenCalledWith(expect.objectContaining({
      url: 'https://pocketapi.48.cn/media/api/media/v1/video/list',
      method: 'POST',
      body: JSON.stringify({ ctime: 0, typeId: 0, groupId: 0, limit: 30 }),
    }))
    expect(content.data[0]).toMatchObject({ videoId: 2958, ctime: 1_569_813_894_000 })
  })

  it('筛选参数与游标原样进入请求体', async () => {
    const netRequest = stubNet(JSON.stringify({
      status: 200,
      success: true,
      message: 'OK',
      content: { data: [] },
    }))

    await Apis.officialVideos({ ctime: 1_569_813_894_000, typeId: 20, groupId: 11, limit: 12 })

    expect(netRequest).toHaveBeenCalledWith(expect.objectContaining({
      body: JSON.stringify({ ctime: 1_569_813_894_000, typeId: 20, groupId: 11, limit: 12 }),
    }))
  })

  it('业务失败原样抛出 message（列表请求不重试非瞬时错误）', async () => {
    const netRequest = stubNet(JSON.stringify({ status: 500, success: false, message: '系统处理异常' }))

    await expect(Apis.officialVideos()).rejects.toThrow('系统处理异常')
    expect(netRequest).toHaveBeenCalledTimes(1)
    expect(messageMock).toHaveBeenCalledWith('系统处理异常')
  })
})

describe('apis.officialVideoDetail', () => {
  it('按 resId 字符串请求详情并返回 filePath', async () => {
    const netRequest = stubNet(JSON.stringify({
      status: 200,
      success: true,
      message: 'OK',
      content: {
        data: {
          videoId: 3407,
          title: 'GNZ48 TEAM NIII综艺《最熟悉的地方》第二集',
          filePath: 'https://mp4-new1.48.cn/2026/1231/j259xgm9noyxfzr5l1zpszv.mp4',
          ctime: 1_798_705_958_000,
        },
      },
    }))

    const content = await Apis.officialVideoDetail(3407)

    expect(netRequest).toHaveBeenCalledTimes(1)
    expect(netRequest).toHaveBeenCalledWith(expect.objectContaining({
      url: 'https://pocketapi.48.cn/media/api/media/v1/video',
      method: 'POST',
      body: JSON.stringify({ resId: '3407' }),
    }))
    expect(content.data.filePath).toContain('.mp4')
  })

  it('视频已删除时上抛业务文案，不打开空播放窗', async () => {
    const netRequest = stubNet(JSON.stringify({ status: 10049, success: false, message: '该视频已被删除' }))

    await expect(Apis.officialVideoDetail('99999999')).rejects.toThrow('该视频已被删除')
    expect(netRequest).toHaveBeenCalledTimes(1)
  })
})
