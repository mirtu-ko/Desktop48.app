<script setup lang="ts">
import AlbumFavoritesPanel from '@renderer/components/floats/AlbumFavoritesPanel.vue'
import MediaIcon from '@renderer/components/ui/MediaIcon.vue'
import { useAlbumFavorites } from '@renderer/composables/use-album-favorites'
import useAudioPlayerStore from '@renderer/stores/audio-player'
import Constants from '@renderer/utils/constants'
import { useEventListener } from '@vueuse/core'
import { computed, ref } from 'vue'
import { useRoute, useRouter } from 'vue-router'

/**
 * 左下角收藏入口（仅专辑页）：无播放条时为胶囊，点开在胶囊上方弹出面板。
 * 播放条出现时本组件卸载，入口换成播放条里的按钮，panelOpen 状态共享。
 */
const { playlist } = useAudioPlayerStore()
const { count, panelOpen, closePanel, togglePanel } = useAlbumFavorites()
const route = useRoute()
const router = useRouter()
const rootRef = ref<HTMLElement | null>(null)

/** 收藏入口只属于专辑 Dock，路由切走时 App.vue 会关闭面板 */
const isAlbumsPage = computed(() => route.path === Constants.Menu.ALBUMS)

function onOpenAlbum(sid: string) {
  closePanel()
  void router.push({ path: Constants.Menu.ALBUMS, query: { album: sid } })
}

// 点外部关闭：面板在 rootRef 内，点面板不触发
useEventListener(document, 'pointerdown', (event: PointerEvent) => {
  if (!panelOpen.value)
    return
  if (rootRef.value && !rootRef.value.contains(event.target as Node))
    closePanel()
})

// Esc 收面板（跳过输入法组词态）
useEventListener(window, 'keydown', (event: KeyboardEvent) => {
  if (event.isComposing)
    return
  if (event.key === 'Escape' && panelOpen.value)
    closePanel()
})
</script>

<template>
  <div v-if="isAlbumsPage && !playlist.length" ref="rootRef" class="favorites-dock">
    <transition name="fav-panel-pop">
      <div v-if="panelOpen" class="favorites-dock__panel">
        <AlbumFavoritesPanel @close="closePanel" @open-album="onOpenAlbum" />
      </div>
    </transition>

    <button
      type="button"
      class="favorites-pill frosted-surface"
      :class="{ 'is-active': panelOpen }"
      :title="panelOpen ? '收起收藏' : '我的收藏'"
      :aria-label="`我的收藏，共 ${count} 首`"
      :aria-expanded="panelOpen"
      @click="togglePanel"
    >
      <MediaIcon name="starFilled" :size="14" />
      <span>收藏</span>
      <span v-if="count" class="favorites-pill__count">{{ count > 999 ? '999+' : count }}</span>
    </button>
  </div>
</template>

<style scoped lang="scss">
.favorites-dock {
  position: fixed;
  left: 16px;
  bottom: 16px;
  z-index: 99;
}

/* 面板贴着胶囊上方展开，宽度由面板自身决定 */
.favorites-dock__panel {
  position: absolute;
  left: 0;
  bottom: calc(100% + 12px);
}

.favorites-pill {
  --glass-fill: color-mix(in srgb, var(--el-bg-color) 88%, transparent);
  display: inline-flex;
  align-items: center;
  gap: 6px;
  height: 34px;
  padding: 0 14px;
  border: 1px solid color-mix(in srgb, var(--brand-primary) 22%, var(--el-border-color-lighter));
  border-radius: var(--radius-pill);
  background: var(--glass-sheen), var(--glass-fill);
  color: var(--el-text-color-regular);
  font-family: inherit;
  font-size: 12px;
  font-weight: 600;
  line-height: 1;
  cursor: pointer;
  box-shadow:
    0 6px 18px -8px rgba(var(--brand-rgb), 0.2),
    var(--shadow-sm);
  transition:
    border-color 0.2s ease,
    color 0.2s ease,
    box-shadow 0.2s ease,
    transform 0.12s ease;

  .media-icon {
    color: var(--color-albums);
  }

  &:hover {
    border-color: color-mix(in srgb, var(--color-albums) 45%, transparent);
    color: var(--color-albums);
    box-shadow:
      0 8px 20px -8px rgba(var(--brand-rgb), 0.3),
      var(--shadow-md);
  }

  &:active {
    transform: scale(0.96);
  }

  &.is-active {
    border-color: color-mix(in srgb, var(--color-albums) 50%, transparent);
    color: var(--color-albums);
  }
}

.favorites-pill__count {
  font-size: 10px;
  font-weight: 700;
  opacity: 0.8;
  font-variant-numeric: tabular-nums;
}

/* 与播放条队列面板同一套弹出动效（那个是 scoped，这里留一份） */
.fav-panel-pop-enter-active,
.fav-panel-pop-leave-active {
  transition:
    opacity 0.18s ease,
    transform 0.2s cubic-bezier(0.22, 1, 0.36, 1);
}

.fav-panel-pop-enter-from,
.fav-panel-pop-leave-to {
  opacity: 0;
  transform: translateY(8px) scale(0.98);
}

@media (prefers-reduced-motion: reduce) {
  .fav-panel-pop-enter-active,
  .fav-panel-pop-leave-active {
    transition: none;
  }
}
</style>
