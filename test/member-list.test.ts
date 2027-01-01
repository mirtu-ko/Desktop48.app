import type { MemberDetail } from '../src/renderer/src/utils/member-merge'
import { describe, expect, it } from 'vitest'
import Constants from '../src/renderer/src/utils/constants'
import { buildSections, groupByTeam, memberCardKey, memberMatchesNormalized, memberOptionMatches, roomMemberMatches } from '../src/renderer/src/utils/member-list'
import { normalizeKeyword } from '../src/renderer/src/utils/text-highlight'
import { makeMember, memberNames } from './fixtures/member'

/** 生产调用方（composables/use-member-sections.ts）先归一化关键词、再逐条比对，这里走同一条路径 */
function memberMatches(member: MemberDetail, keyword: string) {
  return memberMatchesNormalized(member, normalizeKeyword(keyword))
}

function sii(realName: string, extra: Partial<Parameters<typeof makeMember>[0]> = {}) {
  return makeMember({ realName, groupId: 10, groupName: 'SNH48', teamName: 'TEAM SII', teamBadge: '/badge/sii.png', teamColor: '8FD3F6', ...extra })
}

function teamG(realName: string, extra: Partial<Parameters<typeof makeMember>[0]> = {}) {
  return makeMember({ realName, groupId: 12, groupName: 'GNZ48', teamName: 'TEAM G', teamBadge: '/badge/g.png', teamColor: 'ABCA14', ...extra })
}

describe('房间成员搜索', () => {
  const members = [
    makeMember({ userId: 1, realName: '李心晴', abbr: 'lxq', nickname: '晴天', pinyin: 'Li Xin Qing' }),
    makeMember({ userId: 2, realName: '林小青', abbr: 'lxq' }),
    makeMember({ userId: 3, realName: '李小七', abbr: 'lxq' }),
    makeMember({ sid: '999', realName: '罗向晴', abbr: 'lxq' }),
  ]
  const find = (keyword: string) => roomMemberMatches(members, normalizeKeyword(keyword), id => id === 2, id => id === 3)

  it('首字母忽略大小写，关注靠前，屏蔽隐藏，保留无口袋 ID 的成员', () => {
    expect(find(' LXQ ').map(row => [row.member.realName, row.followed])).toEqual([
      ['林小青', true],
      ['李心晴', false],
      ['罗向晴', false],
    ])
  })

  it('姓名、昵称与连写拼音都能命中，空关键词不列出全团', () => {
    for (const keyword of ['李心', '晴天', 'lixinqing'])
      expect(find(keyword).map(row => row.member.userId)).toEqual([1])
    expect(find('   ')).toEqual([])
  })
})

describe('memberMatchesNormalized（姓名 / 昵称 / 拼音命中判定）', () => {
  const member = makeMember({ realName: '张三', nickname: '小张', abbr: 'zs', pinyin: 'Zhang San' })

  it('任一字段包含关键词即命中', () => {
    expect(memberMatches(member, '张')).toBe(true)
    expect(memberMatches(member, '小张')).toBe(true)
    expect(memberMatches(member, 'zs')).toBe(true)
    expect(memberMatches(member, '李')).toBe(false)
  })

  it('姓名拼音也参与命中（卡片第二行显示的就是它）', () => {
    expect(memberMatches(member, 'zhang')).toBe(true)
    expect(memberMatches(member, 'san')).toBe(true)
    expect(memberMatches(member, 'ZHANG S')).toBe(true)
    expect(memberMatches(member, 'wang')).toBe(false)
  })

  it('拼音连写也能命中（拼音常被去掉空格输入，与回放筛选口径一致）', () => {
    expect(memberMatches(member, 'zhangsan')).toBe(true)
    expect(memberMatches(member, 'ZhAngSan')).toBe(true)
  })

  it('源数据双空格的影响被抹平：照着卡片上的文字一定搜得到', () => {
    // 源值 "Bian  JiaNing"（双空格）在卡片上显示为 "Bian JiaNing"
    const raw = makeMember({ realName: '卞佳宁', pinyin: 'Bian  JiaNing', abbr: 'bjn' })
    expect(memberMatches(raw, 'bian jianing')).toBe(true)
    expect(memberMatches(raw, 'bianjianing')).toBe(true)
  })

  it('大小写不敏感（拼音缩写是小写字母，输入常是大写）', () => {
    expect(memberMatches(member, 'ZS')).toBe(true)
    expect(memberMatches(member, 'Zs')).toBe(true)
  })

  it('空关键词与纯空白关键词视为「未搜索」，全员命中', () => {
    expect(memberMatches(member, '')).toBe(true)
    expect(memberMatches(member, '   ')).toBe(true)
    expect(memberMatches(member, ' 张 ')).toBe(true)
  })

  it('字段缺失（undefined）不抛错', () => {
    expect(memberMatches(makeMember({ realName: '' }), '张')).toBe(false)
  })
})

