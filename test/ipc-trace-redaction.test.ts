import { describe, expect, it, vi } from 'vitest'

// trace 模块只用到 electron.ipcMain.handle；参数格式化是纯函数，单独验证脱敏边界
vi.mock('electron', () => ({ ipcMain: { handle: vi.fn() } }))

const { formatTracedArgs } = await import('../src/main/ipc/trace')

describe('ipc verbose 参数摘要脱敏', () => {
  it('登录、Cookie、房间暗号与发言通道一律不输出明文参数', () => {
    const sensitive = [
      'saveBilibiliCookie',
      'pocketSendSms',
      'pocketLoginByCode',
      'pocketLoginByPassword',
      'pocketLoginBySigua',
      'pocketLoginByToken',
      'pocketCheckRoomAnswer',
      'pocketSendRoomMessage',
    ] as const

    for (const channel of sensitive)
      expect(formatTracedArgs(channel, ['13800000000', 'secret-value'])).toBe('[已脱敏]')
  })

  it('普通通道仍保留参数摘要', () => {
    expect(formatTracedArgs('pocketGetRoomMessages', ['111', '222'])).toBe('"111", "222"')
    expect(formatTracedArgs('pocketGetAuthState', [])).toBe('')
  })
})
