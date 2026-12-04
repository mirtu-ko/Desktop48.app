<script setup lang="ts">
import type { ElectionMember } from '@renderer/data/elections'
import type { RankChange } from '@renderer/utils/election'
import RankChangeChip from '@renderer/components/election/RankChangeChip.vue'
import MemberAvatar from '@renderer/components/ui/MemberAvatar.vue'
import { useMemberDirectoryStore } from '@renderer/stores/member-directory'
import { avatarUrl, formatVotes, groupColor, medalColor } from '@renderer/utils/election'
import { computed, ref, watch } from 'vue'

/**
 * 总选名次卡：复用成员卡的头像环与卡片皮肤（card-item / avatar-wrap，见 app.scss）。
 * 御三家在页顶领奖台单独展示，卡片从第四名起渲染；这里只补名次徽章、票数与较上届的名次变动。
 * 点击（或聚焦后回车 / 空格）抛出 open，由页面打开该成员的总选履历。
 */
const props = defineProps<{
  member: ElectionMember
  /** 网格内序号：驱动入场错峰（--i），封顶 20 */
  index: number
  /** 较上届的名次变动；不传则不显示（首届、新人榜） */
  change?: RankChange
}>()

const emit = defineEmits<{
  open: [member: ElectionMember]
}>()

/** 前三名走奖牌色（名次徽章与头像环），其余走团色 */
const medal = computed(() => medalColor(props.member.rank))

/** 成员名录：userId 反查合并后的成员记录，avatar 已在 member-merge 中归一化 */
const { findMemberByUserId } = useMemberDirectoryStore()
const directoryAvatar = ref('')

/** 当前成员无 sid 时补一次头像；有 sid 仍直接走官网 zp_<sid>.jpg 地址 */
let avatarRequestId = 0
watch(
  () => props.member,
  async (member) => {
    const requestId = ++avatarRequestId
    directoryAvatar.value = ''
    if (member.sid || !member.userId)
      return

    try {
      const info = await findMemberByUserId(member.userId)
      if (requestId === avatarRequestId)
        directoryAvatar.value = info?.avatar ?? ''
    }
    catch (error) {
      console.error('[ElectionRankCard]按 userId 获取成员头像失败:', error)
    }
  },
  { immediate: true },
)

/** 头像地址：优先 sid 拼官网地址，缺失时回落成员名录头像（都没有则由 image error 兜底） */
const avatarSrc = computed(() => avatarUrl(props.member.sid) || directoryAvatar.value)

/** 卡片内联变量：--avatar-accent 供头像环取色，--gc 供团体药丸，--i 驱动入场错峰 */
const cardStyle = computed(() => {
  const style: Record<string, string | number> = { '--i': Math.min(props.index, 20) }
  const color = groupColor(props.member.group)
  if (color)
    style['--gc'] = color
  if (medal.value) {
    style['--medal'] = medal.value
    style['--avatar-accent'] = medal.value
  }
  else if (color) {
    style['--avatar-accent'] = color
  }
  return style
})
</script>

<template>
  <div
    class="rank-card card-item"
    :style="cardStyle"
    role="button"
    tabindex="0"
    :aria-label="`${member.name}，第 ${member.rank} 名，查看总选履历`"
    @click="emit('open', member)"
    @keydown.enter.prevent="emit('open', member)"
    @keydown.space.prevent="emit('open', member)"
  >
    <RankChangeChip v-if="change" :change="change" class="rank-change-corner" />
    <div class="avatar-slot">
      <div class="avatar-wrap">
        <span class="avatar-flow" />
        <!-- 官网头像偶发失败：MemberAvatar 自带一次自动重试，重试仍失败才显示姓氏占位 -->
        <MemberAvatar class="avatar" :src="avatarSrc" :alt="member.name" loading="lazy">
          <span class="avatar-fallback">{{ member.name.slice(0, 1) }}</span>
        </MemberAvatar>

        <span class="rank-badge" :class="{ 'is-medal': !!medal }">{{ member.rank }}</span>
      </div>
    </div>

    <div class="rank-meta">
      <p class="rank-name ellipsis" :title="member.name">
        {{ member.name }}
      </p>
      <p class="rank-sub">
        <span class="group-chip">{{ member.group }}</span>
        <span v-if="member.votes" class="rank-votes">{{ formatVotes(member.votes) }} 票</span>
      </p>
    </div>
  </div>
</template>

<style scoped lang="scss">
.rank-card {
  position: relative;
  /* 名次徽章的默认色：前三名由内联 --medal 覆盖成金银铜 */
  --medal: var(--el-text-color-secondary);
  /* 团体色的可读文字版：浅色团色（GNZ48 黄绿、CKG48 琥珀）白字或本色都读不出来，压深一半才达标 */
  --gc-ink: color-mix(in srgb, var(--gc, var(--el-text-color-secondary)) 50%, #000);

  /* backwards 而非 both：both 会让动画收尾值常驻，压掉 hover 的 transform */
  animation: rank-in 0.34s ease backwards;
  animation-delay: calc(var(--i, 0) * 0.022s);
  cursor: pointer;

  &:focus-visible {
    outline: 2px solid color-mix(in srgb, var(--avatar-accent, var(--brand-primary)) 70%, transparent);
    outline-offset: 2px;
  }
}

/* 名次变动挂在卡片右上角，不挤占名字与票数那一行 */
.rank-change-corner {
  position: absolute;
  top: 6px;
  right: 6px;
  z-index: 3;
}

.rank-meta {
  display: flex;
  flex-direction: column;
  gap: 3px;
  align-items: center;
  width: 100%;
  margin-top: 12px;
  padding: 0 4px;
  text-align: center;

  p {
    margin: 0;
  }
}

.rank-name {
  width: 100%;
  font-size: 14px;
  font-weight: 600;
  color: var(--el-text-color-primary);
}

.rank-sub {
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  justify-content: center;
  gap: 2px 5px;
}

/* 团体药丸：同色淡底 + 压深文字，任意团色都保持可读（不用 .team-badge 的白字实底） */
.group-chip {
  flex: none;
  padding: 0 7px;
  border-radius: var(--radius-pill);
  font-size: 10px;
  font-weight: 600;
  line-height: 1.7;
  color: var(--gc-ink);
  background: color-mix(in srgb, var(--gc, var(--el-text-color-secondary)) 14%, transparent);
}

.rank-votes {
  font-size: 10px;
  line-height: 1.7;
  color: var(--el-text-color-secondary);
  white-space: nowrap;
}

/* 票数与名字之外的旁系样式都走 app.scss 的 .rank-badge / .avatar-fallback，这里只把兜底字号放大到 30px */
.avatar-fallback {
  font-size: 30px;
}

@keyframes rank-in {
  from {
    opacity: 0;
    transform: translateY(10px);
  }
}

@media (prefers-reduced-motion: reduce) {
  .rank-card {
    animation: none;
  }
}
</style>
