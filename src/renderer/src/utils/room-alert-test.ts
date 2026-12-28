import type { PocketRoom } from '@renderer/composables/rooms/types'
import type { LiveListItem } from '@renderer/services/api-types'
import Apis from '@renderer/services/apis'
import { ElMessage } from 'element-plus'
import { ref } from 'vue'

export async function sendTestNotification(userId?: number, kind?: 'room' | 'small'): Promise<void> {
  if (!import.meta.env.DEV || !window.__desktop48Dev)
    return
  try {
    if (!await window.__desktop48Dev.pocketAlertTest(userId, kind))
      ElMessage.warning('当前系统不支持桌面通知')
  }
  catch {
    ElMessage.error('发送测试通知失败，请检查系统通知权限')
  }
}

export const sendingLiveTest = ref(false)

/** 历史场次也走直播入口，让播放器按真实详情显示结束卡。 */
export async function sendTestLiveNotification({ userId, nickname, live }: Pick<PocketRoom, 'userId' | 'nickname' | 'live'>): Promise<void> {
  if (!import.meta.env.DEV || !window.__desktop48Dev || sendingLiveTest.value)
    return
  const matches = (item: LiveListItem) => Number(item.userInfo?.userId) === userId
    && /^[1-9]\d{0,23}$/.test(item.liveId) && Number.isFinite(Number(item.ctime)) && Number(item.ctime) > 0
  sendingLiveTest.value = true
  try {
    let item = live && Number(live.liveMode ?? 0) === 0 && matches(live) ? live : undefined
    if (!item) {
      const page = await Apis.playbackList({ userId: String(userId), next: '0', teamId: '0', groupId: '0' }, { silent: true, retries: 0 })
      item = page.liveList?.find(matches)
    }
    if (!item) {
      ElMessage.info('该成员暂无可用于测试的直播记录')
      return
    }
    const sent = await window.__desktop48Dev.pocketLiveAlertTest({
      userId,
      nickname,
      liveId: String(item.liveId),
      title: item.title?.trim(),
      startTime: Number(item.ctime),
      liveType: Number(item.liveType) || 1,
    })
    if (!sent)
      ElMessage.warning('当前系统不支持桌面通知')
  }
  catch {
    ElMessage.error('开播通知测试失败，请检查网络和系统通知权限')
  }
  finally {
    sendingLiveTest.value = false
  }
}
