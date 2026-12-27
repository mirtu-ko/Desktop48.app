import { readFileSync } from 'node:fs'
import { fileURLToPath } from 'node:url'
import { describe, expect, it } from 'vitest'
import { expectSourceContains, expectSourceMatch } from './helpers/source'

/**
 * 录制结束信号接线守卫（纯逻辑已分别在 live-stream / ffmpeg-task-start 测试里覆盖）：
 * - LivePlayer 的录制取源必须经 resolveRecordSourceUrl，不能把回放 VOD 原样交出去；
 * - 直播结束/被删除的错误要回填空串，提示主进程收尾；
 * - tasks store 回填地址时只有 null 才放弃，空串必须透传（它代表“直播已结束”）。
 */

function readSource(relativePath: string): string {
  return readFileSync(fileURLToPath(new URL(relativePath, import.meta.url)), 'utf8').replace(/\r\n/g, '\n')
}

const LIVE_PLAYER = readSource('../src/renderer/src/components/player/LivePlayer.vue')
const TASKS = readSource('../src/renderer/src/stores/tasks.ts')
const TASK_IPC = readSource('../src/main/ipc/register-task-ipc.ts')

describe('录制结束信号接线', () => {
  it('录制取源走 resolveRecordSourceUrl', () => {
    expectSourceContains(LIVE_PLAYER, 'return resolveRecordSourceUrl(detail, props.source)')
  })

  it('下播/下架错误回填空串，普通错误仍返回 null', () => {
    const failedAt = LIVE_PLAYER.indexOf('①直播:获取录制源地址失败')
    expect(failedAt).toBeGreaterThan(-1)
    const catchBlock = LIVE_PLAYER.slice(failedAt, failedAt + 400)
    expect(catchBlock).toContain('isLiveEndedMessage(error.message)')
    expect(catchBlock).toContain('isLiveRemovedMessage(error.message)')
    expect(catchBlock).toMatch(/return ''/)
    expect(catchBlock).toContain('return null')
  })

  it('tasks store 只在 null 时放弃回填，空串透传给主进程', () => {
    expectSourceMatch(TASKS, /url === null \? undefined : config\.supplyUrl\(liveId, url\)/)
  })

  it('录制任务重编码 AAC 音频，避免 48 源录出无 AudioSpecificConfig 的无声音轨', () => {
    expectSourceMatch(TASK_IPC, /channelPrefix: 'recordTask'[\s\S]*?ffmpegArgs: \['-c:a', 'aac', '-b:a', '64k', '-f', 'flv'\]/)
  })
})
