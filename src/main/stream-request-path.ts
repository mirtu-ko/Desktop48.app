/**
 * 路径解析。畸形转义（`%E0%A4%A`、`%ZZ`）让 decodeURIComponent 抛 URIError，绝对形式
 * 请求目标的非法主机名（`GET http://[ HTTP/1.1`）让 new URL 抛 TypeError；在 try 之外会变成
 * uncaughtException 打崩主进程，本机任意网页一张 `<img src="http://127.0.0.1:39300/live/%ZZ.flv">`
 * 即可触发。故降级为 null，由调用方回 400。
 */
export function parseStreamRequestPath(rawUrl: string | undefined): string | null {
  try {
    return decodeURIComponent(new URL(rawUrl || '/', 'http://localhost').pathname)
  }
  catch {
    return null
  }
}
