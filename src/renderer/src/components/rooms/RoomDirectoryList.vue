<script setup lang="ts">
import type { RoomListEntry } from './RoomListItem.vue'
import RoomsSectionSwitch from '@renderer/components/rooms/RoomsSectionSwitch.vue'

defineProps<{
  rooms: readonly RoomListEntry[]
  hiddenCount?: number
}>()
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
  <div v-if="rooms.length" class="room-list detail-scroll">
    <slot v-for="room in rooms" :key="room.userId" :room="room" />
    <p v-if="hiddenCount" class="room-list-hidden">
      已隐藏 {{ hiddenCount }} 个未开通 / 已关闭房间
    </p>
  </div>
  <slot v-else name="empty" />
</template>
