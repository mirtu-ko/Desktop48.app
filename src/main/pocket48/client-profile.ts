import { randomUUID } from 'node:crypto'
import path from 'node:path'
import { ANDROID_DEVICE } from '@common/android-device'
import { app } from 'electron'
import { log } from '../logger'
import { SafeJSONFileSync } from '../safe-json-file-sync'

/**
 * 口袋系客户端的设备身份与请求特征，**唯一来源**（pocket-auth 与 nim-chatroom 共用）：桌面端一律以
 * **口袋48（pocket48 7.1.44）Android 客户端**身份请求，HTTP 与聊天室 / QChat 报同一家客户端。身份是
 * 常量（`POCKET_CLIENT`），无档位查表——档位只是客户端指纹，故固定口袋48 不影响旧凭证（照用，只换请求头）。
 * 云信聊天室只能以移动端身份登录（Web SDK 被 403 拒）；`pa` 由 pa-sign.ts 按官方算法现算，
 * 动态密钥来自 `klbrsk` 响应头（未下发时回退 2021 快照）。
 * `im/api/seine/*` 是塞纳河48 的服务，实测只认该客户端特征（含 `X-Custom-Device-Type: ANDROID`），
 * 故该接口单独用 `seineClientHeaders()` 覆盖公共头，其余请求全是口袋48 身份。
 * 设备 ID（appInfo 的 `IMEI` / `deviceId`）持久化在 `userData/pocket48-device.json`，进程内再缓存：
 * 每次启动换新 ID 对服务端等价于重装，会让按设备维度的风控 / 统计失真；与登录存档分存，避免污染
 * verifyLogin 的「无变化不写盘」。格式为 16 位小写 hex（IMEI 形状，由 UUID 抽 hex 而来），`IMEI` 与
 * `deviceId` 同值；不要改回大写 UUID。
 */

/** 设备 ID 的持久化文件（userData 下，与 pocket48-auth.json 等各存各的） */
const DEVICE_FILE_NAME = 'pocket48-device.json'

/** 设备 ID 形状：Android 档的 16 位小写 hex（IMEI 形状） */
const DEVICE_ID_PATTERN = /^[0-9a-f]{16}$/

interface StoredDevice {
  deviceId: string
}

let cachedDeviceId = ''
let deviceStore: SafeJSONFileSync<StoredDevice> | null = null

/** 惰性创建持久化句柄：`app.getPath` 在应用 ready 前不可用；存储不可用时返回 null，调用方退回内存 ID */
function store(): SafeJSONFileSync<StoredDevice> | null {
  if (!deviceStore) {
    try {
      deviceStore = new SafeJSONFileSync<StoredDevice>(path.join(app.getPath('userData'), DEVICE_FILE_NAME))
    }
    catch (error) {
      log('[client-profile] 设备 ID 存储不可用，本次会话改用内存 ID', error)
      return null
    }
  }
  return deviceStore
}

/** 新设备 ID：由 UUID 抽 hex 得到 16 位小写串（对齐 Android 档的 IMEI 形状） */
function createDeviceId(): string {
  return randomUUID().replace(/[^a-f0-9]/gi, '').slice(0, 16).toLowerCase() || '0000000000000000'
}

/**
 * 伪装设备 ID：读盘复用 → 命中即用；缺失 / 值不合法（手改、旧格式）则重建并写回。
 * 进程内缓存保证同一会话内多次调用返回同一值（HTTP 与聊天室因此是同一台设备）。
 */
export function pocketDeviceId(): string {
  if (cachedDeviceId)
    return cachedDeviceId

  const file = store()
  const stored = file?.read()
  if (typeof stored?.deviceId === 'string' && DEVICE_ID_PATTERN.test(stored.deviceId)) {
    cachedDeviceId = stored.deviceId
    return cachedDeviceId
  }

  cachedDeviceId = createDeviceId()
  try {
    file?.write({ deviceId: cachedDeviceId })
  }
  catch (error) {
    // 落盘失败不阻断请求：本次会话仍用同一个 ID，下次启动会再试一次
    log('[client-profile] 设备 ID 落盘失败，本次会话内存内复用', error)
  }
  return cachedDeviceId
}

/**
 * 云信聊天室登录身份（TCP 私有协议，非 HTTP）：登录属性表里的 SDK 版本与包名。
 * 数值与包名必须取自**同一个 APK**，混搭会得到一个任何真实客户端都不存在的身份。
 */
export interface NimClientIdentity {
  /** 登录属性 6 / LBS 请求的 `v` 参数：云信 Android SDK 版本号（如 92012） */
  sdkVersion: number
  /** 登录属性 25：客户端包名 */
  packageName: string
}

