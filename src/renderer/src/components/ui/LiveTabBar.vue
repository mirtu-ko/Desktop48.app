<script setup lang="ts">
import { Film, VideoCamera } from '@element-plus/icons-vue'
import { useBilibiliAccess } from '@renderer/composables/use-bilibili-access'
import { computed, onActivated, onMounted } from 'vue'
import { useRoute, useRouter } from 'vue-router'
import BilibiliIcon from './BilibiliIcon.vue'
import FloatingTabBar from './FloatingTabBar.vue'

/** 透传：false 时作为流内胶囊参与页首工具行排布 */
withDefaults(defineProps<{ floating?: boolean }>(), {
  floating: true,
})

const emit = defineEmits<{ refresh: [] }>()

const route = useRoute()
const router = useRouter()

const { bilibiliEnabled, refreshBilibiliAccess } = useBilibiliAccess()

const baseTabs = [
  { label: '直播', key: 'live', icon: VideoCamera },
  { label: '回放', key: 'playback', icon: Film },
]
/** B 站关注直播：自己的子页 /lives/bilibili，仅在 Cookie 有效时追加到最右侧 */
const bilibiliTab = { label: 'Bilibili', key: 'bilibili', icon: BilibiliIcon, color: '#00a1d6' }
const viewTabs = computed(() => (bilibiliEnabled.value ? [...baseTabs, bilibiliTab] : baseTabs))

/** 当前路径映射为直播 / 回放 / Bilibili 页签 */
const activeTab = computed(() => {
  if (route.path === '/lives/playbacks')
    return 'playback'
  if (route.path === '/lives/bilibili')
    return 'bilibili'
  return 'live'
})

function switchTab(tab: string) {
  if (tab === 'playback')
    router.push('/lives/playbacks')
  else if (tab === 'bilibili')
    router.push('/lives/bilibili')
  else if (route.path !== '/lives')
    router.push('/lives')
}

// 首次挂载校验一次；页面被 KeepAlive 缓存，从设置页切回时 onActivated 再校验
onMounted(() => {
  void refreshBilibiliAccess()
})
let hasActivated = false
onActivated(() => {
  if (!hasActivated) {
    hasActivated = true
    return
  }
  void refreshBilibiliAccess()
})
</script>

<template>
  <FloatingTabBar
    :tabs="viewTabs"
    :active="activeTab"
    :floating="floating"
    @change="switchTab"
    @refresh="emit('refresh')"
  />
</template>