describe('groupByTeam（按队伍分区，保住首现顺序）', () => {
  it('同一队伍归入同一分区，分区按首现顺序排列', () => {
    const sections = groupByTeam([sii('甲'), teamG('乙'), sii('丙')], false)
    expect(sections.map(section => section.key)).toEqual(['SNH48/TEAM SII', 'GNZ48/TEAM G'])
    expect(memberNames(sections[0].members)).toEqual(['甲', '丙'])
    expect(memberNames(sections[1].members)).toEqual(['乙'])
  })

  it('withGroup 决定标题带不带团体名', () => {
    expect(groupByTeam([sii('甲')], false)[0].title).toBe('TEAM SII')
    expect(groupByTeam([sii('甲')], true)[0].title).toBe('SNH48 · TEAM SII')
  })

  it('分区强调色取自队色并补上 #（接口下发的是裸 HEX）', () => {
    expect(groupByTeam([sii('甲')], false)[0].accent).toBe('#8FD3F6')
    expect(groupByTeam([makeMember({ realName: '无队色' })], false)[0].accent).toBe('')
  })

  it('分区图标优先队伍徽章；查不到团体的回退 GroupLogoFallback', () => {
    expect(groupByTeam([sii('甲')], false)[0].groupLogo)
      .toBe(Constants.GroupTabs.find(tab => tab.key === '10')?.logoPng)

    const unknown = makeMember({ realName: '杂项', groupId: 99, groupName: 'IDFT', teamName: 'TEAM X' })
    expect(groupByTeam([unknown], false)[0].groupLogo).toBe(Constants.GroupLogoFallback)
  })

  it('空列表返回空数组', () => {
    expect(groupByTeam([], false)).toEqual([])
  })
})

describe('buildSections（分组在未排序列表上做，分区顺序与排序口径无关）', () => {
  // 入团时间顺序：乙(2013) < 甲(2016) < 丙(2020)
  const list = [
    sii('丙', { sid: '3', joinTime: '2020-01-01' }),
    teamG('甲', { sid: '1', joinTime: '2016-01-01' }),
    sii('乙', { sid: '2', joinTime: '2013-01-01' }),
  ]

  it('排序只作用于分区内部', () => {
    const sections = buildSections(list, false, 'default')
    expect(memberNames(sections[0].members)).toEqual(['乙', '丙'])
    expect(memberNames(sections[1].members)).toEqual(['甲'])
  })

  it('切换排序口径时分区顺序不变（否则切一次排序整页队伍块就重排一次）', () => {
    const keysOf = (sortKey: 'default' | 'rank' | 'name') =>
      buildSections(list, false, sortKey).map(section => section.key)

    expect(keysOf('default')).toEqual(['SNH48/TEAM SII', 'GNZ48/TEAM G'])
    expect(keysOf('rank')).toEqual(keysOf('default'))
    expect(keysOf('name')).toEqual(keysOf('default'))
  })

  it('姓名口径下分区内按拼音重排', () => {
    const sections = buildSections(list, false, 'name')
    // 丙(bing) < 乙(yi)
    expect(memberNames(sections[0].members)).toEqual(['丙', '乙'])
  })
})

