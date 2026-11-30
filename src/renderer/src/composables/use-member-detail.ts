/** 页面级成员详情卡片：列表点成员名 → 按 userId 从 stores/member-directory 反查合并详情并打开卡片。关注 / 屏蔽的互斥规则见 use-member-actions，状态每页各持一份故落在 composables */
import type { MemberDetail } from '@renderer/utils/member-merge'
import type { MemberActionPage } from './use-member-actions'
import { useMemberDirectoryStore } from '@renderer/stores/member-directory'
import { trackEvent } from '@renderer/utils/umami'
import { ElMessage } from 'element-plus'
import { computed, ref } from 'vue'
import { useMemberActions } from './use-member-actions'

export function useMemberDetail() {
  const { findMemberByUserId } = useMemberDirectoryStore()
  const { isFollowed, isBlocked, toggleFollowMember, toggleBlockMember } = useMemberActions()

  /** 当前查看详情的成员（null = 卡片关闭） */
  const selectedMember = ref<MemberDetail | null>(null)

  /** 抽屉所在页面（直播页 / 回放页 / 房间页共用本 composable） */
  const detailPage = ref<MemberActionPage>('lives')

  /** 卡片里的关注 / 屏蔽态：跟着当前成员走，打开卡片本身不改名单 */
  const detailFollowed = computed(() => !!selectedMember.value?.userId && isFollowed(selectedMember.value.userId))
  const detailBlocked = computed(() => !!selectedMember.value?.userId && isBlocked(selectedMember.value.userId))

  /** 打开卡片：入参是列表条目或房间里的 userId（number / string 都收，归一化在 store） */
  async function openMemberDetail(userId: number | string | undefined | null, from: 'live' | 'playback' | 'room') {
    let member: MemberDetail | null = null
    try {
      member = await findMemberByUserId(userId)
    }
    catch (error) {
      console.error('[use-member-detail]成员详情查询失败:', error)
      ElMessage.error('成员详情加载失败，请稍后重试')
      return
    }
    // 名录里没这个人（成员库未同步 / 官网独有的成员）：不静默失败，否则像点了没反应
    if (!member) {
      ElMessage.warning('未找到该成员的详情，可在成员页更新成员数据库')
      return
    }
    selectedMember.value = member
    detailPage.value = from === 'playback' ? 'playbacks' : from === 'room' ? 'rooms' : 'lives'
    trackEvent('member:detail_open', { starName: member.realName || member.nickname, from })
  }

  function closeMemberDetail() {
    selectedMember.value = null
  }

  // 详情按钮按 detail 来源 + 当前页面记账
  const toggleFollowInDetail = (member: MemberDetail) => toggleFollowMember(member, 'detail', detailPage.value)
  const toggleBlockInDetail = (member: MemberDetail) => toggleBlockMember(member, 'detail', detailPage.value)

  return {
    selectedMember,
    detailFollowed,
    detailBlocked,
    openMemberDetail,
    closeMemberDetail,
    toggleFollowMember: toggleFollowInDetail,
    toggleBlockMember: toggleBlockInDetail,
  }
}
