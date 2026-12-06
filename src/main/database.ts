import type { AppConfig } from '@common/app-config'
import type { MemberFlag, MemberFlagKind } from '@common/member-flags'
import type { MemberTeamPromotion, MemberTeamPromotionRecord } from '@common/member-team-promotion'
import type {
  AllMemberItem,
  DomainInfoItem,
  GroupInfoItem,
  MemberDataContent,
  OfficialInfoItem,
  PeriodInfoItem,
  StarAdjunctItem,
  StarInfoItem,
  StarOfficialRelationItem,
  StarRepeatItem,
  TeamInfoItem,
} from './data'
import type { MemberTreeGroupNode } from './domain/member-tree'
import { existsSync, mkdirSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { assertMemberFlagKind } from '@common/member-flags'
import { assertMemberTeamPromotion, normalizeMemberTeamPromotions } from '@common/member-team-promotion'
import { app } from 'electron'
import data from './data'
import { addMemberFlagId, addMemberFlagIds, removeMemberFlagId, resolveMemberFlags } from './domain/member-flags'
import { buildMemberTree } from './domain/member-tree'
import { log } from './logger'
import { SafeJSONFileSync } from './safe-json-file-sync'

/** 名单 kind → 持久化字段名；键名保持旧格式，避免迁移已有数据 */
function memberFlagKey(kind: MemberFlagKind): 'blockedMemberIds' | 'followedMemberIds' {
  return kind === 'blocked' ? 'blockedMemberIds' : 'followedMemberIds'
}

/** 名单字段兜成数组：旧库可能存了非数组值 */
function normalizeFlagIds(value: Array<number | string> | undefined): Array<number | string> {
  return Array.isArray(value) ? value : []
}

/**
 * user-flags.json 的落库结构：高频变动的用户标记（屏蔽 / 关注 / 本地升格）。
 * 与 1.6 MB+ 的成员目录（database.json）冷热分离：改一次名单只需写几百字节，不再重写整库。
 */
export interface UserFlagsShape {
  /** 已屏蔽成员的 userId 列表（宽容 number|string：旧库存过字符串形式的 id） */
  blockedMemberIds: Array<number | string>
  /** 已关注成员的 userId 列表（宽容 number|string，与 blockedMemberIds 同款） */
  followedMemberIds: Array<number | string>
  /**
   * 预备生的本地升格记录（仅本机生效，不写回口袋账号）；按 ownerId 归属口袋账号：
   * 同账号重登仍有效、换号后不再套用，同账号同成员只保留最后一条。
   */
  memberTeamPromotions?: MemberTeamPromotionRecord[]
}

/**
 * database.json 的落库结构：低频更新的成员原始数据（UPDATE_INFO_URL 的 9 个分节 + h5.48.cn 的 allmembers）。
 * 名单与本地升格已拆出至 user-flags.json，旧库残留字段在 init() 迁移并清理；分节字段定义见 ./data。
 */
export interface DatabaseShape {
  officialInfo?: OfficialInfoItem[]
  domainInfo?: DomainInfoItem[]
  /** 成员原始数据（建树与名单解析的数据源） */
  starInfo?: StarInfoItem[]
  starAdjunctInfo?: StarAdjunctItem[]
  starRepeatInfo?: StarRepeatItem[]
  groupInfo?: GroupInfoItem[]
  periodInfo?: PeriodInfoItem[]
  /** 队伍（提供排序权重、队伍色、徽章） */
  teamInfo?: TeamInfoItem[]
  /** 接口当前返回空数组，字段待样本补充 */
  starOfficialRelationInfo?: StarOfficialRelationItem[]
  /** h5.48.cn 全量成员名单（allmembers.php） */
  allmembers?: AllMemberItem[]
  /**
   * @deprecated 已迁至 user-flags.json，仅为升级迁移保留：init() 写入 user-flags.json 后清除。
   */
  blockedMemberIds?: Array<number | string>
  /**
   * @deprecated 已迁至 user-flags.json，仅为升级迁移保留。
   */
  followedMemberIds?: Array<number | string>
  /**
   * @deprecated 已迁至 user-flags.json，仅为升级迁移保留。
   */
  memberTeamPromotions?: MemberTeamPromotionRecord[]
  /**
   * @deprecated 旧版本把应用配置存在这里，现由 app-config.json 持有，仅为升级迁移保留：
   * init() 后经 takeLegacyConfig() 交给 ConfigStore，迁移成功再由 dropLegacyConfig() 清除。
   */
  config?: AppConfig
  /** 兼容旧库残留字段（init() 清理）：迁移来源 / 已废弃的持久化树 / 已停止拉取的精简名单 */
  hiddenMemberIds?: number[]
  memberTree?: unknown
  allmembersSimple?: unknown
}

/**
 * 成员数据 JSON 数据库门面：负责冷热双文件原子读写、内存索引维护与成员标记名单查询。
 *
 * - 冷数据（database.json）：1.6 MB+ 成员全量目录，仅在同步成员数据时重写。
 * - 热数据（user-flags.json）：屏蔽 / 关注 / 本地升格（KB 级），300 ms 防抖落盘，不触碰 database.json。
 * - 内存索引：starById / teamColorById 随 init() 与 saveMemberData() 重建，getMemberInfo / getMemberFlags 走 O(1) 查表。
 *
 * 职责边界：配置在 config-store.ts、建树在 domain/member-tree.ts、名单匹配在
 * domain/member-flags.ts（均纯函数）、IPC 在 ipc/register-database-ipc.ts，本类只管落库。
 * 导入无副作用：单例懒创建，init() 由 app.ts 显式调用；dbPath / flagsPath 可注入便于测试。
 */
class Database {
  /** 成员树：starInfo 的内存派生（不落盘），见 domain/member-tree.ts */
  public memberTree: MemberTreeGroupNode[] = []
  public db!: DatabaseShape
  public membersDB: StarInfoItem[] | undefined

  private static database: Database | null = null

  private storage: SafeJSONFileSync<DatabaseShape>
  private flagsStorage: SafeJSONFileSync<UserFlagsShape>
  private readonly dbPath: string
  private readonly flagsPath: string
  private flags: UserFlagsShape = { blockedMemberIds: [], followedMemberIds: [] }
  /** 成员与队伍的内存 O(1) 索引：随 init() / saveMemberData() 重建 */
  private starById = new Map<number, StarInfoItem>()
  private teamColorById = new Map<number, string>()
  /**
   * 名单 / 升格的小改动走落盘防抖：只写 KB 级的 user-flags.json，300 ms 吃掉连续点击。
   */
  private flushTimer: NodeJS.Timeout | null = null
  private dirty = false

  constructor(dbPath?: string, flagsPath?: string) {
    this.dbPath = dbPath ?? join(app.getPath('userData'), 'database.json')
    this.flagsPath = flagsPath ?? join(dirname(this.dbPath), 'user-flags.json')
    this.storage = new SafeJSONFileSync(this.dbPath)
    this.flagsStorage = new SafeJSONFileSync(this.flagsPath)
  }

  public static instance() {
    this.database ??= new Database()
    return this.database
  }

  /**
   * 初始化成员库与用户标记库：读盘、一次性迁移旧库名单/升格到 user-flags.json、清理旧字段、建索引与树，
   * 内容有变化才落盘。配置不在这里处理：旧库的 `config` 字段原样保留，由 app.ts 交给 ConfigStore 迁移。
   */
  public init() {
    if (!existsSync(dirname(this.dbPath))) {
      mkdirSync(dirname(this.dbPath), { recursive: true })
    }
    if (!existsSync(dirname(this.flagsPath))) {
      mkdirSync(dirname(this.flagsPath), { recursive: true })
    }

    const rawDb = this.storage.read()
    const rawFlags = this.flagsStorage.read()
    // 落盘判定只跟踪「本次真的动过的字段」，不把整库序列化两次做前后比对
    let dbNeedsWrite = rawDb === null
    let flagsNeedsWrite = rawFlags === null
    this.db = rawDb ?? structuredClone(data)
    this.membersDB = this.db.starInfo

    // 读取热数据（user-flags.json）：已有新文件时以新文件为准；缺失时从旧 database.json 迁移
    const legacyBlocked = this.db.blockedMemberIds !== undefined
      ? this.db.blockedMemberIds
      : this.db.hiddenMemberIds
    const sourceBlocked = Array.isArray(rawFlags?.blockedMemberIds) ? rawFlags.blockedMemberIds : legacyBlocked
    const sourceFollowed = Array.isArray(rawFlags?.followedMemberIds) ? rawFlags.followedMemberIds : this.db.followedMemberIds
    // 字段级回退：新文件存在但缺字段（手改 / 半写 / 旧版实验遗留）时不把旧库里的名单当空丢掉，
    // 下面的迁移清理会把 database.json 的旧字段删干净，一旦当空就无从恢复
    const sourcePromotions = Array.isArray(rawFlags?.memberTeamPromotions)
      ? rawFlags.memberTeamPromotions
      : this.db.memberTeamPromotions

    const blockedMemberIds = normalizeFlagIds(sourceBlocked)
    const followedMemberIds = normalizeFlagIds(sourceFollowed)
    if (rawFlags && (!Array.isArray(rawFlags.blockedMemberIds) || !Array.isArray(rawFlags.followedMemberIds)))
      flagsNeedsWrite = true

    const nextFlags: UserFlagsShape = { blockedMemberIds, followedMemberIds }
    if (sourcePromotions !== undefined) {
      const normalized = normalizeMemberTeamPromotions(sourcePromotions)
      // 小数组，序列化比对不值一提；写回后键序已统一，不会「每启动都判脏」
      if (rawFlags && JSON.stringify(normalized) !== JSON.stringify(rawFlags.memberTeamPromotions))
        flagsNeedsWrite = true
      nextFlags.memberTeamPromotions = normalized
    }
    this.flags = nextFlags

    // 迁移安全顺序：必须先确保 user-flags.json 落盘成功，再从 database.json 删除旧字段
    if (flagsNeedsWrite)
      this.flagsStorage.write(this.flags)

    // 清理旧库中已迁往 user-flags.json 的热字段
    for (const legacyKey of ['blockedMemberIds', 'followedMemberIds', 'hiddenMemberIds', 'memberTeamPromotions'] as const) {
      if (Object.hasOwn(this.db, legacyKey)) {
        delete this.db[legacyKey]
        dbNeedsWrite = true
      }
    }

    // memberTree 是内存派生数据，清理旧库中的持久化副本
    if (Object.hasOwn(this.db, 'memberTree')) {
      delete this.db.memberTree
      dbNeedsWrite = true
    }

    // 清理已废弃的存储字段：allmembersSimple 是 allmembers 的字段子集，已停止拉取与落库
    if (Object.hasOwn(this.db, 'allmembersSimple')) {
      delete this.db.allmembersSimple
      dbNeedsWrite = true
    }

    // 建索引与成员树（纯内存派生）
    this.rebuildIndexes()
    this.rebuildMemberTree()

    // 只在内容真的变了才落盘：成员库有数百条记录，每次启动无条件 fsync 会拖慢启动
    if (dbNeedsWrite)
      this.storage.write(this.db)
    log('[database.ts]数据库路径', this.dbPath, '用户标记路径', this.flagsPath)
  }

  /**
   * 旧库里的配置（升级迁移用）：只读，不改内存也不落盘；由 app.ts 交给 ConfigStore.init()。
   */
  public takeLegacyConfig(): Partial<AppConfig> | undefined {
    return this.db.config
  }

  /**
   * 迁移完成后的清理：删掉 database.json 里的 config 字段并落盘一次，只在旧字段存在时写。
   * 调用前必须确保 ConfigStore 已成功写出 app-config.json，否则配置会丢。
   */
  public dropLegacyConfig(): void {
    if (this.db.config === undefined)
      return
    delete this.db.config
    this.storage.write(this.db)
  }

  /** 保存 API 同步来的成员相关原始数据（10 个分节全量落库）；清洗/派生只发生在内存里（建树），落盘的只有原始内容 */
  public saveMemberData(content: Partial<MemberDataContent>): { ok: true } {
    log('[database.ts] save-member-data 开始写入:', content.starInfo?.length, content.teamInfo?.length, content.groupInfo?.length)
    if (content.officialInfo)
      this.db.officialInfo = content.officialInfo
    if (content.domainInfo)
      this.db.domainInfo = content.domainInfo
    if (content.starInfo)
      this.db.starInfo = content.starInfo
    if (content.starAdjunctInfo)
      this.db.starAdjunctInfo = content.starAdjunctInfo
    if (content.starRepeatInfo)
      this.db.starRepeatInfo = content.starRepeatInfo
    if (content.groupInfo)
      this.db.groupInfo = content.groupInfo
    if (content.periodInfo)
      this.db.periodInfo = content.periodInfo
    if (content.teamInfo)
      this.db.teamInfo = content.teamInfo
    if (content.starOfficialRelationInfo)
      this.db.starOfficialRelationInfo = content.starOfficialRelationInfo
    if (content.allmembers)
      this.db.allmembers = content.allmembers
    log('[database.ts] save-member-data 原始数据写入成功:', {
      officialInfo: this.db.officialInfo?.length,
      domainInfo: this.db.domainInfo?.length,
      starInfo: this.db.starInfo?.length,
      starAdjunctInfo: this.db.starAdjunctInfo?.length,
      starRepeatInfo: this.db.starRepeatInfo?.length,
      groupInfo: this.db.groupInfo?.length,
      periodInfo: this.db.periodInfo?.length,
      teamInfo: this.db.teamInfo?.length,
      starOfficialRelationInfo: this.db.starOfficialRelationInfo?.length,
      allmembers: this.db.allmembers?.length,
    })
    // 同步缓存引用：starInfo 是整组替换，不刷新的话 hasMembers 等会读到旧数据直到重启
    this.membersDB = this.db.starInfo
    this.rebuildIndexes()
    this.rebuildMemberTree()
    this.storage.write(this.db)
    return { ok: true }
  }

  public getMemberInfo(userId: number): (StarInfoItem & { teamColor: string }) | undefined {
    const member = this.starById.get(Number(userId))
    if (!member)
      return undefined
    // teamColor 纯派生：原始 starInfo 不带颜色（只在 teamInfo 里），浅拷贝返回、不改写原始数据
    return {
      ...member,
      teamColor: this.resolveTeamColor(member),
    }
  }

  public getAllMembers() {
    return {
      allmembers: this.db.allmembers ?? [],
      adjuncts: this.db.starAdjunctInfo ?? [],
      // 官方账号（袋王 / 各团官方号）：不在 starInfo 里，但用户关注的可能就是它们，
      // 房间左列要用它取名与头像（见 stores/member-directory 的 findOfficialAccount）
      officials: this.db.officialInfo ?? [],
    }
  }

  /**
   * 屏蔽 / 关注共用的名单字段；持久化键保持旧格式。
   * 纯读：字段规范化在 init() 完成。
   */
  private memberFlagIds(kind: MemberFlagKind): Array<number | string> {
    assertMemberFlagKind(kind)
    return this.flags[memberFlagKey(kind)] || []
  }

  /** 队伍色：队伍表优先（O(1) 查表），缺失时回落到成员记录自带的 teamColor */
  private resolveTeamColor(member: StarInfoItem): string {
    return this.teamColorById.get(Number(member.teamId)) || (typeof member.teamColor === 'string' ? member.teamColor : '')
  }

  public getMemberFlags(kind: MemberFlagKind): MemberFlag[] {
    const ids = this.memberFlagIds(kind)
    return resolveMemberFlags<StarInfoItem>(ids, this.starById).map(member => ({
      ...member,
      userId: Number(member.userId),
      realName: member.realName || '',
      teamColor: this.resolveTeamColor(member),
    }))
  }

  /**
   * 名单 id 的轻量读法：只归一出数字 id，不解析成员详情（主进程未读检测每轮都要读，无需建表）。
   */
  public getMemberFlagIds(kind: MemberFlagKind): number[] {
    return this.memberFlagIds(kind)
      .map(id => Number(id))
      .filter(id => Number.isFinite(id))
  }

  public setMemberFlags(kind: MemberFlagKind, ids: Array<number | string>) {
    assertMemberFlagKind(kind)
    this.flags[memberFlagKey(kind)] = ids
    this.queueWrite()
  }

  public addMemberFlag(kind: MemberFlagKind, userId: number) {
    assertMemberFlagKind(kind)
    const key = memberFlagKey(kind)
    const changed = addMemberFlagId(this.flags[key], userId)
    if (changed) {
      this.flags[key] = changed
      this.queueWrite()
    }
  }

  /** 批量幂等合并（口袋关注同步）：整批只写盘一次，无变化不写 */
  public addMemberFlags(kind: MemberFlagKind, userIds: number[]) {
    assertMemberFlagKind(kind)
    const key = memberFlagKey(kind)
    const changed = addMemberFlagIds(this.flags[key], userIds)
    if (changed) {
      this.flags[key] = changed
      this.queueWrite()
    }
  }

  public removeMemberFlag(kind: MemberFlagKind, userId: number) {
    assertMemberFlagKind(kind)
    const key = memberFlagKey(kind)
    this.flags[key] = removeMemberFlagId(this.flags[key], userId)
    this.queueWrite()
  }

  /** 读取当前账号的升格：只回该账号、且不带 ownerId（渲染层不接触账号身份） */
  public getMemberTeamPromotions(ownerId: string): MemberTeamPromotion[] {
    return (this.flags.memberTeamPromotions || [])
      .filter(item => item.ownerId === ownerId)
      .map(({ userId, teamName, teamColor }) => ({ userId, teamName, teamColor }))
  }

  /** 写入 / 覆盖同一账号对同一成员的升格：身份由主进程给出，入参只保留白名单字段 */
  public setMemberTeamPromotion(promotion: MemberTeamPromotion, ownerId: string) {
    assertMemberTeamPromotion(promotion)
    const owner = String(ownerId ?? '').trim()
    if (!owner)
      throw new TypeError('Invalid member team promotion ownerId')
    const record: MemberTeamPromotionRecord = {
      ownerId: owner,
      userId: Number(promotion.userId),
      teamName: promotion.teamName.trim(),
      teamColor: promotion.teamColor,
    }
    const next = (this.flags.memberTeamPromotions || [])
      .filter(item => !(item.ownerId === owner && Number(item.userId) === record.userId))
    next.push(record)
    this.flags.memberTeamPromotions = next
    this.queueWrite()
  }

  /** 取消升格：只删当前账号的记录，不影响其他账号；记录不存在时不写盘 */
  public removeMemberTeamPromotion(ownerId: string, userId: number) {
    const owner = String(ownerId ?? '').trim()
    if (!owner)
      throw new TypeError('Invalid member team promotion ownerId')
    const id = Number(userId)
    if (!Number.isFinite(id))
      throw new TypeError(`Invalid member team promotion userId: ${String(userId)}`)
    const current = this.flags.memberTeamPromotions || []
    const next = current.filter(item => !(item.ownerId === owner && Number(item.userId) === id))
    if (next.length === current.length)
      return
    this.flags.memberTeamPromotions = next
    this.queueWrite()
  }

  /**
   * 排进防抖窗口：已有待写任务就不重置计时（避免持续点击把落盘无限推迟）。
   * unref：纯后台任务不该把事件循环钉住（退出流程另由 flush() 强制落盘）。
   */
  private queueWrite(): void {
    this.dirty = true
    if (this.flushTimer)
      return
    this.flushTimer = setTimeout(() => {
      // 定时器里抛的异常没人接，会直接变成 uncaughtException；记日志并保留 dirty，
      // 下次改动或退出前的 flush 会重试
      try {
        this.flush()
      }
      catch (error) {
        log('[database.ts] 防抖落盘失败，等待下次重试:', error)
      }
    }, 300)
    this.flushTimer.unref?.()
  }

  /** 立即落盘待写的用户标记改动（只写 user-flags.json，不碰 database.json）。退出流程必须在 before-quit 里调用 */
  public flush(): void {
    if (this.flushTimer) {
      clearTimeout(this.flushTimer)
      this.flushTimer = null
    }
    if (!this.dirty)
      return
    // 先写盘再清脏标记：write 会 rethrow（Windows 上 rename 可能 EBUSY/EPERM），
    // 先清的话失败一次改动就静默丢了，退出前的 flush 也不会再试
    this.flagsStorage.write(this.flags)
    this.dirty = false
  }

  public hasMembers() {
    return Array.isArray(this.membersDB) && this.membersDB.length > 0
  }

  private rebuildIndexes(): void {
    this.starById.clear()
    for (const member of this.db.starInfo ?? []) {
      const id = Number(member.userId)
      if (Number.isFinite(id) && !this.starById.has(id))
        this.starById.set(id, member)
    }
    this.teamColorById.clear()
    for (const team of this.db.teamInfo ?? []) {
      const id = Number(team.teamId)
      if (Number.isFinite(id) && !this.teamColorById.has(id) && team.teamColor)
        this.teamColorById.set(id, team.teamColor)
    }
  }

  private rebuildMemberTree() {
    this.memberTree = buildMemberTree(this.db.starInfo, this.db.teamInfo, this.db.groupInfo)
  }
}

export { Database }
