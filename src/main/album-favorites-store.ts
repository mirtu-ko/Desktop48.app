/**
 * 曲目收藏的唯一存储：userData/album-favorites.json。
 *
 * 与 user-flags.json 同一思路：收藏是用户资产，单独成文件、改一次只写几百字节，
 * 不碰 1.6 MB 的 database.json；写入走 SafeJSONFileSync（tmp + fsync + rename 原子替换）。
 * 落盘防抖 300 ms，退出流程必须调 flush()，否则窗口期内的改动会丢（见 app.ts 的 before-quit）。
 *
 * 导入无副作用：单例懒创建，init() 由 app.ts 显式调用；filePath 可注入便于测试。
 */
import type { AlbumFavoritesFile, FavoriteTrack } from '@common/album-favorites'
import { existsSync, mkdirSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { normalizeAlbumFavorites } from '@common/album-favorites'
import { app } from 'electron'
import { log } from './logger'
import { SafeJSONFileSync } from './safe-json-file-sync'

/** 与 user-flags.json 相同的防抖窗口：连续收藏 / 取消合并成一次写盘 */
const FLUSH_DELAY_MS = 300

class AlbumFavoritesStore {
  private static store: AlbumFavoritesStore | null = null

  private readonly storage: SafeJSONFileSync<AlbumFavoritesFile>
  private readonly filePath: string
  private items: FavoriteTrack[] = []
  private dirty = false
  private flushTimer: ReturnType<typeof setTimeout> | null = null

  constructor(filePath?: string) {
    this.filePath = filePath ?? join(app.getPath('userData'), 'album-favorites.json')
    this.storage = new SafeJSONFileSync<AlbumFavoritesFile>(this.filePath)
  }

  public static instance(): AlbumFavoritesStore {
    this.store ??= new AlbumFavoritesStore()
    return this.store
  }

  /**
   * 读盘并清洗；文件缺失、内容与清洗结果不一致（脏数据 / 超限 / 旧结构）时回写，
   * 避免每次启动都重新洗一遍。启动只写这一种情况，正常启动不产生 fsync。
   */
  public init(): void {
    const dir = dirname(this.filePath)
    if (!existsSync(dir))
      mkdirSync(dir, { recursive: true })

    const stored = this.storage.read()
    const normalized = normalizeAlbumFavorites(stored)
    this.items = normalized

    const expected = JSON.stringify({ items: normalized })
    if (!stored || JSON.stringify(stored) !== expected)
      this.storage.write({ items: normalized })

    log('[album-favorites-store] 收藏文件路径', this.filePath, '条数', normalized.length)
  }

  /** 当前收藏（按收藏时间倒序）；IPC 序列化时复制，调用方改不到内部状态 */
  public getFavorites(): FavoriteTrack[] {
    return this.items
  }

  /**
   * 整份替换：渲染层每次改动都回传完整列表，主进程只做校验 + 合并 + 防抖落盘。
   * 内容与内存一致时直接返回，避免「打开面板触发的无害 set」也写一次盘。
   */
  public setFavorites(value: unknown): void {
    if (!Array.isArray(value) && !(value && typeof value === 'object' && Array.isArray((value as { items?: unknown }).items)))
      throw new Error('收藏列表格式不合法')

    const next = normalizeAlbumFavorites(value)
    if (JSON.stringify(next) === JSON.stringify(this.items))
      return

    this.items = next
    this.dirty = true
    this.scheduleFlush()
  }

  private scheduleFlush(): void {
    if (this.flushTimer)
      return
    this.flushTimer = setTimeout(() => {
      // 定时器里抛的异常没人接，会直接变成 uncaughtException；记日志并保留 dirty，
      // 下次改动或退出前的 flush 会重试
      try {
        this.flush()
      }
      catch (error) {
        log('[album-favorites-store] 防抖落盘失败，等待下次重试:', error)
      }
    }, FLUSH_DELAY_MS)
    this.flushTimer.unref?.()
  }

  /** 立即落盘待写的收藏改动；退出流程（before-quit）必须调用 */
  public flush(): void {
    if (this.flushTimer) {
      clearTimeout(this.flushTimer)
      this.flushTimer = null
    }
    if (!this.dirty)
      return
    // 先写盘再清脏标记：write 会 rethrow，先清的话失败一次改动就静默丢了
    this.storage.write({ items: this.items })
    this.dirty = false
  }
}

export { AlbumFavoritesStore }