/** 客户端特征：公共请求头与 appInfo 的取值来源 */
export interface PocketClientProfile {
  /**
   * Android 档的 Content-Type 带空格且 UTF-8 大写（`application/json; charset=UTF-8`），
   * 与 iOS 档的紧写形式不同——这是实测到的真实差异，照抄勿「顺手统一」。
   */
  contentType: string
  userAgent: string
  /** appInfo 头的内容：以设备 ID 为入参返回对象（键顺序与实测回包一致，勿随意调整） */
  appInfo: (deviceId: string) => Record<string, string | number>
  /** 该客户端独有的额外头（seine 的 X-Custom-Device-Type） */
  extraHeaders?: Record<string, string>
  /**
   * 云信聊天室身份。**必须与 HTTP 同源**：HTTP 报哪家的客户端特征，TCP 就报哪家的
   * SDK 版本与包名。取用见 `nim-chatroom.ts` 与 `nim-qchat.ts`。
   */
  nim: NimClientIdentity
}

/**
 * UA 的设备段 `(<model>:Android <os>;<brand> <buildId> <tags>)`，
 * 机型字段全部来自 `common/android-device.ts`（站点档浏览器 UA 同源）。
 */
const UA_DEVICE
  = `(${ANDROID_DEVICE.model}:Android ${ANDROID_DEVICE.osVersion};${ANDROID_DEVICE.brand} ${ANDROID_DEVICE.buildId} ${ANDROID_DEVICE.buildTags})`

/**
 * 口袋主 App（pocket48 7.1.44）Android 档：全应用唯一的客户端身份。
 * 云信身份取自同一 APK：applicationId `com.pocket.snh48.activity`，
 * 内置云信 Android SDK 9.20.12（build 92012）。
 */
export const POCKET_CLIENT: PocketClientProfile = {
  contentType: 'application/json; charset=UTF-8',
  userAgent: `PocketFans201807/7.1.44_26092001 ${UA_DEVICE}`,
  extraHeaders: { source_from: 'pocket' },
  nim: { sdkVersion: 92012, packageName: 'com.pocket.snh48.activity' },
  appInfo: deviceId => ({
    IMEI: deviceId,
    appBuild: '26092001',
    appName: 'pocket48',
    appVersion: '7.1.44',
    deviceId,
    deviceName: ANDROID_DEVICE.model,
    osType: 'android',
    osVersion: ANDROID_DEVICE.osVersion,
    phoneName: ANDROID_DEVICE.model,
    phoneSystemVersion: ANDROID_DEVICE.osVersion,
    vendor: ANDROID_DEVICE.brand,
  }),
}

/**
 * 塞纳河48（seine48 1.3.4）Android 档：只用于 `im/api/seine/*`。
 * 该服务有独立客户端特征（专属 UA / appInfo / `X-Custom-Device-Type`），
 * 与主 App 混用会被拒；云信身份取自 seine48 APK（9.21.10 / com.seine48.app），
 * 这里只作档位完整性保留，聊天室仍用口袋48 身份。
 */
const SEINE_CLIENT: PocketClientProfile = {
  contentType: 'application/json; charset=UTF-8',
  userAgent: `PocketFans201807/1.3.4_26092001 ${UA_DEVICE}`,
  extraHeaders: { 'X-Custom-Device-Type': 'ANDROID' },
  nim: { sdkVersion: 92110, packageName: 'com.seine48.app' },
  appInfo: deviceId => ({
    appVersion: '1.3.4',
    appBuild: 26092001,
    osType: 'android',
    appName: 'seine48',
    deviceId,
    deviceName: ANDROID_DEVICE.model,
    osVersion: ANDROID_DEVICE.osVersion,
    vendor: ANDROID_DEVICE.brand,
    IMEI: deviceId,
    phoneName: ANDROID_DEVICE.model,
    phoneSystemVersion: ANDROID_DEVICE.osVersion,
  }),
}

/**
 * 生成客户端的公共请求头（**不含 token 与 pa**——由 postPocket 统一补，避免两处签名不一致）。
 * `appInfo` 在此序列化，保证 `IMEI` / `deviceId` 与 UA 的设备信息同源同值。
 */
export function clientHeaders(profile: PocketClientProfile = POCKET_CLIENT): Record<string, string> {
  return {
    'Content-Type': profile.contentType,
    'User-Agent': profile.userAgent,
    'appInfo': JSON.stringify(profile.appInfo(pocketDeviceId())),
    ...(profile.extraHeaders ?? {}),
  }
}

/** seine 服务（`im/api/seine/*`）的公共头：塞纳河48 档，供 postPocket 的 extraHeaders 覆盖用 */
export function seineClientHeaders(): Record<string, string> {
  return clientHeaders(SEINE_CLIENT)
}

/** 云信聊天室 / QChat 登录身份（与 HTTP 请求同源，恒为口袋48 APK） */
export function nimIdentity(): NimClientIdentity {
  return POCKET_CLIENT.nim
}
