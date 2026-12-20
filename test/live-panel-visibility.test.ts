import { afterEach, expect, it, vi } from 'vitest'
import { useLivePanelExpansion, useLivePanelVisibility } from '../src/renderer/src/composables/use-live-panel-visibility'

afterEach(() => {
  vi.unstubAllGlobals()
})

it('公告与互动榜遵循相同的窗口默认值，独立记忆显隐并沿用原榜单偏好', () => {
  const storage = new Map<string, string>()
  vi.stubGlobal('localStorage', {
    getItem: (key: string) => storage.get(key),
    setItem: (key: string, value: string) => storage.set(key, value),
  })
  for (const panel of ['announcement', 'rank'] as const) {
    expect(useLivePanelVisibility(panel, true).value).toBe(false)
    expect(useLivePanelVisibility(panel, false).value).toBe(true)
  }
  storage.set('desktop48:live:rank-visible', '0')
  const announcement = useLivePanelVisibility('announcement', false)
  const rank = useLivePanelVisibility('rank', false)
  expect(rank.value).toBe(false)
  expect(announcement.value).toBe(true)
  announcement.value = false
  rank.value = true
  expect(useLivePanelVisibility('announcement', false).value).toBe(false)
  expect(useLivePanelVisibility('rank', true).value).toBe(true)
})

it('公告默认折叠，显隐与展开独立记忆，保留原有互动榜展开偏好', async () => {
  const storage = new Map([['desktop48:live:rank-expanded', '1']])
  vi.stubGlobal('localStorage', {
    getItem: (key: string) => storage.get(key),
    setItem: (key: string, value: string) => storage.set(key, value),
  })
  const announcement = useLivePanelExpansion('announcement')
  const visible = useLivePanelVisibility('announcement', false)
  expect(announcement.expanded.value).toBe(false)
  expect(useLivePanelExpansion('rank').expanded.value).toBe(true)

  await announcement.toggle()
  visible.value = false
  expect(useLivePanelExpansion('announcement').expanded.value).toBe(true)
  expect(useLivePanelVisibility('announcement', false).value).toBe(false)

  await announcement.toggle()
  expect(useLivePanelExpansion('announcement').expanded.value).toBe(false)
  expect(useLivePanelExpansion('rank').expanded.value).toBe(true)
})

it('存储不可用时仍能在当前窗口切换', () => {
  const fail = () => {
    throw new Error('storage unavailable')
  }
  vi.stubGlobal('localStorage', { getItem: fail, setItem: fail })
  const visible = useLivePanelVisibility('announcement', true)
  visible.value = true
  expect(visible.value).toBe(true)
})
