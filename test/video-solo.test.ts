/**
 * 房间消息视频管控（utils/video-solo.ts）：全局同时只播一个、滚出容器视口暂停、退播只清自己。
 * 盯三件事：抢占是否真停了旧的、离屏判定是否只暂停滚出去的那条、已卸载元素的登记是否被清理。
 */
import type { Mock } from 'vitest'
import { beforeEach, describe, expect, it, vi } from 'vitest'
import { claimVideoSolo, pauseAllVideos, pauseOffscreenVideos, releaseVideoSolo } from '../src/renderer/src/utils/video-solo'

interface FakeVideo {
  pause: Mock
  isConnected: boolean
  top: number
  bottom: number
}

function makeVideo(top: number, bottom: number, connected = true): FakeVideo & HTMLVideoElement {
  return {
    pause: vi.fn(),
    isConnected: connected,
    top,
    bottom,
    getBoundingClientRect: () => ({ top, bottom }),
  } as unknown as FakeVideo & HTMLVideoElement
}

const container = { getBoundingClientRect: () => ({ top: 0, bottom: 100 }) } as unknown as HTMLElement

describe('video-solo / 房间消息视频管控', () => {
  let a: FakeVideo & HTMLVideoElement
  let b: FakeVideo & HTMLVideoElement

  beforeEach(() => {
    // 清空上个用例残留（会暂停它并清集合）
    pauseAllVideos()
    a = makeVideo(10, 60)
    b = makeVideo(20, 70)
  })

  it('开播新视频会暂停正在播的那条', () => {
    claimVideoSolo(a)
    claimVideoSolo(b)
    expect(a.pause).toHaveBeenCalledTimes(1)
    expect(b.pause).not.toHaveBeenCalled()
  })

  it('同一条重复登记不自停', () => {
    claimVideoSolo(a)
    claimVideoSolo(a)
    expect(a.pause).not.toHaveBeenCalled()
  })

  it('退播释放只清自己，不误伤刚接手的那条', () => {
    claimVideoSolo(a)
    claimVideoSolo(b)
    releaseVideoSolo(a)
    pauseAllVideos()
    expect(a.pause).toHaveBeenCalledTimes(1)
    expect(b.pause).toHaveBeenCalledTimes(1)
  })

  it('滚出容器视口才暂停，仍在视口内的不打扰', () => {
    const inside = makeVideo(40, 90)
    const outside = makeVideo(120, 200)
    claimVideoSolo(inside)
    claimVideoSolo(outside) // 抢占：先暂停 inside
    claimVideoSolo(inside) // 交回：再暂停 outside
    inside.pause.mockClear()
    outside.pause.mockClear()
    pauseOffscreenVideos(container)
    expect(outside.pause).toHaveBeenCalledTimes(1)
    expect(inside.pause).not.toHaveBeenCalled()
  })

  it('已卸载元素的登记被清理，不再参与布局判定', () => {
    const detached = makeVideo(10, 60, false)
    claimVideoSolo(detached)
    pauseOffscreenVideos(container)
    expect(detached.pause).not.toHaveBeenCalled()
    // 清理后即使视口变化再扫一遍也不会调用它
    pauseOffscreenVideos(container)
    expect(detached.pause).not.toHaveBeenCalled()
  })
})
