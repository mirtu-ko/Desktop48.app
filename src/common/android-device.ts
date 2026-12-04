/**
 * 伪装的 Android 设备（机型事实的**唯一来源**，主进程与渲染层共用）。
 *
 * 两套身份链共用同一台设备，只是呈现形态不同：
 * - App 档（`main/pocket48/client-profile.ts`）`PocketFans201807/<版本>_<build> (<model>:Android <os>;<brand> <buildId> <tags>)`
 * - 站点档（`renderer/src/services/request.ts`）移动端 UA `... (Linux; Android <os>; <model>) ...`
 *
 * 两处各写机型，同一出口 IP 在服务端看就是两台设备，故机型只在此定义；`brand` / `model` /
 * `osVersion` 是设备事实，`buildId` / `buildTags` 是 UA 里的系统构建描述（该机型实际形态）。
 *
 * ⚠️ 改这里的值等于**换伪装身份**：A/B（D:/DEV/48/probe-profile.mjs）只覆盖平台维度
 * （iOS 档 ↔ Android 档），改机型需重跑该脚本复核。
 */
export const ANDROID_DEVICE = {
  /** `Build.MANUFACTURER`（UA 里的 manufacturer 段） */
  brand: 'Xiaomi',
  /** `Build.MODEL`（机型码），同时是 appInfo 的 `deviceName` / `phoneName` */
  model: '23013RK75C',
  /** `Build.VERSION.RELEASE`，同时是 appInfo 的 `osVersion` / `phoneSystemVersion` */
  osVersion: '14',
  /** `Build.ID` */
  buildId: 'UKQ1.231003.002',
  /** `Build.TAGS` */
  buildTags: 'release-keys',
} as const

/**
 * 站点档 UA：静态资源 / 媒体 CDN 使用，与 App 档是两回事（业务接口会被主进程换成 App 身份），
 * 但设备必须同源 —— 主进程为贺卡取头像二进制时也复用这一份，别在各自模块里重写机型。
 */
export const SITE_USER_AGENT = `Mozilla/5.0 (Linux; Android ${ANDROID_DEVICE.osVersion}; ${ANDROID_DEVICE.model}) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/152.0.0.0 Mobile Safari/537.36`
