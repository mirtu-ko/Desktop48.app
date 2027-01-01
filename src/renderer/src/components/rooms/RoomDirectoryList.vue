<script setup lang="ts">
import type { RoomListEntry } from './RoomListItem.vue'
import RoomMemberSearch from '@renderer/components/rooms/RoomMemberSearch.vue'
import RoomsSectionSwitch from '@renderer/components/rooms/RoomsSectionSwitch.vue'
import { nextTick, ref } from 'vue'

const props = defineProps<{
  rooms: readonly RoomListEntry[]
  hiddenCount?: number
  openMember: (userId: number, signal: AbortSignal) => Promise<boolean>
}>()
const list = ref<HTMLElement>()

async function openSearchResult(userId: number, signal: AbortSignal) {
  const opened = await props.openMember(userId, signal)
  if (opened && !signal.aborted) {
    await nextTick()
    list.value?.querySelector('[aria-current="true"]')?.scrollIntoView({ block: 'nearest' })
  }
  return opened
}
</script>

<template>
  <header class="chat-shell__side-head">
    <slot name="heading" />
    <div class="side-head-actions">
      <slot name="actions" />
    </div>
  </header>

  <RoomsSectionSwitch active="rooms" />
  <slot name="notice" />
  <div v-if="rooms.length" ref="list" class="room-list detail-scroll">
    <slot v-for="room in rooms" :key="room.userId" :room="room" />
    <p v-if="hiddenCount" class="room-list-hidden">
      已隐藏 {{ hiddenCount }} 个未开通 / 已关闭房间
    </p>
  </div>
  <slot v-else name="empty" />
  <RoomMemberSearch :open-member="openSearchResult" />
</template>
