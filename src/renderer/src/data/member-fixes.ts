/**
 * 成员档案勘误表：上游 starInfo 的 abbr / pinyin 偶有脏值（字段错位、旧艺名残留、多音字读错），
 * 这里按 userId 精确覆盖，合并时生效 —— 见 utils/member-merge.ts 的 buildMember / buildAdjuncts。
 *
 * 正确值的来源有两类：多数取自官网 allmembers 的同名字段（abbr 长度 = 姓名字数、与 pinyin 首字母
 * 对齐），少数是人工确认（官网也会错，如「梁雲朝」官网写作 LYC）；每条都记下旧值，方便上游改对
 * 后删行核对。上游修好后请同步删掉对应条目。
 */
export interface MemberFix {
  /** 姓名拼音缩写：全小写、无分隔符 */
  abbr?: string
  /** 姓名拼音：词首大写，与 formatPinyin 的输出同构 */
  pinyin?: string
}

export const MEMBER_FIXES: Record<number, MemberFix> = {
  // 刘炅然：炅读 jiong，原 lgr
  1544: { abbr: 'ljr' },
  // 闫明筠：筠读 jun，原 ymy
  6745: { abbr: 'ymj' },
  // 於佳怡：於作姓读 yu，原 wjy
  63575: { abbr: 'yjy' },
  // 陈楠茜：茜读 xi，原 cnq
  327563: { abbr: 'cnx' },
  // 曾晓雯：曾作姓读 zeng，原 cxw
  399673: { abbr: 'zxw' },
  // 王芊诺：旧艺名「王翠菲」残留（拼音 wang cuifei、缩写 wcf）
  417324: { abbr: 'wqn', pinyin: 'Wang QianNuo' },
  // 冉蔚：原 ry
  614734: { abbr: 'rw' },
  // 陶菀瑞：原 tyr
  614736: { abbr: 'twr' },
  // 刘弋菡：整条记录串成了「邓倩」（Deng Qian / dq）
  614750: { abbr: 'lyh', pinyin: 'Liu YiHan' },
  // 张茜：茜读 xi，原 Zhang Qian / zq
  677403: { abbr: 'zx', pinyin: 'Zhang Xi' },
  // 高蔚然：原 gyr
  711726: { abbr: 'gwr' },
  // 熊紫轶：原 zxy（与「郑心雨」的缩写撞车）
  64422010: { abbr: 'xzy' },
  // 谭思慧：原 tsy
  89653513: { abbr: 'tsh' },
  // 杨秋野：原 sl
  135463881: { abbr: 'yqy' },
  // 盛乐：原 sl
  149356896: { abbr: 'sy' },
  // 覃柯蒙：覃作姓读 qin，原 tkm
  149356897: { abbr: 'qkm' },
  // 曾雪婷：曾作姓读 zeng，原 cxt
  161808451: { abbr: 'zxt' },
  // 曾昕妍：曾作姓读 zeng，原 cxy
  161808452: { abbr: 'zxy' },
  // 余茜果：拼音连写（yuxiguo 会显示成 Yuxiguo）；官网 abbr 写作 YQG 是错的，原 YXG 才对
  167444520: { abbr: 'yxg', pinyin: 'Yu XiGuo' },
  // 梁雲朝：朝读 zhao，拼音连写（liangyunzhao 会显示成 Liangyunzhao）；官网 abbr 写作 LYC 是错的，原 lyz 才对
  184156252: { abbr: 'lyz', pinyin: 'Liang YunZhao' },
  // 李娜（一期生）：abbr 带消歧备注「ln(yqs)」，不是姓名缩写
  407132: { abbr: 'ln' },
  // 陆婷玉：abbr / pinyin 两字段填反了（abbr 存了拼音、pinyin 存了汉字）
  58785983: { abbr: 'lty', pinyin: 'Lu TingYu' },
}
