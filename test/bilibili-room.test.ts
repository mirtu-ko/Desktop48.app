import type { BilibiliRoomHint, BilibiliRoomInfo } from '../src/common/bilibili-rooms'
import { describe, expect, it } from 'vitest'
import { pickBilibiliRoom } from '../src/renderer/src/utils/bilibili-room'
import Constants from '../src/renderer/src/utils/constants'

/**
 * 测 utils/bilibili-room.ts 的在线裁决：房间信息（标题 + 开播态）是否能佐证「这就是这一场」。
 * 房间号表在 common/bilibili-rooms.ts，是人工确认的线上房间，改表即应让这里失败。
 * 离线线索只影响同分裁决，不再单独对外（旧 resolveBilibiliRoomId 已随「命中即返回」一起废弃）。
 */
const EXPECTED: Record<string, number> = {
  SNH48: 63727,
  BEJ48: 383045,
  GNZ48: 391199,
  CKG48: 6015846,
  CGT48: 27848865,
}

/** 真实 teamList 片段（2026-10-02 实测）：只有队伍名，没有团体名 */
const TEAM_SII = { groupId: 10, teamName: 'TEAM SII' }
const TEAM_E = { groupId: 11, teamName: 'TEAM E' }
const TEAM_G = { groupId: 12, teamName: 'TEAM G' }
const TEAM_C = { groupId: 14, teamName: 'TEAM C' }

function room(roomId: number, title: string, liveStatus = 1): BilibiliRoomInfo {
  return { roomId, title, liveStatus }
}

/** 只有一间在播（其余按主进程口径以空标题 + 未开播占位） */
function only(liveRoomId: number, title: string, liveStatus = 1): BilibiliRoomInfo[] {
  const infos = Object.entries(EXPECTED)
    .filter(([, roomId]) => roomId !== liveRoomId)
    .map(([, roomId]) => room(roomId, '', 0))
  infos.push(room(liveRoomId, title, liveStatus))
  return infos
}

describe('pickBilibiliRoom / 实时标题佐证', () => {
  it('五个分团的房间在播且标题是当场公演，各归各房', () => {
    for (const [label, roomId] of Object.entries(EXPECTED)) {
      const tab = Constants.GroupTabs.find(item => item.label === label)!
      const texts = [`${label}《测试公演》`]
      expect(pickBilibiliRoom(only(roomId, `${label}《测试公演》`), { groupId: Number(tab.key), texts })).toBe(roomId)
    }
  })

  it('带队伍名的真实条目按 groupId 命中，不依赖 teamName', () => {
    const live = only(63727, 'SNH48 TEAM SII《心的旅程》')
    expect(pickBilibiliRoom(live, { groupId: TEAM_SII.groupId, texts: ['SNH48《心的旅程》'] })).toBe(63727)
    expect(pickBilibiliRoom(only(383045, 'BEJ48 TEAM E《双面偶像》'), {
      groupId: TEAM_E.groupId,
      texts: ['BEJ48《双面偶像》'],
    })).toBe(383045)
  })

  it('两团同播同一公演时按 groupId 认领，而不是遍历顺序', () => {
    const infos = [room(63727, 'SNH48《第一人称》'), room(391199, 'GNZ48《第一人称》')]
    const hint: BilibiliRoomHint = { groupId: TEAM_G.groupId, texts: ['GNZ48 TEAM G《第一人称》'] }
    expect(pickBilibiliRoom(infos, hint)).toBe(391199)
    expect(pickBilibiliRoom([...infos].reverse(), hint)).toBe(391199)
  })

  it('团体房间正播别场（P0）：标题对不上就不接弹幕', () => {
    const infos = only(63727, 'SNH48 《心的旅程》')
    const hint: BilibiliRoomHint = { groupId: 10, texts: ['SNH48 TEAM HII《阿尔法之芯》'] }
    expect(pickBilibiliRoom(infos, hint)).toBeUndefined()
  })

  it('团体房间没开播：不给房间号，也就不给空弹幕层', () => {
    const infos = only(63727, 'SNH48《阿尔法之芯》', 0)
    expect(pickBilibiliRoom(infos, { groupId: 10, texts: ['SNH48《阿尔法之芯》'] })).toBeUndefined()
  })

  it('轮播（2）同样接：开播前后官方会先切轮播，标题对得上就是这一场', () => {
    const infos = only(63727, 'SNH48《阿尔法之芯》', 2)
    expect(pickBilibiliRoom(infos, { groupId: 10, texts: ['SNH48《阿尔法之芯》'] })).toBe(63727)
  })

  it('接口失败的空标题占位不参与匹配', () => {
    expect(pickBilibiliRoom([room(63727, '', 1)], { groupId: 10, texts: ['SNH48《阿尔法之芯》'] })).toBeUndefined()
  })

  it('团体房停播、公演在别团房间播时，认标题对得上的那间', () => {
    // 巡演 / 联合公演由主办团体的房间开播，不是发起团体的那间
    const infos = only(6015846, 'CKG48《域》')
    expect(pickBilibiliRoom(infos, { groupId: 10, texts: ['SNH48《域》'] })).toBe(6015846)
  })
})