describe('memberCardKey（卡片 key）', () => {
  it('兼任记录用档案主键并加前缀，避免与 userId 数值相撞', () => {
    expect(memberCardKey(makeMember({ realName: '甲', userId: 100, sid: '5', adjunctId: 77 })))
      .toBe('adjunct-77')
  })

  it('普通成员用 userId；官网独有的补充成员没有 userId，退到 sid', () => {
    expect(memberCardKey(makeMember({ realName: '甲', userId: 100, sid: '5' }))).toBe(100)
    expect(memberCardKey(makeMember({ realName: '乙', sid: '5' }))).toBe('5')
  })
})

describe('memberMatchesNormalized（隐藏的成员 ID 命中判定）', () => {
  it('用口袋 userId / 官网 sid 检索时命中，但搜索提示不展示该入口', () => {
    const member = makeMember({ realName: '张三', userId: 105710357, sid: '456789' })
    expect(memberMatches(member, '105710357')).toBe(true)
    expect(memberMatches(member, '456789')).toBe(true)
  })

  it('成员 ID 只做包含匹配，不影响姓名结果', () => {
    const member = makeMember({ realName: '张三', userId: 105710357 })
    expect(memberMatches(member, '105710')).toBe(true)
    expect(memberMatches(member, '105710358')).toBe(false)
    expect(memberMatches(member, '张')).toBe(true)
  })
})

/**
 * 回放页成员级联的检索（pages/Playbacks.vue 的 filter-method）：入参是 Element Plus 的级联 node，
 * 显示文本在 text、原始成员字段在 data。断言重点是「上游脏值先过勘误表」——按修正后的缩写能搜到，
 * 按脏值搜不到（否则同一个人的两种写法在页面上不一致）。
 */
describe('memberOptionMatches（级联检索：勘误表 + 连写拼音）', () => {
  /** 级联节点：text 是显示名，data 是成员树叶子的 spread */
  function node(text: string, data: { userId?: number | string, pinyin?: string, abbr?: string }) {
    return { text, data }
  }

  it('按姓名命中，空关键词全通过', () => {
    const tan = node('谭思慧', { userId: 89653513, pinyin: 'tan sihui', abbr: 'tsy' })
    expect(memberOptionMatches(tan, '谭')).toBe(true)
    expect(memberOptionMatches(tan, '  ')).toBe(true)
    expect(memberOptionMatches(tan, '李')).toBe(false)
  })

  it('缩写走勘误表：tsh 命中，脏值 tsy 不再命中', () => {
    const tan = node('谭思慧', { userId: 89653513, pinyin: 'tan sihui', abbr: 'tsy' })
    expect(memberOptionMatches(tan, 'tsh')).toBe(true)
    expect(memberOptionMatches(tan, 'tsy')).toBe(false)
  })

  it('拼音走勘误表：刘弋菡按 liuyihan 命中，按串错人的 dengqian 不命中', () => {
    const liu = node('刘弋菡', { userId: 614750, pinyin: 'Deng Qian', abbr: 'dq' })
    expect(memberOptionMatches(liu, 'liu yi han')).toBe(true)
    expect(memberOptionMatches(liu, 'liuyihan')).toBe(true)
    expect(memberOptionMatches(liu, 'dengqian')).toBe(false)
  })

  it('连写与带空格两种输入都能命中源数据连写的拼音', () => {
    // 梁雲朝源数据 pinyin 为连写 liangyunzhao，勘误表补成 Liang YunZhao
    const liang = node('梁雲朝', { userId: 184156252, pinyin: 'liangyunzhao', abbr: 'lyz' })
    expect(memberOptionMatches(liang, 'liang yunzhao')).toBe(true)
    expect(memberOptionMatches(liang, 'liangyunzhao')).toBe(true)
  })

  it('未登记勘误的成员按原数据判定，userId 是字符串也能取到勘误', () => {
    const plain = node('庚', { userId: 999, pinyin: 'Geng Xin', abbr: 'gx' })
    expect(memberOptionMatches(plain, 'gx')).toBe(true)
    const strId = node('谭思慧', { userId: '89653513', pinyin: 'tan sihui', abbr: 'tsy' })
    expect(memberOptionMatches(strId, 'tsh')).toBe(true)
  })
})
