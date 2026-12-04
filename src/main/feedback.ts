/**
 * 问题反馈上报（主进程）：采集环境摘要，把用户输入 POST 到自建端点。
 *
 * 放在主进程而非渲染层 fetch：端点 URL 由主进程持有（渲染层不传，免得为反馈放宽
 * netRequest 域名白名单）；环境摘要渲染层无法伪造；异常与超时在这里统一收口。
 *
 * 只上报用户填写的问题描述、可选联系方式与采集的摘要；账号凭据、手机号、聊天与
 * 房间消息一律不采集，日志也不打印反馈正文。
 */

import type { FeedbackInput, FeedbackMeta, FeedbackPayload } from '@common/feedback'
import type { Buffer } from 'node:buffer'
import { FEEDBACK_COOLDOWN_MS, FEEDBACK_ENDPOINT, validateFeedbackInput } from '@common/feedback'
import { POCKET_CLIENT_LABEL } from '@common/pocket-client-profile'
import { app, net } from 'electron'
import { log } from './logger'
import { getAuthState } from './pocket48/pocket-auth'

const FEEDBACK_TIMEOUT = 15 * 1000
const FEEDBACK_RESPONSE_MAX_BYTES = 64 * 1024

/** 同一时刻只允许一次上报：渲染层按钮有 loading，但主窗口与独立播放窗可能同时发起 */
let inFlight = false

/** 上次成功提交的时间戳（0 表示从未提交），用于本机冷却 */
let lastSuccessAt = 0

/** 剩余冷却毫秒：设置页据此禁用按钮并显示倒计时 */
export function feedbackCooldownRemainingMs(): number {
  const remaining = lastSuccessAt + FEEDBACK_COOLDOWN_MS - Date.now()
  return remaining > 0 ? remaining : 0
}

/** 采集运行环境摘要（只读，不含账号信息） */
export function collectFeedbackMeta(): FeedbackMeta {
  return {
    appVersion: app.getVersion(),
    platform: process.platform,
    arch: process.arch,
    electron: process.versions.electron ?? '',
    locale: app.getLocale(),
    clientProfile: POCKET_CLIENT_LABEL,
    loggedIn: getAuthState().loggedIn,
  }
}

/** 上报通道是否可用：端点未配置时设置页据此禁用提交按钮 */
export function isFeedbackEndpointReady(): boolean {
  return FEEDBACK_ENDPOINT !== '' && /^https?:\/\//i.test(FEEDBACK_ENDPOINT)
}

/**
 * 提交反馈：失败一律抛错（渲染层展示 message），成功返回 void。
 * 端点收 `FeedbackPayload` 的 JSON，2xx 即成功，响应体不解析。
 */
export async function submitFeedback(input: FeedbackInput): Promise<void> {
  if (!isFeedbackEndpointReady())
    throw new Error('反馈上报地址未配置，暂无法提交')

  const validation = validateFeedbackInput(input)
  if (!validation.ok)
    throw new Error(validation.reason)

  // 冷却在 inFlight 之前判断：连点两次时第二次会拿到剩余秒数，而不是含糊的「正在提交」
  const cooldown = feedbackCooldownRemainingMs()
  if (cooldown > 0)
    throw new Error(`提交过于频繁，请 ${Math.ceil(cooldown / 1000)} 秒后再试`)

  if (inFlight)
    throw new Error('正在提交，请稍候')

  inFlight = true
  try {
    const payload: FeedbackPayload = {
      ...validation.value,
      meta: collectFeedbackMeta(),
    }
    await postJson(FEEDBACK_ENDPOINT, JSON.stringify(payload))
    // 只有成功才起冷却：失败（超时 / 429 / 5xx）应允许用户立刻修正后重试
    lastSuccessAt = Date.now()
    // 只记长度不记正文：反馈内容可能含用户个人信息
    log(`[feedback] 已提交反馈（正文 ${payload.content.length} 字，${payload.contact ? '含' : '无'}联系方式）`)
  }
  finally {
    inFlight = false
  }
}

/** POST JSON 到固定端点；非 2xx 与超时都转为可读错误 */
function postJson(url: string, body: string): Promise<void> {
  return new Promise<void>((resolve, reject) => {
    const request = net.request({ url, method: 'POST' })
    request.setHeader('content-type', 'application/json; charset=utf-8')

    let settled = false
    const timer = setTimeout(() => {
      if (settled)
        return
      settled = true
      request.abort()
      reject(new Error(`提交超时（${FEEDBACK_TIMEOUT}ms），请检查网络后重试`))
    }, FEEDBACK_TIMEOUT)

    const fail = (err: Error) => {
      if (settled)
        return
      settled = true
      clearTimeout(timer)
      reject(err)
    }

    request.on('response', (response) => {
      // 必须把响应体读干净：不消费 data 时连接可能不被释放
      let received = 0
      response.on('data', (chunk: Buffer) => {
        received += chunk.length
        if (received > FEEDBACK_RESPONSE_MAX_BYTES)
          request.abort()
      })
      response.on('end', () => {
        if (settled)
          return
        settled = true
        clearTimeout(timer)
        const status = response.statusCode
        if (status >= 200 && status < 300)
          resolve()
        else if (status === 429)
          // 服务端两种 429（同 IP 限速、每日入库上限）合成一句，不暴露阈值维度
          reject(new Error('提交过于频繁或今日反馈量已达上限，请稍后再试'))
        else
          reject(new Error(`提交失败（HTTP ${status}），请稍后重试或通过其它渠道反馈`))
      })
      response.on('error', (err: Error) => fail(err))
    })

    request.on('abort', () => fail(new Error('提交被中断，请重试')))
    request.on('error', fail)
    request.write(body)
    request.end()
  })
}