describe('pickBilibiliRoom / 标题归一', () => {
  it('全角、空格、中点、大小写都不影响比对', () => {
    const infos = only(6015846, 'ＣＫＧ４８ 《域》 · 第二场')
    const hint: BilibiliRoomHint = { texts: ['ckg48《域》·第二场'] }
    expect(pickBilibiliRoom(infos, hint)).toBe(6015846)
  })

  it('书名号外的公演名（长词）也能佐证：燃烧吧团魂', () => {
    const infos = only(63727, 'SNH48 燃烧吧团魂 特别公演')
    expect(pickBilibiliRoom(infos, { texts: ['燃烧吧团魂'] })).toBe(63727)
  })

  it('副标题里的公演名同样有效（CGT48 的真实场景）', () => {
    const infos = only(27848865, 'CGT48《偶像进阶计划-追光组》')
    const hint: BilibiliRoomHint = { texts: ['CGT48剧场公演', 'CGT48 《偶像进阶计划-追光组》·首演第二场'] }
    expect(pickBilibiliRoom(infos, hint)).toBe(27848865)
  })

  it('2 字公演名在副标题开头也能佐证（GNZ48 真实场景：拾忆：TEAM G·第四十一场）', () => {
    const infos = only(391199, '拾忆：TEAM G·第四十一场')
    const hint: BilibiliRoomHint = {
      groupId: 12,
      teamNames: ['TEAM G'],
      texts: ['GNZ48剧场公演', '拾忆：TEAM G·第四十一场'],
    }
    expect(pickBilibiliRoom(infos, hint)).toBe(391199)
    expect(pickBilibiliRoom(infos, hint, { liveOnly: true })).toBe(391199)
  })

  it('房间在播另一场有名字的公演时，团体兜底也不接', () => {
    const infos = only(391199, 'GNZ48《星梦》')
    const hint: BilibiliRoomHint = {
      groupId: 12,
      teamNames: ['TEAM G'],
      texts: ['GNZ48剧场公演', '拾忆：TEAM G·第四十一场'],
    }
    expect(pickBilibiliRoom(infos, hint)).toBeUndefined()
  })

  it('标题未命中时按团体兜底：groupId=12 / 文本含 GNZ48 都认 391199（官方房平时就在播本团）', () => {
    const infos = only(391199, 'GNZ48 官方直播间')
    expect(pickBilibiliRoom(infos, {
      groupId: 12,
      teamNames: ['TEAM G'],
      texts: ['GNZ48剧场公演', '拾忆：TEAM G·第四十一场'],
    })).toBe(391199)
    expect(pickBilibiliRoom(infos, {
      texts: ['GNZ48剧场公演', '拾忆：TEAM G·第四十一场'],
    })).toBe(391199)
  })

  it('别团房间标题命中当场公演名时优先于本团房的团体兜底', () => {
    const infos = [
      room(391199, 'GNZ48 官方直播间'),
      room(63727, 'SNH48《拾忆》'),
    ]
    expect(pickBilibiliRoom(infos, {
      groupId: 12,
      teamNames: ['TEAM G'],
      texts: ['GNZ48剧场公演', '拾忆：TEAM G·第四十一场'],
    })).toBe(63727)
  })
})

describe('pickBilibiliRoom / 队伍名', () => {
  it('teamName 不含团体名，按队伍名找到团体房间（需在播）', () => {
    expect(pickBilibiliRoom(only(383045, 'BEJ48 TEAM E 剧场公演'), {
      teamNames: [TEAM_E.teamName],
      texts: ['剧场公演'],
    })).toBe(383045)
  })

  it('标题里的队伍名只作加成，不作准入：团体房间播别队的场次仍判无', () => {
    const infos = only(63727, 'SNH48 TEAM SII《心的旅程》')
    const hint: BilibiliRoomHint = { teamNames: [TEAM_SII.teamName], texts: ['SNH48 TEAM SII《阿尔法之芯》'] }
    expect(pickBilibiliRoom(infos, hint)).toBeUndefined()
  })

  it('文本里的队伍名同样能定位团体房间（房间标题里没有更具体的公演名时才靠它）', () => {
    expect(pickBilibiliRoom(only(63727, 'SNH48 TEAM SII 剧场公演'), { texts: ['TEAM SII 剧场公演'] })).toBe(63727)
    expect(pickBilibiliRoom(only(391199, 'GNZ48 TEAM G《别卷了G》'), { texts: ['《别卷了G》TEAM G周年庆特别公演'] })).toBe(391199)
  })
})

