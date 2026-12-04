import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import {
  clientHeaders,
  nimIdentity,
  POCKET_CLIENT,
  pocketDeviceId,
  seineClientHeaders,
} from '../src/main/pocket48/client-profile'

/**
 * client-profile.ts 的客户端身份：字段值对齐真实客户端（换值 = 换伪装身份，需重跑
 * D:/DEV/48/probe-profile.mjs 的多接口 A/B），故按精确值断言。
 * 设备 ID 落盘 userData/pocket48-device.json（此处指向临时目录），重启用 resetModules 模拟。
 */
let tmpUserData = ''

vi.mock('electron', () => ({
  app: { getPath: (name: string) => (name === 'userData' ? tmpUserData : '') },
}))

vi.mock('../src/main/logger', () => ({
  log: vi.fn(),
  debug: vi.fn(),
}))

beforeEach(() => {
  tmpUserData = fs.mkdtempSync(path.join(os.tmpdir(), 'desktop48-device-'))
})

afterEach(() => {
  fs.rmSync(tmpUserData, { recursive: true, force: true })
})

/** 持久化文件（文件名须与 client-profile.ts 一致） */
function deviceFilePath(): string {
  return path.join(tmpUserData, 'pocket48-device.json')
}

describe('client-profile / 设备 ID', () => {
  it('形如 16 位小写 hex（Android 档的 IMEI 形状），且进程内单例', () => {
    const first = pocketDeviceId()
    expect(first).toMatch(/^[0-9a-f]{16}$/)
    expect(pocketDeviceId()).toBe(first)
  })
})

describe('client-profile / 设备 ID 持久化', () => {
  it('首次生成即落盘，同一会话内不重复读盘', async () => {
    vi.resetModules()
    const mod = await import('../src/main/pocket48/client-profile')
    const id = mod.pocketDeviceId()

    expect(JSON.parse(fs.readFileSync(deviceFilePath(), 'utf-8'))).toEqual({ deviceId: id })
    // 第二次调用走内存缓存；即便把文件删掉也不受影响
    fs.rmSync(deviceFilePath())
    expect(mod.pocketDeviceId()).toBe(id)
  })

  it('重启（重新加载模块）后读回同一个 ID，不再重新生成', async () => {
    vi.resetModules()
    const first = await import('../src/main/pocket48/client-profile')
    const id = first.pocketDeviceId()

    vi.resetModules() // 模拟重启：清模块缓存与内存中的设备 ID
    const second = await import('../src/main/pocket48/client-profile')

    expect(second.pocketDeviceId()).toBe(id)
  })

  it('文件里的值不合法（手改 / 旧格式）时重建并覆盖', async () => {
    fs.writeFileSync(deviceFilePath(), JSON.stringify({ deviceId: 'NOT-A-DEVICE-ID' }))

    vi.resetModules()
    const mod = await import('../src/main/pocket48/client-profile')
    const id = mod.pocketDeviceId()

    expect(id).toMatch(/^[0-9a-f]{16}$/)
    expect(id).not.toBe('NOT-A-DEVICE-ID')
    expect(JSON.parse(fs.readFileSync(deviceFilePath(), 'utf-8'))).toEqual({ deviceId: id })
  })
})

describe('client-profile / 公共头', () => {
  it('主身份为口袋48 Android 档：UA / Content-Type / source_from / appInfo 与真实客户端一致', () => {
    const headers = clientHeaders()
    expect(headers['User-Agent'])
      .toBe('PocketFans201807/7.1.44_26092001 (23013RK75C:Android 14;Xiaomi UKQ1.231003.002 release-keys)')
    // Android 档的写法带空格且 UTF-8 大写，勿「顺手统一」成 iOS 档的紧写形式
    expect(headers['Content-Type']).toBe('application/json; charset=UTF-8')
    expect(headers.source_from).toBe('pocket')
    // pocket48 Android OkHttp 不附带 iOS 风格的 Accept-Language，也不带 seine 专属头
    expect(headers).not.toHaveProperty('Accept-Language')
    expect(headers).not.toHaveProperty('X-Custom-Device-Type')
    // 键顺序与实测回包一致，故整体断言
    expect(headers.appInfo).toBe(JSON.stringify({
      IMEI: pocketDeviceId(),
      appBuild: '26092001',
      appName: 'pocket48',
      appVersion: '7.1.44',
      deviceId: pocketDeviceId(),
      deviceName: '23013RK75C',
      osType: 'android',
      osVersion: '14',
      phoneName: '23013RK75C',
      phoneSystemVersion: '14',
      vendor: 'Xiaomi',
    }))
  })

  it('seine 接口单独用塞纳河48 档头（专属 Device-Type + 1.3.4 指纹）', () => {
    const headers = seineClientHeaders()
    expect(headers['User-Agent'])
      .toBe('PocketFans201807/1.3.4_26092001 (23013RK75C:Android 14;Xiaomi UKQ1.231003.002 release-keys)')
    expect(headers['X-Custom-Device-Type']).toBe('ANDROID')
    expect(JSON.parse(headers.appInfo)).toMatchObject({ appName: 'seine48', appVersion: '1.3.4' })
  })

  it('hTTP 与云信共用同一台设备（同一设备 ID），公共头不自带 token / pa', () => {
    const headers = clientHeaders()
    const appInfo = JSON.parse(headers.appInfo)
    expect(appInfo.deviceId).toBe(appInfo.IMEI)
    expect(appInfo.deviceId).toBe(pocketDeviceId())
    expect(headers).not.toHaveProperty('token')
    expect(headers).not.toHaveProperty('pa')
  })
})

describe('client-profile / 云信聊天室身份', () => {
  it('包名与 SDK 版本取自口袋48 官方 APK（Web SDK 被服务端拒）', () => {
    // 口袋48 7.1.44 APK：包名 com.pocket.snh48.activity + 云信 SDK 9.20.12
    expect(nimIdentity()).toEqual({
      sdkVersion: 92012,
      packageName: 'com.pocket.snh48.activity',
    })
    // 与 HTTP 请求同源：TCP 与 HTTP 报的是同一家客户端
    expect(nimIdentity()).toBe(POCKET_CLIENT.nim)
  })
})
