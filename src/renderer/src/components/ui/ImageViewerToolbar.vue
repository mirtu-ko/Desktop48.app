<script setup lang="ts">
// 全屏预览工具条：EP 默认那排（缩放 / 原始尺寸 / 旋转）末尾追加「下载」。
// 必须整排自己画（提供 #toolbar 插槽就会全量替换 fallback）；尺寸/配色/分隔线由宿主样式提供。
import type { ImageNameMeta } from '@renderer/utils/image-download'
import { Download, RefreshLeft, RefreshRight, ScaleToOriginal, ZoomIn, ZoomOut } from '@element-plus/icons-vue'
import { debugLog } from '@renderer/utils/debug'
import { downloadImage } from '@renderer/utils/image-download'
import { trackEvent } from '@renderer/utils/umami'
import { createWheelZoomStepper } from '@renderer/utils/wheel-zoom'
import { useEventListener } from '@vueuse/core'
import { ElMessage } from 'element-plus'
import { ref } from 'vue'

const props = defineProps<{
  /** viewer 的动作入口（zoomIn/zoomOut/clockwise/anticlockwise） */
  actions: (action: string) => void
  /** 切换「适应窗口 / 原始尺寸」 */
  reset: () => void
  /** 与 viewer 的 urlList 同序，下载时按 activeIndex 取当前这张 */
  urls: string[]
  activeIndex: number
  /**
   * 与 urls 同序的命名元数据（昵称 / 消息时间），缺失项沿用 URL 原名；
   * 必须同序，按 activeIndex 取当前张。
   */
  nameMetas?: Array<ImageNameMeta | undefined>
  /** 来源，仅用于埋点区分入口 */
  from: 'room' | 'essence' | 'date' | 'album'
  /** 房主名，仅用于埋点 */
  starName?: string
}>()

const downloading = ref(false)

/**
 * 触控板捏合 / 连续滚动的缩放折算：EP 对每个 wheel 事件都无条件 ×1.2（不看 delta 大小、
 * 近乎不节流），捏合连发几十个小 delta 会指数级冲到上限。这里在 document 捕获阶段先把
 * 事件截下，吞掉 EP 绑在 wrapper 上的处理（stopPropagation 到不了它），改为按累计量
 * 折算步进（见 utils/wheel-zoom）。本组件只在 viewer 打开时挂载、关闭即卸载，
 * 监听随挂载/卸载自动增删，不需要手动判断预览是否开着。
 */
const wheelZoom = createWheelZoomStepper({ pageHeightPx: () => window.innerHeight })

function onWheel(event: WheelEvent) {
  const steps = wheelZoom(event)
  // 捕获阶段截断：EP 的 wheel 监听在 wrapper（冒泡段）上，这里先吞掉它本次不缩放；
  // 步数未攒够时同样只吞不放，避免小 delta 漏回 EP 按一事件一步放大
  event.stopPropagation()
  // 捏合时连浏览器页面缩放一并挡下（EP 另有个全局 handler 做同款事，但已被上面截断）
  if (event.ctrlKey)
    event.preventDefault()
  if (!steps)
    return
  const action = steps > 0 ? 'zoomIn' : 'zoomOut'
  for (let i = 0; i < Math.abs(steps); i++)
    props.actions(action)
}

useEventListener(document, 'wheel', onWheel, { capture: true, passive: false })

async function onDownload() {
  const url = props.urls[props.activeIndex]
  if (!url || downloading.value)
    return
  downloading.value = true
  try {
    const name = await downloadImage(url, props.nameMetas?.[props.activeIndex])
    trackEvent('image:save', { from: props.from, starName: props.starName ?? '', result: 'ok' })
    ElMessage.success(`已下载到下载目录：${name}`)
  }
  catch (error: unknown) {
    trackEvent('image:save', { from: props.from, starName: props.starName ?? '', result: 'fail' })
    debugLog('rooms-page', '图片下载失败', url, error)
    ElMessage.error('图片下载失败，可能该图片所在域名未开放跨域读取')
  }
  finally {
    downloading.value = false
  }
}
</script>

<template>
  <el-icon @click="actions('zoomOut')">
    <ZoomOut />
  </el-icon>
  <el-icon @click="actions('zoomIn')">
    <ZoomIn />
  </el-icon>
  <i class="el-image-viewer__actions__divider" />
  <!-- 图标固定用 ScaleToOriginal：viewer 的真实模式来自其内部状态，插槽拿不到，画成两态会与实际不同步 -->
  <el-icon title="切换适应窗口 / 原始尺寸" @click="reset()">
    <ScaleToOriginal />
  </el-icon>
  <i class="el-image-viewer__actions__divider" />
  <el-icon @click="actions('anticlockwise')">
    <RefreshLeft />
  </el-icon>
  <el-icon @click="actions('clockwise')">
    <RefreshRight />
  </el-icon>
  <i class="el-image-viewer__actions__divider" />
  <el-icon title="下载图片" :class="{ 'is-downloading': downloading }" @click="onDownload">
    <Download />
  </el-icon>
</template>

<style scoped>
.is-downloading {
  opacity: 0.45;
  pointer-events: none;
}
</style>
