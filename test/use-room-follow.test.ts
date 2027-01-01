import type { PocketRoom } from '@renderer/composables/rooms/types'
import { useRoomFollow } from '@renderer/composables/rooms/use-room-follow'
import { beforeEach, describe, expect, it, vi } from 'vitest'
import { computed, ref } from 'vue'

const mocks = vi.hoisted(() => ({
  auth: { value: { loggedIn: true, userId: '1', savedAt: 1 } },
  confirm: vi.fn(),
  pocket: vi.fn(),
  localAdd: vi.fn(),
  localRemove: vi.fn(),
  track: vi.fn(),
}))
vi.mock('@renderer/stores/pocket-auth', () => ({ pocketAuthState: mocks.auth }))
vi.mock('@renderer/composables/use-pocket-follow', () => ({ setPocketFollow: mocks.pocket }))
vi.mock('@renderer/stores/member-flags', () => ({
  useFollowedMembersStore: () => ({ followMember: mocks.localAdd, unfollowMember: mocks.localRemove }),
}))
vi.mock('@renderer/utils/confirm', () => ({ confirmDanger: mocks.confirm }))
vi.mock('@renderer/utils/umami', () => ({ trackEvent: mocks.track }))
vi.mock('@renderer/utils/debug', () => ({ debugLog: vi.fn() }))
vi.mock('element-plus', () => ({ ElMessage: { success: vi.fn(), error: vi.fn() } }))

beforeEach(() => {
  vi.resetAllMocks()
  mocks.auth.value.userId = '1'
  for (const mock of [mocks.confirm, mocks.pocket, mocks.localAdd, mocks.localRemove])
    mock.mockResolvedValue(true)
})

function setup(followSource?: PocketRoom['followSource']) {
  const room = ref<PocketRoom>({
    userId: 7,
    nickname: '成员甲',
    teamColor: '',
    teamName: '',
    avatar: '',
    live: null,
    serverId: '11',
    channelId: '22',
    preview: '',
    previewTime: 0,
    followSource,
  })
  const apply = vi.fn()
  const pocketFollowError = ref('')
  const api = useRoomFollow({
    selectedRoom: computed(() => room.value),
    loading: ref(false),
    pocketFollowError,
    applyRoomFollowSource: apply,
  })
  return { ...api, apply, room, pocketFollowError }
}

describe('资料卡关注操作', () => {
  it.each([
    [undefined, 'local', 'local'],
    [undefined, 'pocket', 'pocket'],
    ['local', 'pocket', 'both'],
    ['pocket', 'local', 'both'],
    ['both', 'local', 'pocket'],
    ['both', 'pocket', 'local'],
    ['local', 'local', undefined],
    ['pocket', 'pocket', undefined],
  ] as const)('原来源 %s 切换 %s 后为 %s', async (before, target, after) => {
    const { toggleFollow, apply } = setup(before)
    await toggleFollow(target)
    expect(apply).toHaveBeenCalledExactlyOnceWith(7, after)
    expect(mocks.pocket).toHaveBeenCalledTimes(target === 'pocket' ? 1 : 0)
    expect(mocks.confirm).toHaveBeenCalledTimes(target === 'pocket' && (before === 'both' || before === 'pocket') ? 1 : 0)
    expect(mocks.track).toHaveBeenCalledWith('member:follow', expect.objectContaining({ target, starName: '成员甲' }))
  })

  it('确认取关时禁止重复操作，切房后确认失效', async () => {
    const api = setup('both')
    const pending = api.toggleFollow('pocket')
    expect(api.pocketFollowBusy.value).toBe(true)
    const duplicate = api.toggleFollow('local')
    api.room.value = { ...api.room.value, userId: 8 }
    await Promise.all([pending, duplicate])
    expect(mocks.localRemove).not.toHaveBeenCalled()
    expect(mocks.pocket).not.toHaveBeenCalled()
    expect(api.apply).not.toHaveBeenCalled()
    expect(api.pocketFollowBusy.value).toBe(false)
  })

  it('本地写入完成时已换号，不覆盖新账号的关注来源', async () => {
    const api = setup('pocket')
    const pending = api.toggleFollow('local')
    mocks.auth.value.userId = '2'
    await pending
    expect(api.apply).not.toHaveBeenCalled()
    expect(api.localFollowBusy.value).toBe(false)
  })

  it.each(['pocket', 'local'] as const)('%s 失败后可重试，失败保留目标和原成员名', async (target) => {
    mocks.pocket.mockRejectedValueOnce(new Error('模拟失败'))
    mocks.localAdd.mockResolvedValueOnce(false)
    const api = setup()
    await api.toggleFollow(target)
    expect(api.apply).not.toHaveBeenCalled()
    expect(mocks.track).toHaveBeenCalledWith('member:follow', { action: 'follow', from: 'room', target, starName: '成员甲', result: 'fail' })
    await api.toggleFollow(target)
    expect(api.apply).toHaveBeenCalledExactlyOnceWith(7, target)
  })

  it('口袋名单未同步时只允许本机关注', async () => {
    const api = setup()
    api.pocketFollowError.value = '未同步'
    await api.toggleFollow('pocket')
    expect(mocks.pocket).not.toHaveBeenCalled()
    await api.toggleFollow('local')
    expect(api.apply).toHaveBeenCalledExactlyOnceWith(7, 'local')
  })
})
