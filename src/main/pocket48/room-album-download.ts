import type { RoomAlbumDownloadProgress, RoomAlbumDownloadResult, RoomAlbumDownloadSource } from '@preload/ipc-contract'
import type { IpcMainInvokeEvent, WebContents } from 'electron'
import { Buffer } from 'node:buffer'
import fs from 'node:fs'
import path from 'node:path'
import { SITE_USER_AGENT } from '@common/android-device'
import { buildAlbumFileName, isSmallImage } from '@common/image-download'
import { app, dialog, nativeImage, net } from 'electron'
import { sendIpc } from '../ipc/send'
import { handleTraced } from '../ipc/trace'
import { log, warn } from '../logger'
import { isAllowedUrl } from '../net/allowed-hosts'
import { guardRedirects } from '../net/net-redirect-guard'

/** 单张图片上限与请求超时：防止异常响应占内存 / 卡住整批 */
const MAX_IMAGE_BYTES = 40 * 1024 * 1024
const REQUEST_TIMEOUT_MS = 30 * 1000
const MAX_IMAGES = 1000

interface FetchedImage {
  data: Buffer
  contentType: string
}

function fetchImage(url: string): Promise<FetchedImage> {
  if (!isAllowedUrl(url))
    return Promise.reject(new Error(`图片地址不在白名单中: ${url}`))

  return new Promise((resolve, reject) => {
    const request = net.request({ url, method: 'GET' })
    // 与站点图片请求保持一致 UA，避免部分 CDN 拒绝 Electron 默认标识
    request.setHeader('User-Agent', SITE_USER_AGENT)
    request.setHeader('accept', 'image/avif,image/webp,image/apng,image/svg+xml,image/*,*/*;q=0.8')
    let settled = false
    let timer: ReturnType<typeof setTimeout> | null = null

    const cleanup = () => {
      if (timer) {
        clearTimeout(timer)
        timer = null
      }
    }
    const fail = (error: Error) => {
      if (settled)
        return
      settled = true
      cleanup()
      request.abort()
      reject(error)
    }
    const succeed = (image: FetchedImage) => {
      if (settled)
        return
      settled = true
      cleanup()
      resolve(image)
    }

    timer = setTimeout(() => {
      fail(new Error(`图片请求超时（${REQUEST_TIMEOUT_MS}ms）: ${url}`))
    }, REQUEST_TIMEOUT_MS)

    // 入口白名单之外还要守重定向：只校验初始 URL 挡不住 302 跳到内网/任意主机
    guardRedirects(request, fail)
    request.on('response', (response) => {
      if (settled) {
        request.abort()
        return
      }
      const statusCode = response.statusCode ?? 0
      if (statusCode < 200 || statusCode >= 300) {
        fail(new Error(`HTTP ${statusCode}`))
        return
      }
      const lengthHeader = response.headers['content-length']
      const contentLength = Number((Array.isArray(lengthHeader) ? lengthHeader[0] : lengthHeader) || 0)
      if (Number.isFinite(contentLength) && contentLength > MAX_IMAGE_BYTES) {
        fail(new Error(`图片超过 ${MAX_IMAGE_BYTES / 1024 / 1024}MB 上限`))
        return
      }
      const contentTypeHeader = response.headers['content-type']
      const contentType = String((Array.isArray(contentTypeHeader) ? contentTypeHeader[0] : contentTypeHeader) || '')
      if (contentType.startsWith('text/') || contentType.includes('json') || contentType.includes('html')) {
        fail(new Error(`响应不是图片: ${contentType}`))
        return
      }
      const chunks: Buffer[] = []
      let received = 0
      response.on('data', (chunk: Buffer) => {
        if (settled)
          return
        received += chunk.length
        if (received > MAX_IMAGE_BYTES) {
          fail(new Error(`图片超过 ${MAX_IMAGE_BYTES / 1024 / 1024}MB 上限`))
          return
        }
        chunks.push(chunk)
      })
      response.on('end', () => {
        if (settled)
          return
        if (!received) {
          fail(new Error('图片响应为空'))
          return
        }
        succeed({ data: Buffer.concat(chunks), contentType })
      })
      response.on('aborted', () => fail(new Error('图片响应被中断')))
      response.on('error', error => fail(error instanceof Error ? error : new Error(String(error))))
    })
    request.on('abort', () => fail(new Error('图片请求被中断')))
    request.on('error', error => fail(error instanceof Error ? error : new Error(String(error))))
    request.end()
  })
}

