import { afterEach, expect, it, vi } from 'vitest'
import { useLivePanelExpansion, useLivePanelVisibility } from '../src/renderer/src/composables/use-live-panel-visibility'

function stubStorage(storage: Map<string, string>) {
  vi.stubGlobal('localStorage', {
    getItem: (key: string) => storage.get(key),
    setItem: (key: string, value: string) => storage.set(key, value),
  })
}

afterEach(() => {
  vi.unstubAllGlobals()
})

it('互动榜显隐按窗口形态给默认值，并独立记忆当前选择', () => {
  const storage = new Map<string, string>()
  stubStorage(storage)
  expect(useLivePanelVisibility(true).value).toBe(false)
  expect(useLivePanelVisibility(false).value).toBe(true)

  storage.set('desktop48:live:rank-visible', '0')
  const rank = useLivePanelVisibility(false)
  expect(rank.value).toBe(false)
  rank.value = true
  expect(storage.get('desktop48:live:rank-visible')).toBe('1')
  expect(useLivePanelVisibility(true).value).toBe(true)
  expect(useLivePanelVisibility(false).value).toBe(true)
})

it('互动榜默认折叠，沿用旧的展开偏好键，显隐与展开互不影响', async () => {
  const fresh = new Map<string, string>()
  stubStorage(fresh)
  expect(useLivePanelExpansion().expanded.value).toBe(false)

  const storage = new Map([['desktop48:live:rank-expanded', '1']])
  stubStorage(storage)
  const rank = useLivePanelExpansion()
  const visible = useLivePanelVisibility(false)
  expect(rank.expanded.value).toBe(true)

  visible.value = false
  expect(useLivePanelVisibility(false).value).toBe(false)
  expect(rank.expanded.value).toBe(true)

  await rank.toggle()
  expect(storage.get('desktop48:live:rank-expanded')).toBe('0')
  expect(useLivePanelExpansion().expanded.value).toBe(false)
  expect(useLivePanelVisibility(false).value).toBe(false)
})

it('存储不可用时仍能在当前窗口切换', () => {
  const fail = () => {
    throw new Error('storage unavailable')
  }
  vi.stubGlobal('localStorage', { getItem: fail, setItem: fail })
  const visible = useLivePanelVisibility(true)
  visible.value = true
  expect(visible.value).toBe(true)
})
