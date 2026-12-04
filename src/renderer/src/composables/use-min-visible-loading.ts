import { onScopeDispose, ref, watch } from 'vue'

/**
 * 「指示最短可见时长」：把一闪而过的 loading 拉长到人眼可辨（阈值约 250ms）。
 * 列表接口回包常在几十毫秒内，指示亮不到两帧；这里只延长**指示**不延长数据：
 * 未满 minMs 时把指示多留一会儿，期间又升起则取消收起，不会「灭一下再亮」。
 *
 * 传入 getter（`() => props.loading`）而非值，内部 watch 才能跟随来源；
 * 每次调用返回独立状态，故放 composables 而不是 stores。
 *
 * @returns 供 UI 消费的可见性，避免用原始 loading 直接驱动指示
 */
export default function useMinVisibleLoading(isLoading: () => boolean, minMs = 600) {
  const visible = ref(false)
  /** 本轮指示点亮的时刻；只在 false → true 的上升沿重置 */
  let shownAt = 0
  let hideTimer: ReturnType<typeof setTimeout> | null = null

  function cancelHide() {
    if (hideTimer) {
      clearTimeout(hideTimer)
      hideTimer = null
    }
  }

  watch(isLoading, (loading) => {
    if (loading) {
      cancelHide()
      shownAt = Date.now()
      visible.value = true
      return
    }
    // shownAt 初值为 0 = 「从未点亮」，此时 remain 必然为负，不会误亮
    const remain = minMs - (Date.now() - shownAt)
    if (remain <= 0) {
      visible.value = false
      return
    }
    cancelHide()
    hideTimer = setTimeout(() => {
      hideTimer = null
      visible.value = false
    }, remain)
  }, { immediate: true })

  // 组件卸载 / 页面被销毁时清掉挂起的收起，避免带着定时器一起走
  onScopeDispose(cancelHide)

  return visible
}
