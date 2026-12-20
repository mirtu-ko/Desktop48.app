import type { SortKey } from '../src/renderer/src/utils/member-sort'
import { describe, expect, it } from 'vitest'
import { computed, ref } from 'vue'
import { useMemberSections } from '../src/renderer/src/composables/use-member-sections'
import { makeMember } from './fixtures/member'

function setupSections(keyword = '', tabKey = '10') {
  const members = ref([
    makeMember({ realName: '张三', groupId: 10, groupName: 'SNH48', teamName: 'TEAM SII', teamBadge: '/badge/sii.png', teamColor: '8FD3F6' }),
    makeMember({ realName: '张四', groupId: 12, groupName: 'GNZ48', teamName: 'TEAM G', teamBadge: '/badge/g.png', teamColor: 'ABCA14' }),
    makeMember({ realName: '张五', groupId: 12, groupName: 'GNZ48', teamName: 'TEAM G', teamBadge: '/badge/g.png', teamColor: 'ABCA14', status: 2 }),
    makeMember({ realName: '李六', groupId: 10, groupName: 'SNH48', teamName: 'TEAM SII', teamBadge: '/badge/sii.png', teamColor: '8FD3F6' }),
  ])
  const activeKey = ref(tabKey)
  const keywordRef = ref(keyword)
  const sortKey = ref<SortKey>('default')
  const result = useMemberSections({
    members,
    activeKey,
    isLibrary: computed(() => activeKey.value === 'library'),
    keyword: keywordRef,
    sortKey,
  })
  return { ...result, members, activeKey, keyword: keywordRef }
}

describe('useMemberSections（搜索忽略分团 tab）', () => {
  it('未搜索时只展示当前分团 tab 的成员', () => {
    const { sections, memberCount } = setupSections('', '10')
    expect(sections.value.flatMap(section => section.members.map(m => m.realName))).toEqual(['张三', '李六'])
    expect(memberCount.value).toBe(2)
  })

  it('搜索态跨分团且含暂休 / 退团，标题带上团体名以便区分', () => {
    const { sections, memberCount, normalizedKeyword } = setupSections('张', '10')
    expect(normalizedKeyword.value).toBe('张')
    expect(sections.value.map(section => section.title)).toEqual(['SNH48 · TEAM SII', 'GNZ48 · TEAM G', '暂休'])
    expect(sections.value.flatMap(section => section.members.map(m => m.realName))).toEqual(['张三', '张四', '张五'])
    expect(memberCount.value).toBe(3)
  })

  it('清空搜索后回到原分团 tab 范围', () => {
    const { sections, keyword } = setupSections('张', '10')
    expect(sections.value.flatMap(section => section.members)).toHaveLength(3)
    keyword.value = ''
    expect(sections.value.flatMap(section => section.members.map(m => m.realName))).toEqual(['张三', '李六'])
  })

  it('成员库 tab 未搜索时保持全库 + 暂休 / 退团分区', () => {
    const { sections } = setupSections('', 'library')
    expect(sections.value.map(section => section.title)).toEqual(['SNH48 · TEAM SII', 'GNZ48 · TEAM G', '暂休'])
  })
})
