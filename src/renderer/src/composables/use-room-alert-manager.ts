import type { PocketRoomAlertMember, PocketRoomAlerts } from '@preload/ipc-contract'
import { pocketAccountKey, pocketAuthErrorMessage, pocketAuthState } from '@renderer/stores/pocket-auth'
import { usePocketUnreadStore } from '@renderer/stores/pocket-unread'
import { ElMessage } from 'element-plus'
import { computed, reactive, ref, shallowRef, watch } from 'vue'

/** 每次打开固定成员名单。勾选状态跟随主进程广播，取消最后一项后仍能在原行恢复。 */
export function useRoomAlertManager() {
  const { roomAlerts } = usePocketUnreadStore()
  const account = computed(() => pocketAccountKey(pocketAuthState.value))
  const visible = ref(false)
  const loading = ref(false)
  const members = shallowRef<PocketRoomAlertMember[]>([])
  const saving = reactive(new Set<number>())

  watch(account, () => {
    visible.value = false
    members.value = []
  }, { flush: 'sync' })

  async function open() {
    if (loading.value)
      return
    const key = account.value
    loading.value = true
    try {
      const list = await window.mainAPI.pocketRoomAlertMembers()
      if (key !== account.value)
        return
      members.value = list
      visible.value = true
    }
    catch {
      if (key === account.value)
        ElMessage.error('读取消息通知设置失败')
    }
    finally {
      loading.value = false
    }
  }

  function smallLocked(member: PocketRoomAlertMember) {
    return !member.smallUnlocked && !roomAlerts.value[member.userId]?.small
  }

  async function toggle(member: PocketRoomAlertMember, kind: keyof PocketRoomAlerts) {
    const { userId } = member
    if (!visible.value || saving.has(userId))
      return
    const prefs = roomAlerts.value[userId] ?? { room: false, live: false }
    if (kind === 'small' && smallLocked(member))
      return
    const key = account.value
    saving.add(userId)
    try {
      await window.mainAPI.pocketSetRoomAlerts(key, userId, { ...prefs, [kind]: !prefs[kind] })
    }
    catch (error) {
      if (key === account.value)
        ElMessage.error(pocketAuthErrorMessage(error))
    }
    finally {
      saving.delete(userId)
    }
  }

  return { visible, loading, members, roomAlerts, saving, smallLocked, open, toggle }
}
