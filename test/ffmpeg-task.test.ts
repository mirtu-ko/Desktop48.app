import type { TaskSnapshot } from '../src/main/ffmpeg/task-registry'
import { describe, expect, it } from 'vitest'
import { parseProgressTime } from '../src/main/ffmpeg/ffmpeg-process'
import { nextAvailablePath } from '../src/main/ffmpeg/output-path'
import { TaskRegistry } from '../src/main/ffmpeg/task-registry'

describe('parseProgressTime（ffmpeg stderr 进度解析）', () => {
  it('匹配 time=hh:mm:ss.xx 行', () => {
    expect(parseProgressTime('frame= 100 fps=30 time=00:01:23.45 bitrate=1000kbps')).toBe('00:01:23.45')
    expect(parseProgressTime('time=01:00:00.00')).toBe('01:00:00.00')
  })

  it('无匹配返回 null（含空串）', () => {
    expect(parseProgressTime('Input #0, hls')).toBeNull()
    expect(parseProgressTime('')).toBeNull()
  })
})

describe('nextAvailablePath（输出文件冲突序号，A-06）', () => {
  const existsOf = (taken: string[]) => (p: string) => taken.includes(p)

  it('目标不存在时原样返回', () => {
    expect(nextAvailablePath('/d/甲202609051200.mp4', existsOf([]))).toBe('/d/甲202609051200.mp4')
  })

  it('冲突时追加 (n) 序号，跳过已占用序号', () => {
    const taken = ['/d/a.mp4', '/d/a (2).mp4', '/d/a (3).mp4']
    expect(nextAvailablePath('/d/a.mp4', existsOf(taken))).toBe('/d/a (4).mp4')
    expect(nextAvailablePath('/d/a.mp4', existsOf(['/d/a.mp4']))).toBe('/d/a (2).mp4')
  })

  it('无扩展名文件也能处理', () => {
    expect(nextAvailablePath('/d/a', existsOf(['/d/a']))).toBe('/d/a (2)')
  })
})

describe('taskRegistry（快照 + closePromise 注册表）', () => {
  const snapshotOf = (liveId: string): TaskSnapshot => ({
    liveId,
    url: 'rtmp://x',
    filename: `${liveId}.mp4`,
    filePath: `/d/${liveId}.mp4`,
    saveDirectory: '/d',
    status: 'running',
    startedAt: 0,
  })

  it('list/remove/get 基本生命周期', () => {
    const registry = new TaskRegistry()
    registry.put(snapshotOf('a'))
    registry.put(snapshotOf('b'))
    expect(registry.list().map(s => s.liveId)).toEqual(['a', 'b'])
    registry.remove('a')
    expect(registry.get('a')).toBeUndefined()
    expect(registry.list().map(s => s.liveId)).toEqual(['b'])
  })

  it('markFinish/markError 只更新已存在的快照，不存在时静默', () => {
    const registry = new TaskRegistry()
    registry.put(snapshotOf('a'))
    const claimOfA = registry.claim('a', '/d/a.mp4', Promise.resolve())
    registry.markFinish('a', claimOfA)
    expect(registry.get('a')!.status).toBe('finish')

    registry.put(snapshotOf('b'))
    const claimOfB = registry.claim('b', '/d/b.mp4', Promise.resolve())
    registry.markError('b', claimOfB, 'boom')
    expect(registry.get('b')!.status).toBe('error')
    expect(registry.get('b')!.error).toBe('boom')
    // 不存在的 liveId 不抛错
    const ghost = registry.claim('ghost', '/d/ghost.mp4', Promise.resolve())
    expect(() => registry.markFinish('ghost', ghost)).not.toThrow()
    expect(() => registry.markError('ghost', ghost, 'x')).not.toThrow()
  })

  it('凭据失效的旧回调不得改到接任的新占用 / 新快照', () => {
    const registry = new TaskRegistry()
    registry.put(snapshotOf('a'))
    const old = registry.claim('a', '/d/a.mp4', Promise.resolve())
    registry.release('a', old)

    // 新任务接管同一 liveId
    registry.put({ ...snapshotOf('a'), filePath: '/d/a (2).mp4' })
    const fresh = registry.claim('a', '/d/a (2).mp4', Promise.resolve())

    // 旧进程迟到的 close / stop 回调
    registry.markFinish('a', old)
    registry.markError('a', old, 'boom')
    registry.markStopping('a', old)
    registry.release('a', old)

    expect(registry.get('a')!.status).toBe('running')
    expect(registry.getClaim('a')).toBe(fresh)
    expect(fresh.stopping).toBe(false)
    expect(registry.isPathClaimed('/d/a (2).mp4')).toBe(true)
  })

  it('占用登记 / 释放（同 liveId 重启串行保护）', async () => {
    const registry = new TaskRegistry()
    expect(registry.getClaim('a')).toBeUndefined()

    let release!: () => void
    const gate = new Promise<void>((resolve) => {
      release = resolve
    })
    registry.claim('a', '/d/a.mp4', gate)
    const claim = registry.getClaim('a')!
    expect(claim.close).toBe(gate)
    expect(claim.filePath).toBe('/d/a.mp4')
    expect(claim.stopping).toBe(false)

    let closed = false
    void claim.close.then(() => {
      closed = true
    })
    await Promise.resolve()
    expect(closed).toBe(false)
    release()
    await gate
    expect(closed).toBe(true)

    registry.release('a', claim)
    expect(registry.getClaim('a')).toBeUndefined()
    // 凭据已失效 / 无占用时静默
    expect(() => registry.release('a', claim)).not.toThrow()
    expect(() => registry.release('ghost', claim)).not.toThrow()
  })

  it('markStopping 只标记已存在的占用', () => {
    const registry = new TaskRegistry()
    const foreign = registry.claim('x', '/d/x.mp4', Promise.resolve())
    expect(() => registry.markStopping('ghost', foreign)).not.toThrow()
    const claim = registry.claim('a', '/d/a.mp4', Promise.resolve())
    registry.markStopping('a', claim)
    expect(registry.getClaim('a')!.stopping).toBe(true)
  })

  it('isPathClaimed：占用表按路径查重（文件落盘前磁盘查不到）', () => {
    const registry = new TaskRegistry()
    expect(registry.isPathClaimed('/d/a.mp4')).toBe(false)
    registry.claim('a', '/d/a.mp4', Promise.resolve())
    expect(registry.isPathClaimed('/d/a.mp4')).toBe(true)
    expect(registry.isPathClaimed('/d/a (2).mp4')).toBe(false)
    registry.release('a', registry.getClaim('a')!)
    expect(registry.isPathClaimed('/d/a.mp4')).toBe(false)
  })

  it('resumeClaim：续录沿用同一凭据，换新分段路径并累计次数', () => {
    const registry = new TaskRegistry()
    const claim = registry.claim('a', '/d/a.mp4', Promise.resolve())
    expect(claim.attempts).toBe(0)

    const second = Promise.resolve()
    registry.resumeClaim(claim, '/d/a (2).mp4', second)
    expect(registry.getClaim('a')).toBe(claim)
    expect(claim.filePath).toBe('/d/a (2).mp4')
    expect(claim.close).toBe(second)
    expect(claim.attempts).toBe(1)
    // 旧分段路径不再算占用，新分段路径算
    expect(registry.isPathClaimed('/d/a.mp4')).toBe(false)
    expect(registry.isPathClaimed('/d/a (2).mp4')).toBe(true)
  })
})