describe('pickBilibiliRoom / 联合公演', () => {
  const joint = [room(6015846, 'CKG48《偶像进阶计划-逐梦组》'), room(27848865, 'CGT48《偶像进阶计划-逐梦组》')]
  const texts = ['CKG48 x CGT48 《偶像进阶计划-逐梦组》·重庆巡演']

  it('按 groupId 落其中一个团体的房间', () => {
    expect(pickBilibiliRoom(joint, { groupId: TEAM_C.groupId, texts })).toBe(6015846)
    expect(pickBilibiliRoom(joint, { groupId: 21, texts })).toBe(27848865)
  })

  it('teamList 为空（副标题点名两个团体）时按团体表顺序取靠前，与下发顺序无关', () => {
    expect(pickBilibiliRoom(joint, { texts })).toBe(6015846)
    expect(pickBilibiliRoom([...joint].reverse(), { texts })).toBe(6015846)
  })
})

describe('pickBilibiliRoom / 判无', () => {
  it('空入参 / 没有线索 / 空文本都返回 undefined', () => {
    expect(pickBilibiliRoom([], {})).toBeUndefined()
    expect(pickBilibiliRoom([room(63727, 'SNH48《域》')], {})).toBeUndefined()
    expect(pickBilibiliRoom([room(63727, 'SNH48《域》')], { texts: [''] })).toBeUndefined()
  })

  it('公演类型通用词不构成证据（「剧场公演」哪个团都可能写）', () => {
    expect(pickBilibiliRoom([room(63727, 'SNH48 剧场公演')], { texts: ['剧场公演'] })).toBeUndefined()
  })

  it('书名号里只有场次序号时不算证据：房间在播另一场有名字的公演时判无', () => {
    // 线索里没有可比的公演名，房间标题却有——对不上就不接，别把《心的旅程》的弹幕接到这场来
    expect(pickBilibiliRoom([room(63727, 'SNH48《心的旅程》第二场')], { texts: ['SNH48《第二场》'] })).toBeUndefined()
    expect(pickBilibiliRoom([room(63727, 'SNH48《心的旅程》第100场')], { texts: ['SNH48《第100场》'] })).toBeUndefined()
    expect(pickBilibiliRoom([room(63727, 'SNH48 TEAM SII《心的旅程》')], { texts: ['TEAM SII 剧场公演'] })).toBeUndefined()
  })

  it('队伍名 TEAM NIII 拆出的 NIII（4 字）不被误认作公演名长词', () => {
    expect(pickBilibiliRoom([room(391199, 'GNZ48 TEAM NIII《偶像研究计划》')], { texts: ['TEAM NIII 剧场公演'] })).toBeUndefined()
    expect(pickBilibiliRoom(only(391199, 'GNZ48 剧场公演'), { texts: ['TEAM NIII 剧场公演'] })).toBe(391199)
  })

  it('表外团体与无团体的场次返回 undefined', () => {
    expect(pickBilibiliRoom([room(63727, 'SNH48《域》')], { texts: ['IDFT 剧场公演'] })).toBeUndefined()
    expect(pickBilibiliRoom([room(63727, 'SNH48 生日冷餐会')], { texts: ['处女座&天蝎座生日冷餐会'] })).toBeUndefined()
  })

  it('「全部」这一档没有房间（它不是团体，只是筛选器）', () => {
    const allLabel = Constants.GroupTabs[0].label
    expect(allLabel).toBe('全部')
    expect(pickBilibiliRoom([room(63727, 'SNH48《域》')], { texts: [allLabel] })).toBeUndefined()
  })

  it('映射覆盖的团体名都能在 GroupTabs 里找到（防止表里写了错字）', () => {
    const labels = Constants.GroupTabs.map(tab => tab.label)
    for (const label of Object.keys(EXPECTED))
      expect(labels).toContain(label)
  })
})

describe('pickBilibiliRoom / liveOnly（视频源只接受直播中）', () => {
  it('默认接受轮播态，liveOnly 时拒绝 liveStatus=2', () => {
    const infos = [room(63727, 'SNH48《测试公演》', 2)]
    const hint: BilibiliRoomHint = { groupId: 10, texts: ['SNH48《测试公演》'] }
    expect(pickBilibiliRoom(infos, hint)).toBe(63727)
    expect(pickBilibiliRoom(infos, hint, { liveOnly: true })).toBeUndefined()
  })

  it('liveOnly 仍接受直播中房间', () => {
    const infos = [room(63727, 'SNH48《测试公演》', 1)]
    const hint: BilibiliRoomHint = { groupId: 10, texts: ['SNH48《测试公演》'] }
    expect(pickBilibiliRoom(infos, hint, { liveOnly: true })).toBe(63727)
  })
})
