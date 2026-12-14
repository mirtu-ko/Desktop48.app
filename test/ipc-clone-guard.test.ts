import { describe, expect, it } from 'vitest'
import { computed, reactive } from 'vue'
import { describeUncloneableIpcArgs } from '../src/common/ipc-clone-guard'

/**
 * IPC 参数护栏：开发期把「An object could not be cloned.」换成能定位到通道的报错。
 * 房间回复曾因直接传 replyTarget（ref 里的响应式 Proxy）而 100% 发不出去。
 */
describe('跨进程参数可克隆性护栏', () => {
  it('原始值与现场构造的纯字面量：放行', () => {
    expect(describeUncloneableIpcArgs('pocketSendRoomMessage', [
      'srv-1',
      'ch-1',
      '在吗',
      { msgIdClient: 'a', senderName: '甲', text: '乙' },
    ])).toBeNull()
    expect(describeUncloneableIpcArgs('setMemberFlags', ['followed', []])).toBeNull()
    expect(describeUncloneableIpcArgs('pocketGetRoomMessages', ['ch-1', 'srv-1', 0, 'all'])).toBeNull()
  })

  it('reactive 对象：报错带通道名与摊平提示', () => {
    const reply = reactive({ msgIdClient: 'a', senderName: '甲', text: '乙' })
    const message = describeUncloneableIpcArgs('pocketSendRoomMessage', ['srv-1', 'ch-1', '在吗', reply])
    expect(message).toContain('pocketSendRoomMessage')
    expect(message).toContain('ref / reactive')
  })

  it('reactive 数组与数组里的响应式元素同样拦下', () => {
    expect(describeUncloneableIpcArgs('pocketGetRoomChannels', [reactive([1, 2])]))
      .toContain('pocketGetRoomChannels')
    expect(describeUncloneableIpcArgs('setAlbumFavorites', [[reactive({ key: 'a' })]]))
      .toContain('setAlbumFavorites')
  })

  it('computed（内含函数不可克隆）也归到同一句提示', () => {
    expect(describeUncloneableIpcArgs('setConfig', ['x', computed(() => 1)])).toContain('[ipc] setConfig')
  })
})
