<script setup lang="ts">
import { BILIBILI_GLYPH } from '@renderer/data/setting-links'

/** B 站品牌剪影图标：实心路径，颜色跟随所在文字 / 激活态（currentColor），尺寸 1em 随字号 */
</script>

<template>
  <svg class="bili-icon" viewBox="0 0 512 512" aria-hidden="true" focusable="false">
    <path :d="BILIBILI_GLYPH" fill="currentColor" />
  </svg>
</template>

<style scoped>
.bili-icon {
  display: block;
  width: 1em;
  height: 1em;
}
</style>
