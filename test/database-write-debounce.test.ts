import { mkdtempSync, readFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { describe, expect, it, vi } from 'vitest'
import { Database } from '../src/main/database'
import { SafeJSONFileSync } from '../src/main/safe-json-file-sync'

/**
 * 名单 / 升格的落盘是防抖的（见 database.ts 的 queueWrite）：
 * 一次写盘 = 备份 copyFile + 全量 stringify + fsync + rename，成员库满时单次数 MB 同步 I/O，
 * 连续点关注 / 屏蔽不该逐次付这个代价。
 *
 * 契约：改动先进内存（读立刻可见），300 ms 内合并成一次写盘；退出流程调用 flush() 强制落盘。
 */
function tempDatabaseFile(): string {
  return join(mkdtempSync(join(tmpdir(), 'desktop48-db-debounce-')), 'database.json')
}

describe('database 名单落盘防抖', () => {
  it('改动立刻可读，但不立即落盘', () => {
    const dbPath = tempDatabaseFile()
    const instance = new Database(dbPath)
    instance.init()
    // init() 会为全新库首次建文件（内容与内置模板不同即写）
    const afterInit = readFileSync(dbPath, 'utf8')
    instance.addMemberFlag('followed', 10001)
    instance.addMemberFlag('followed', 10002)

    // 内存读路径不受防抖影响
    expect(instance.getMemberFlagIds('followed')).toEqual([10001, 10002])
    // 防抖窗口内没有写盘：文件内容还停在 init() 那一刻
    expect(readFileSync(dbPath, 'utf8')).toBe(afterInit)
  })

  it('flush() 把合并后的改动一次写出', () => {
    const dbPath = tempDatabaseFile()
    const instance = new Database(dbPath)
    instance.init()
    instance.addMemberFlag('followed', 10001)
    instance.addMemberFlag('blocked', 10003)
    instance.removeMemberFlag('blocked', 10003)
    instance.setMemberFlags('blocked', [10004])
    instance.flush()

    expect(JSON.parse(readFileSync(dbPath, 'utf8'))).toMatchObject({
      followedMemberIds: [10001],
      blockedMemberIds: [10004],
    })
  })

  it('无待写改动时 flush() 不写盘', () => {
    const dbPath = tempDatabaseFile()
    const instance = new Database(dbPath)
    instance.init()
    instance.addMemberFlag('followed', 10001)
    instance.flush()

    const before = readFileSync(dbPath, 'utf8')
    instance.flush()
    expect(readFileSync(dbPath, 'utf8')).toBe(before)
  })

  it('写盘失败不吞改动：dirty 保留，下一次 flush 重试', () => {
    const dbPath = tempDatabaseFile()
    const instance = new Database(dbPath)
    instance.init()
    const afterInit = readFileSync(dbPath, 'utf8')
    // Windows 上文件被杀软 / 同步盘占用时 rename 会 EBUSY / EPERM，write 会 rethrow
    const writeSpy = vi.spyOn(SafeJSONFileSync.prototype, 'write')
    writeSpy.mockImplementationOnce(() => {
      throw new Error('EBUSY: resource busy or locked, rename')
    })

    instance.addMemberFlag('followed', 10001)
    expect(() => instance.flush()).toThrow('EBUSY')
    // 文件还是 init 那一刻的内容，但内存里的改动没丢
    expect(readFileSync(dbPath, 'utf8')).toBe(afterInit)
    expect(instance.getMemberFlagIds('followed')).toEqual([10001])

    // 下一次 flush（退出前必调）走真实写盘，改动落盘
    instance.flush()
    expect(readFileSync(dbPath, 'utf8')).not.toBe(afterInit)
    expect(JSON.parse(readFileSync(dbPath, 'utf8'))).toMatchObject({ followedMemberIds: [10001] })
    writeSpy.mockRestore()
  })
})
