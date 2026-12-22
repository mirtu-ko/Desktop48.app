import { readStoredRaw, writeStoredRaw } from '@renderer/utils/storage'
import { nextTick, ref, watch } from 'vue'

/** 互动榜面板的显隐 / 展开偏好。公告入口已迁到浮窗标题栏，不再走这里。 */
const RANK_PANEL_KEY = 'desktop48:live:rank'

function usePanelPreference(key: string, fallback: boolean) {
  const saved = readStoredRaw(key)
  const state = ref(saved === '1' || saved === '0' ? saved === '1' : fallback)
  watch(state, value => writeStoredRaw(key, value ? '1' : '0'), { flush: 'sync' })
  return state
}

/** 工具栏只控制显隐，重新显示时沿用上次的展开状态。 */
export function useLivePanelVisibility(compact: boolean) {
  return usePanelPreference(`${RANK_PANEL_KEY}-visible`, !compact)
}

export function useLivePanelExpansion() {
  const expanded = usePanelPreference(`${RANK_PANEL_KEY}-expanded`, false)
  const toggleEl = ref<HTMLButtonElement | null>(null)

  async function toggle() {
    expanded.value = !expanded.value
    // 摘要和标题按钮交替挂载，键盘焦点跟随新按钮。
    await nextTick()
    toggleEl.value?.focus()
  }

  return { expanded, toggleEl, toggle }
}
