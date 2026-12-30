<script setup lang="ts">
import type { PocketGiftEffectAsset } from '@preload/ipc-contract'
import type { PocketGiftEffect } from '@renderer/utils/pocket-chat-message'
import { useGiftEffectQueue } from '@renderer/composables/use-gift-effect-queue'
import { debugLog } from '@renderer/utils/debug'
import { resolveGiftEffectUrl } from '@renderer/utils/gift-effect'
import { createPagView, ensurePagModule } from '@renderer/utils/pag-player'
import { onScopeDispose, ref, watch } from 'vue'

const props = withDefaults(defineProps<{
  /** 允许播放（下播 / 加载中为 false）：队列清空，当前动画尽快收尾 */
  enabled?: boolean
}>(), { enabled: true })

const canvasRef = ref<HTMLCanvasElement | null>(null)
/** 正在播放：v-show 控制可见；canvas 始终挂载，首次播放时不会取不到元素 */
const playing = ref(false)
/** 画布窄于容器（如电台/横屏窗口）时开启左右渐变羽化，避免露出硬矩形裁切边 */
const edgeFadeX = ref(false)

async function requestAsset(effect: PocketGiftEffect): Promise<PocketGiftEffectAsset | null> {
  const api = typeof window !== 'undefined' ? window.mainAPI : undefined
  if (!api?.pocketGiftEffect)
    return null
  return api.pocketGiftEffect({
    zipPath: resolveGiftEffectUrl(effect.zipPath),
    zipMd5: effect.zipMd5,
    playTime: effect.playTime,
    giftName: effect.giftName,
  })
}

/** 实际播放：懒加载 libpag → 用 giftpag.pag 字节创建 PAGView 绑到 canvas → 播放；返回可停止/销毁句柄 */
async function startPlayback(effect: PocketGiftEffect, asset: PocketGiftEffectAsset): Promise<{ stop: () => void } | null> {
  const canvas = canvasRef.value
  if (!canvas)
    return null
  const pagHandle = await createPagView(asset.pag, canvas)
  if (!pagHandle)
    return null
  // 留 2px 容差，避免 Math.floor 向下取整 1px 在竖屏视频窗误触发羽化
  const containerWidth = canvas.parentElement?.clientWidth ?? 0
  const canvasWidth = Number.parseFloat(canvas.style.width) || canvas.clientWidth
  edgeFadeX.value = containerWidth > 0 && canvasWidth > 0 && containerWidth - canvasWidth > 2
  try {
    pagHandle.view.setRepeatCount(1)
    await pagHandle.view.play()
  }
  catch (error) {
    debugLog('live', '全屏礼物特效播放失败', effect.giftName, error)
    try {
      pagHandle.destroy()
    }
    catch {}
    return null
  }
  return {
    stop: () => {
      // PAGView.destroy 内部已清理定时器与 player，直接释放 view + file 避免与异步 stop() 竞态
      pagHandle.destroy()
    },
  }
}

const queue = useGiftEffectQueue({
  requestAsset,
  startPlayback,
  onPlayingChange: (value) => {
    playing.value = value
    if (!value)
      edgeFadeX.value = false
  },
  debug: (message, error) => {
    debugLog('live', message, error)
  },
})

// 禁用（下播/加载中）：丢弃未播队列并提前收尾当前动画
watch(() => props.enabled, (enabled) => {
  if (enabled)
    return
  queue.clear()
})

onScopeDispose(() => {
  queue.dispose()
})

/** 入队一条全屏礼物特效（由 LivePlayer 在收到口袋全屏礼物消息时调用） */
function enqueue(effect: PocketGiftEffect): void {
  if (!props.enabled)
    return
  // 首个全屏礼物到来即预加载 libpag SDK（与取包并行；失败在下一次入队时重试）
  void ensurePagModule().catch((error) => {
    debugLog('live', '全屏礼物特效 PAG SDK 初始化失败', error)
  })
  queue.enqueue(effect)
}

defineExpose({ enqueue })
</script>

<template>
  <div class="gift-effect" :class="{ 'is-playing': playing }" aria-hidden="true">
    <canvas ref="canvasRef" class="gift-effect__canvas" :class="{ 'is-edge-fade-x': edgeFadeX }" />
  </div>
</template>

<style scoped lang="scss">
/* 全屏礼物特效层（相对 .video-box 绝对定位）：
 * z-index 15 已登记在 app.scss 分层表——盖过弹幕气泡(10)，低于 MiniControls 控制条(20)；
 * pointer-events:none 不拦截操作，播放期间用户仍能操作播放器。 */
.gift-effect {
  position: absolute;
  top: 8%;
  right: 0;
  bottom: 0;
  left: 0;
  z-index: 15;
  display: flex;
  align-items: center;
  justify-content: center;
  overflow: hidden;
  pointer-events: none;
  /* 用 visibility 而非 display 隐藏：容器始终有布局尺寸，PAGView.init 时才能按容器等比适配 canvas */
  visibility: hidden;
}

.gift-effect.is-playing {
  visibility: visible;
}

/* 尺寸由 pag-player 在 PAGView.init 前按素材宽高比 + 容器大小写入 canvas 内联样式 */
.gift-effect__canvas {
  display: block;
  flex: none;
}

.gift-effect__canvas.is-edge-fade-x {
  -webkit-mask-image: linear-gradient(to right, transparent, #000 8%, #000 92%, transparent);
  mask-image: linear-gradient(to right, transparent, #000 8%, #000 92%, transparent);
}
</style>
