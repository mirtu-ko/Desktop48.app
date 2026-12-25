import { beforeEach, describe, expect, it, vi } from 'vitest'

const { electronMock, state } = vi.hoisted(() => ({
  electronMock: {
    clipboard: { writeText: vi.fn() },
    ipcMain: { handle: vi.fn() },
  },
  state: {
    isDev: true,
    token: 'secret-dev-token',
  },
}))

vi.mock('electron', () => electronMock)
vi.mock('../src/main/electron-platform', () => ({
  get isDev() {
    return state.isDev
  },
}))
vi.mock('../src/main/pocket48/pocket-auth', () => ({
  getToken: () => state.token,
}))

const {
  copyPocketTokenToClipboard,
  DEV_TOKEN_COPY_SHORTCUT,
  registerDevTokenDebugIPC,
} = await import('../src/main/dev/token-debug')

beforeEach(() => {
  state.isDev = true
  state.token = 'secret-dev-token'
  electronMock.clipboard.writeText.mockClear()
  electronMock.ipcMain.handle.mockClear()
})

describe('dev token debug', () => {
  it('开发模式复制当前 token 到剪贴板', () => {
    expect(copyPocketTokenToClipboard()).toEqual({ ok: true })
    expect(electronMock.clipboard.writeText).toHaveBeenCalledWith('secret-dev-token')
  })

  it('未登录时不写剪贴板并返回原因', () => {
    state.token = ''
    expect(copyPocketTokenToClipboard()).toEqual({ ok: false, reason: '当前未登录口袋48账号' })
    expect(electronMock.clipboard.writeText).not.toHaveBeenCalled()
  })

  it('非开发模式拒绝复制且不注册 IPC', () => {
    state.isDev = false
    expect(copyPocketTokenToClipboard()).toEqual({ ok: false, reason: '仅开发模式可用' })
    expect(electronMock.clipboard.writeText).not.toHaveBeenCalled()

    registerDevTokenDebugIPC()
    expect(electronMock.ipcMain.handle).not.toHaveBeenCalled()
  })

  it('开发模式注册复制通道，handler 返回复制结果', async () => {
    registerDevTokenDebugIPC()
    expect(electronMock.ipcMain.handle).toHaveBeenCalledWith('dev:pocket-token:copy', expect.any(Function))

    const handler = electronMock.ipcMain.handle.mock.calls.find(([channel]) => channel === 'dev:pocket-token:copy')![1] as () => { ok: boolean }
    expect(handler()).toEqual({ ok: true })
    expect(electronMock.clipboard.writeText).toHaveBeenCalledWith('secret-dev-token')
    expect(DEV_TOKEN_COPY_SHORTCUT).toMatch(/T$/)
  })
})
