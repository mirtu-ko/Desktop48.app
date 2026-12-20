import { readStoredRaw, writeStoredRaw } from '@renderer/utils/storage'
import { nextTick, ref, watch } from 'vue'

type LivePanel = 'announcement' | 'rank'

function usePanelPreference(key: string, fallback: boolean) {
  const saved = readStoredRaw(key)
  const state = ref(saved === '1' || saved === '0' ? saved === '1' : fallback)
  watch(state, value => writeStoredRaw(key, value ? '1' : '0'), { flush: 'sync' })
  return state
}

/** 工具栏只控制显隐，重新显示时沿用上次的展开状态。 */
export function useLivePanelVisibility(panel: LivePanel, compact: boolean) {
  return usePanelPreference(`desktop48:live:${panel}-visible`, !compact)
}

export function useLivePanelExpansion(panel: LivePanel) {
  const expanded = usePanelPreference(`desktop48:live:${panel}-expanded`, false)
  const toggleEl = ref<HTMLButtonElement | null>(null)

  async function toggle() {
    expanded.value = !expanded.value
    // 摘要和标题按钮交替挂载，键盘焦点跟随新按钮。
    await nextTick()
    toggleEl.value?.focus()
  }

  return { expanded, toggleEl, toggle }
}
