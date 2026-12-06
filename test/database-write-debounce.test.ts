import { mkdtempSync, readFileSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { describe, expect, it, vi } from 'vitest'
import { Database } from '../src/main/database'
import { SafeJSONFileSync } from '../src/main/safe-json-file-sync'

/**
 * 落盘防抖与冷热拆表（database.ts）：
 * - 用户标记（关注 / 屏蔽 / 本地升格）独立落盘到 user-flags.json（KB 级），绝不重写 1.6 MB 的 database.json；
 * - 改动先进内存（读立刻可见），300 ms 内合并成一次写盘；退出流程调 flush() 强制落盘。
 */
function tempDatabaseFile(): string {
  return join(mkdtempSync(join(tmpdir(), 'desktop48-db-debounce-')), 'database.json')
}

function flagsFileOf(dbPath: string): string {
  return join(dirname(dbPath), 'user-flags.json')
}

describe('database 名单落盘防抖与冷热分离', () => {
  it('改动立刻可读，但不立即落盘', () => {
    const dbPath = tempDatabaseFile()
    const flagsPath = flagsFileOf(dbPath)
    const instance = new Database(dbPath)
    instance.init()
    const afterInit = readFileSync(flagsPath, 'utf8')
    instance.addMemberFlag('followed', 10001)
    instance.addMemberFlag('followed', 10002)

    // 内存读路径不受防抖影响
    expect(instance.getMemberFlagIds('followed')).toEqual([10001, 10002])
    // 防抖窗口内没有写盘：文件内容还停在 init() 那一刻
    expect(readFileSync(flagsPath, 'utf8')).toBe(afterInit)
  })

  it('flush() 只把合并后的改动写出到 user-flags.json，不触碰 database.json', () => {
    const dbPath = tempDatabaseFile()
    const flagsPath = flagsFileOf(dbPath)
    const instance = new Database(dbPath)
    instance.init()
    const dbAfterInit = readFileSync(dbPath, 'utf8')

    const writeSpy = vi.spyOn(SafeJSONFileSync.prototype, 'write')
    instance.addMemberFlag('followed', 10001)
    instance.addMemberFlag('blocked', 10003)
    instance.removeMemberFlag('blocked', 10003)
    instance.setMemberFlags('blocked', [10004])
    instance.flush()

    // 只写了一次 user-flags.json，database.json 字节级不变
    expect(writeSpy).toHaveBeenCalledTimes(1)
    expect(readFileSync(dbPath, 'utf8')).toBe(dbAfterInit)
    expect(JSON.parse(readFileSync(flagsPath, 'utf8'))).toMatchObject({
      followedMemberIds: [10001],
      blockedMemberIds: [10004],
    })
    writeSpy.mockRestore()
  })

  it('无待写改动时 flush() 不写盘', () => {
    const dbPath = tempDatabaseFile()
    const instance = new Database(dbPath)
    instance.init()
    instance.addMemberFlag('followed', 10001)
    instance.flush()

    const writeSpy = vi.spyOn(SafeJSONFileSync.prototype, 'write')
    instance.flush()
    expect(writeSpy).not.toHaveBeenCalled()
    writeSpy.mockRestore()
  })

  it('写盘失败不吞改动：dirty 保留，下一次 flush 重试', () => {
    const dbPath = tempDatabaseFile()
    const flagsPath = flagsFileOf(dbPath)
    const instance = new Database(dbPath)
    instance.init()
    const afterInit = readFileSync(flagsPath, 'utf8')
    // Windows 上文件被杀软 / 同步盘占用时 rename 会 EBUSY / EPERM，write 会 rethrow
    const writeSpy = vi.spyOn(SafeJSONFileSync.prototype, 'write')
    writeSpy.mockImplementationOnce(() => {
      throw new Error('EBUSY: resource busy or locked, rename')
    })

    instance.addMemberFlag('followed', 10001)
    expect(() => instance.flush()).toThrow('EBUSY')
    // 文件还是 init 那一刻的内容，但内存里的改动没丢
    expect(readFileSync(flagsPath, 'utf8')).toBe(afterInit)
    expect(instance.getMemberFlagIds('followed')).toEqual([10001])

    // 下一次 flush（退出前必调）走真实写盘，改动落盘
    instance.flush()
    expect(readFileSync(flagsPath, 'utf8')).not.toBe(afterInit)
    expect(JSON.parse(readFileSync(flagsPath, 'utf8'))).toMatchObject({ followedMemberIds: [10001] })
    writeSpy.mockRestore()
  })

  it('旧库迁移：init() 将 database.json 里的名单迁入 user-flags.json 并清理旧字段，二次启动零写盘', () => {
    const dbPath = tempDatabaseFile()
    const flagsPath = flagsFileOf(dbPath)
    writeFileSync(dbPath, JSON.stringify({
      starInfo: [{ userId: 10001, realName: '成员A', teamId: 1 }],
      teamInfo: [{ teamId: 1, teamColor: '90CCEA' }],
      hiddenMemberIds: [10002],
      followedMemberIds: ['10001'],
    }))

    const instance = new Database(dbPath)
    instance.init()

    expect(instance.getMemberFlagIds('blocked')).toEqual([10002])
    expect(instance.getMemberFlagIds('followed')).toEqual([10001])
    expect(instance.getMemberFlags('followed')).toMatchObject([
      { userId: 10001, realName: '成员A', teamColor: '90CCEA' },
    ])
    expect(instance.getMemberInfo(10001)).toMatchObject({
      userId: 10001,
      realName: '成员A',
      teamColor: '90CCEA',
    })

    // user-flags.json 持有热数据，database.json 已清理旧热字段
    expect(JSON.parse(readFileSync(flagsPath, 'utf8'))).toEqual({
      blockedMemberIds: [10002],
      followedMemberIds: ['10001'],
    })
    const migratedDb = JSON.parse(readFileSync(dbPath, 'utf8'))
    expect('blockedMemberIds' in migratedDb).toBe(false)
    expect('followedMemberIds' in migratedDb).toBe(false)
    expect('hiddenMemberIds' in migratedDb).toBe(false)

    // 迁移后二次启动：冷热两文件均无变更，零写盘
    const writeSpy = vi.spyOn(SafeJSONFileSync.prototype, 'write')
    const restarted = new Database(dbPath)
    restarted.init()
    expect(writeSpy).not.toHaveBeenCalled()
    expect(restarted.getMemberFlagIds('followed')).toEqual([10001])
    writeSpy.mockRestore()
  })

  it('user-flags.json 已存在时以它为准，不被 database.json 残留旧值覆盖', () => {
    const dbPath = tempDatabaseFile()
    const flagsPath = flagsFileOf(dbPath)
    writeFileSync(dbPath, JSON.stringify({
      starInfo: [],
      followedMemberIds: [99999],
    }))
    writeFileSync(flagsPath, JSON.stringify({
      blockedMemberIds: [],
      followedMemberIds: [10001],
    }))

    const instance = new Database(dbPath)
    instance.init()

    expect(instance.getMemberFlagIds('followed')).toEqual([10001])
    expect('followedMemberIds' in JSON.parse(readFileSync(dbPath, 'utf8'))).toBe(false)
  })

  it('user-flags.json 缺字段时按字段级回退到旧库，不把名单当空丢掉', () => {
    const dbPath = tempDatabaseFile()
    const flagsPath = flagsFileOf(dbPath)
    writeFileSync(dbPath, JSON.stringify({
      starInfo: [],
      blockedMemberIds: [10002],
      followedMemberIds: [10001],
    }))
    // 半写 / 手改出来的残缺热文件：只有 followed，没有 blocked
    writeFileSync(flagsPath, JSON.stringify({ followedMemberIds: [10003] }))

    const instance = new Database(dbPath)
    instance.init()

    // 有值的字段仍以热文件为准，缺字段回退旧库（一旦当空，后面的旧字段清理就无从恢复）
    expect(instance.getMemberFlagIds('followed')).toEqual([10003])
    expect(instance.getMemberFlagIds('blocked')).toEqual([10002])
    // 回退结果补写回热文件，旧库字段照常清理
    expect(JSON.parse(readFileSync(flagsPath, 'utf8'))).toEqual({
      blockedMemberIds: [10002],
      followedMemberIds: [10003],
    })
    expect('blockedMemberIds' in JSON.parse(readFileSync(dbPath, 'utf8'))).toBe(false)
  })
})
