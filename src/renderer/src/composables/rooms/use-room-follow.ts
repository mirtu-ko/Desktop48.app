import type { usePocketRooms } from '@renderer/composables/use-pocket-rooms'
import { pocketAccountKey } from '@common/pocket-accounts'
import { setPocketFollow } from '@renderer/composables/use-pocket-follow'
import { useFollowedMembersStore } from '@renderer/stores/member-flags'
import { pocketAuthState } from '@renderer/stores/pocket-auth'
import { confirmDanger } from '@renderer/utils/confirm'
import { debugLog } from '@renderer/utils/debug'
import { trackEvent } from '@renderer/utils/umami'
import { ElMessage } from 'element-plus'
import { computed, ref } from 'vue'

type FollowContext = Pick<ReturnType<typeof usePocketRooms>, 'selectedRoom' | 'loading' | 'pocketFollowError' | 'applyRoomFollowSource'>

function trackRoomFollow(action: 'follow' | 'unfollow', target: 'pocket' | 'local', starName: string, failed = false) {
  trackEvent('member:follow', { action, from: 'room', target, starName, ...(failed ? { result: 'fail' } : {}) })
}

/** 资料卡两种关注共用一个操作锁，发言和翻牌复用同一份关注判断。 */
export function useRoomFollow({ selectedRoom, loading, pocketFollowError, applyRoomFollowSource }: FollowContext) {
  const { followMember, unfollowMember } = useFollowedMembersStore()
  const source = computed(() => selectedRoom.value?.followSource)
  const selectedPocketFollowed = computed(() => source.value === 'pocket' || source.value === 'both')
  const selectedLocalFollowed = computed(() => source.value === 'local' || source.value === 'both')
  const busy = ref<'pocket' | 'local' | null>(null)

  async function toggleFollow(kind: 'pocket' | 'local') {
    const room = selectedRoom.value
    if (!room || loading.value || busy.value || (kind === 'pocket' && pocketFollowError.value))
      return
    const owner = pocketAccountKey(pocketAuthState.value)
    const pocket = kind === 'pocket'
    const willFollow = !(pocket ? selectedPocketFollowed.value : selectedLocalFollowed.value)
    const other = pocket ? 'local' : 'pocket'
    busy.value = kind
    try {
      if (pocket && !willFollow) {
        const confirmed = await confirmDanger(
          `确定在口袋账号取消关注「${room.nickname}」吗？该操作会同步到你的口袋账号。`,
          '取消口袋关注',
          { confirmButtonText: '取消关注', cancelButtonText: '再想想' },
        )
        if (!confirmed || selectedRoom.value?.userId !== room.userId || owner !== pocketAccountKey(pocketAuthState.value)
          || loading.value || pocketFollowError.value || !selectedPocketFollowed.value) {
          return
        }
      }
      if (pocket) {
        if (!await setPocketFollow(room.userId, willFollow, owner))
          return
      }
      else {
        const ok = willFollow
          ? await followMember({ userId: room.userId, realName: room.nickname, teamColor: room.teamColor })
          : await unfollowMember(room.userId)
        if (!ok) {
          trackRoomFollow(willFollow ? 'follow' : 'unfollow', kind, room.nickname, true)
          ElMessage.error(willFollow ? '本地关注失败，请稍后重试' : '本地取关失败，请稍后重试')
          return
        }
      }

      if (owner !== pocketAccountKey(pocketAuthState.value))
        return
      const keepOther = room.followSource === other || room.followSource === 'both'
      const next = willFollow ? (keepOther ? 'both' : kind) : (keepOther ? other : undefined)
      applyRoomFollowSource(room.userId, next)
      trackRoomFollow(willFollow ? 'follow' : 'unfollow', kind, room.nickname)
      if (pocket)
        ElMessage.success(willFollow ? '已在口袋账号关注' : '已取消口袋关注')
      else
        ElMessage.success(willFollow ? '已在本机关注该成员' : '已移出本机收藏')
    }
    catch (error) {
      trackRoomFollow(willFollow ? 'follow' : 'unfollow', kind, room.nickname, true)
      if (owner === pocketAccountKey(pocketAuthState.value))
        ElMessage.error(`${pocket ? '口袋' : '本地'}${willFollow ? '关注' : '取关'}失败，请稍后重试`)
      debugLog('pocket-rooms', '关注/取关失败', error)
    }
    finally {
      busy.value = null
    }
  }

  return {
    selectedPocketFollowed,
    selectedLocalFollowed,
    pocketFollowBusy: computed(() => busy.value === 'pocket'),
    localFollowBusy: computed(() => busy.value === 'local'),
    toggleFollow,
  }
}