/** 用 Electron 自带解码器读尺寸；格式不支持按未知处理，不误过滤 */
function imageSize(data: Buffer): { width: number, height: number } {
  try {
    return nativeImage.createFromBuffer(data).getSize()
  }
  catch {
    return { width: 0, height: 0 }
  }
}

/** 以 wx 模式写入并自动避让重名；返回最终路径 */
async function writeUniqueFile(directory: string, preferredName: string, data: Buffer): Promise<string> {
  const parsed = path.parse(preferredName)
  for (let index = 0; index < 10_000; index += 1) {
    const name = index === 0 ? preferredName : `${parsed.name}-${index}${parsed.ext}`
    const target = path.join(directory, name)
    try {
      await fs.promises.writeFile(target, data, { flag: 'wx' })
      return target
    }
    catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'EEXIST')
        throw error
    }
  }
  throw new Error(`同名文件过多: ${preferredName}`)
}

function emitProgress(sender: WebContents, progress: RoomAlbumDownloadProgress): void {
  sendIpc(sender, 'roomAlbumDownloadProgress', progress)
}

async function runDownload(
  sender: WebContents,
  sources: RoomAlbumDownloadSource[],
  filterSmall: boolean,
): Promise<RoomAlbumDownloadResult> {
  const picked = await dialog.showOpenDialog({
    title: '选择相册图片保存目录',
    buttonLabel: '保存到这里',
    defaultPath: app.getPath('downloads'),
    properties: ['openDirectory', 'createDirectory'],
  })
  if (picked.canceled || !picked.filePaths[0]) {
    return { canceled: true, directory: '', downloaded: 0, skipped: 0, failed: 0 }
  }

  const directory = picked.filePaths[0]
  const selected = sources.slice(0, MAX_IMAGES)
  const result: RoomAlbumDownloadResult = {
    canceled: false,
    directory,
    downloaded: 0,
    skipped: 0,
    failed: Math.max(0, sources.length - selected.length),
  }
  let processed = 0

  for (const [index, source] of selected.entries()) {
    try {
      if (!source || typeof source.url !== 'string' || !isAllowedUrl(source.url)) {
        result.failed += 1
        warn('[room-album-download] 跳过非白名单图片:', source?.url)
      }
      else if (filterSmall && isSmallImage(source.width, source.height)) {
        result.skipped += 1
      }
      else {
        const image = await fetchImage(source.url)
        const size = source.width && source.height
          ? { width: source.width, height: source.height }
          : imageSize(image.data)
        if (filterSmall && isSmallImage(size.width, size.height)) {
          result.skipped += 1
        }
        else {
          const filename = buildAlbumFileName({
            timestamp: source.msgTime,
            nickname: source.nickname,
            width: size.width,
            height: size.height,
            sequence: index + 1,
            url: source.url,
            contentType: image.contentType,
          })
          await writeUniqueFile(directory, filename, image.data)
          result.downloaded += 1
        }
      }
    }
    catch (error) {
      result.failed += 1
      warn('[room-album-download] 图片下载失败:', source?.url, error)
    }
    processed += 1
    emitProgress(sender, {
      processed,
      total: sources.length,
      downloaded: result.downloaded,
      skipped: result.skipped,
      failed: result.failed,
    })
  }

  log(`[room-album-download] 完成：下载 ${result.downloaded}，过滤 ${result.skipped}，失败 ${result.failed}`)
  return result
}

/**
 * 房间相册批量下载：目录只弹一次，随后逐张请求写盘。
 * 不走 Chromium 的 `<a download>`，免得每张图弹一次「另存为」。
 */
export function registerRoomAlbumDownloadIPC(): void {
  handleTraced('roomAlbumDownload', (
    event: IpcMainInvokeEvent,
    sources: RoomAlbumDownloadSource[],
    filterSmall: boolean,
  ) => runDownload(event.sender, sources, filterSmall))
}
