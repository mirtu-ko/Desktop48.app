import type { RequestOptions } from 'node:http'
import { once } from 'node:events'
import { createServer, request } from 'node:http'
import { expect, it, vi } from 'vitest'
import { LIVE_GIFT_SEND_URL } from '../src/common/pocket-api-urls'
import { postPocket } from '../src/main/pocket48/pocket-auth-core'

// 只把 HTTPS 出口换成本机 HTTP 服务，不模拟 postPocket，按服务端实际收到的正文计数。
const local = vi.hoisted(() => ({ url: '' }))
vi.mock('node:https', () => ({
  request: (url: string, options: RequestOptions) => {
    expect(url).toBe(LIVE_GIFT_SEND_URL)
    expect(options.agent).toBe(false)
    return request(local.url, options)
  },
}))
vi.mock('electron', () => ({
  net: {
    request() {
      throw new Error('送礼不能走 Chromium')
    },
  },
}))
vi.mock('../src/main/pocket48/client-profile', () => ({ clientHeaders: () => ({}) }))

it.each([200, 307, 308, 408, '断线'] as const)('送礼只发一次，不跟随跳转（%s）', async (status) => {
  const received: unknown[] = []
  const server = createServer((req, res) => {
    let body = ''
    req.setEncoding('utf8')
    req.on('data', (chunk) => {
      body += chunk
    })
    req.on('end', () => {
      received.push([req.method, req.url, req.headers.token, body])
      if (received.length === 1) {
        if (status === '断线') {
          req.socket.destroy()
          return
        }
        res.statusCode = status
        if (status === 307 || status === 308)
          res.setHeader('Location', '/redirected')
      }
      res.end('{"status":200,"content":{"giftNum":1}}')
    })
  })
  server.listen(0, '127.0.0.1')
  await once(server, 'listening')
  try {
    const address = server.address()
    if (!address || typeof address === 'string')
      throw new Error('未取得本机测试端口')
    local.url = `http://127.0.0.1:${address.port}/gift/send`
    const result = postPocket(LIVE_GIFT_SEND_URL, { giftNum: 1 }, 'test-token')
    if (status === 200)
      await expect(result).resolves.toMatchObject({ content: { giftNum: 1 } })
    else
      await expect(result).rejects.toThrow()
    expect(received).toEqual([['POST', '/gift/send', 'test-token', '{"giftNum":1}']])
  }
  finally {
    server.close()
  }
})
