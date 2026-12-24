<script setup lang="ts">
import Tools from '@renderer/utils/tools'
import { computed, ref, watch } from 'vue'

/**
 * 封面图统一兜底组件：img 加载失败时切换到占位插槽。
 * 失败态为组件内部状态，调用方无需手动清理：
 * - src 变化：复位失败态，按新地址重新请求；
 * - version 变化：仅当本图失败过时才重新请求，并带上 `_r=version` 绕过失败缓存（见 Tools.retryImageUrl）；
 *   未失败过的成功图片不会因为刷新版本号变化而重新下载。
 * 占位内容由默认插槽提供（文字 / 图标均可），无插槽则留空，尺寸由外部 class 决定。
 */
const props = defineProps<{
  src: string
  alt?: string
  /** 原生 loading 属性透传：列表长图建议 lazy（视口外不请求） */
  loading?: 'lazy' | 'eager'
  /** 刷新版本号：变化时复位失败态，失败过的封面据此换地址重试 */
  version?: number | string
}>()

const failed = ref(false)
/** 当前请求附加的重试版本号；失败后遇到新的 version 时更新 */
const retryVersion = ref(0)

const requestSrc = computed(() => Tools.retryImageUrl(props.src, retryVersion.value))

watch(() => props.src, () => {
  failed.value = false
  retryVersion.value = 0
})

watch(() => props.version, (version) => {
  if (!failed.value)
    return
  // 失败图在刷新时换新版本号强制重试；成功后 failed 复位，后续 version 变化不再改成功图的地址
  failed.value = false
  retryVersion.value = Number(version) || 0
})

function onError() {
  failed.value = true
}
</script>

<template>
  <img
    v-if="!failed"
    class="cover-image"
    :src="requestSrc"
    :alt="alt"
    :loading="loading"
    @error="onError"
  >
  <slot v-else />
</template>

<style scoped>
.cover-image {
  display: block;
}
</style>
