import type { NetRequestOptions } from '@preload/ipc-contract'
import { readFileSync } from 'node:fs'
import { fileURLToPath } from 'node:url'
import Apis from '@renderer/services/apis'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { ANDROID_DEVICE } from '../src/common/android-device'
import { expectSourceContains, expectSourceNotContains } from './helpers/source'

/**
 * 站点请求（`Apis.*`）的 UA：链路匿名，但域名与 App 档重叠（同为 pocketapi），机型必须与
 * App 档同源——各写各的会让服务端在同一出口 IP 上看到两台设备。机型唯一来源是
 * `common/android-device.ts`。
 */
vi.mock('element-plus', () => ({ ElMessage: { error: vi.fn() } }))
vi.mock('@renderer/utils/debug', () => ({ debugLog: vi.fn() }))

/** 捕获跨进程网络载荷，返回本次请求的请求头 */
function stubNet(body = '{}') {
  // 形参类型对齐真实契约（preload 的 netRequest），mock.calls 才能取到第 0 个实参
  const netRequest = vi.fn(async (_options: NetRequestOptions) => ({ status: 200, body, headers: {} }))
  vi.stubGlobal('window', { mainAPI: { netRequest } })
  return (index = 0) => netRequest.mock.calls[index][0].headers as Record<string, string>
}

afterEach(() => {
  vi.unstubAllGlobals()
  vi.clearAllMocks()
})

describe('站点请求 UA', () => {
  it('pOST：机型与 Android 版本取自共享设备事实，形态是移动端浏览器', async () => {
    const headersAt = stubNet(JSON.stringify({ status: 200, success: true, content: { onlineNum: 1 } }))

    await Apis.live('1306021298192584704')

    const ua = headersAt()['User-Agent']
    expect(ua).toBe(
      'Mozilla/5.0 (Linux; Android 14; 23013RK75C) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/152.0.0.0 Mobile Safari/537.36',
    )
    // 与 App 档同源（不是各写一份的字面量）
    expect(ua).toContain(ANDROID_DEVICE.model)
    expect(ua).toContain(`Android ${ANDROID_DEVICE.osVersion}`)
  })

  it('gET（弹幕 LRC / 曲库静态 JSON）同样带该 UA', async () => {
    const headersAt = stubNet('')

    await Apis.barrage('https://cdn.48.cn/barrage.lrc')

    expect(headersAt()['User-Agent']).toContain(ANDROID_DEVICE.model)
  })

  it('主进程与各渲染层出口都复用共享常量，不再内联 UA 字面量', () => {
    const consumers = [
      'src/main/net/net-diagnose.ts',
      'src/main/ipc/register-system-ipc.ts',
      'src/renderer/src/services/request.ts',
    ]
    for (const file of consumers) {
      const source = readFileSync(fileURLToPath(new URL(`../${file}`, import.meta.url)), 'utf8')
      expectSourceContains(source, 'SITE_USER_AGENT', file)
      expectSourceNotContains(source, 'Chrome/152.0.0.0 Mobile Safari', file)
    }
  })
})
