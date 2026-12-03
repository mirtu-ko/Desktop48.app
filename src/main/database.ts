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
import { buildMemberTree, teamColorOf } from './domain/member-tree'
import { log } from './logger'
import { SafeJSONFileSync } from './safe-json-file-sync'

/** 名单 kind → 持久化字段名；键名保持旧格式，避免迁移已有 database.json */
function memberFlagKey(kind: MemberFlagKind): 'blockedMemberIds' | 'followedMemberIds' {
  return kind === 'blocked' ? 'blockedMemberIds' : 'followedMemberIds'
}

/** 名单字段兜成数组：旧库可能存了非数组值 */
function normalizeFlagIds(value: Array<number | string> | undefined): Array<number | string> {
  return Array.isArray(value) ? value : []
}

/**
 * database.json 的落库结构：成员相关原始数据（UPDATE_INFO_URL 的 9 个分节 + h5.48.cn 的 allmembers）+ 屏蔽名单 + 应用配置。
 * 分节字段定义见 ./data（依据 UPDATE_INFO_URL 真实返回逐字段建模）。
 */
export interface DatabaseShape {
  /** 官方账号 */
  officialInfo?: OfficialInfoItem[]
  /** 站点域名配置 */
  domainInfo?: DomainInfoItem[]
  /** 成员原始数据（建树与屏蔽名单解析的数据源） */
  starInfo?: StarInfoItem[]
  /** 兼职成员档案 */
  starAdjunctInfo?: StarAdjunctItem[]
  /** 成员重复档案 */
  starRepeatInfo?: StarRepeatItem[]
  /** 团体 */
  groupInfo?: GroupInfoItem[]
  /** 期数（生） */
  periodInfo?: PeriodInfoItem[]
  /** 队伍（提供排序权重、队伍色、徽章） */
  teamInfo?: TeamInfoItem[]
  /** 官方账号与成员的关联（接口当前返回空数组，字段待样本补充） */
  starOfficialRelationInfo?: StarOfficialRelationItem[]
  /** h5.48.cn 全量成员名单（allmembers.php） */
  allmembers?: AllMemberItem[]
  /**
   * 已屏蔽成员的 userId 列表（旧库可能残留 hiddenMemberIds，init() 时迁移）。
   * 宽容 number|string：旧库存过字符串形式的 id（member-flags 的纯函数按此设计）
   */
  blockedMemberIds?: Array<number | string>
  /** 已关注成员的 userId 列表（宽容 number|string，与 blockedMemberIds 同款设计） */
  followedMemberIds?: Array<number | string>
  /**
   * 预备生的本地升格记录（仅本机生效，不写回口袋账号）。
   * 记录归属口袋账号（ownerId）：同一账号重登仍有效，换号后不再套用；
   * 同一账号的同一成员只保留最后一条。
   */
  memberTeamPromotions?: MemberTeamPromotionRecord[]
  /**
   * @deprecated 旧版本把应用配置存在这里。现由 app-config.json（main/config-store.ts）持有，
   * 该字段只为升级迁移保留：init() 后经 takeLegacyConfig() 交给 ConfigStore，
   * 迁移成功再由 dropLegacyConfig() 清除。
   */
  config?: AppConfig
  /** 兼容旧库残留字段（init() 清理）：迁移来源 / 已废弃的持久化树 / 已停止拉取的精简名单 */
  hiddenMemberIds?: number[]
  memberTree?: unknown
  allmembersSimple?: unknown
}

/**
 * 成员数据 JSON 数据库门面：负责原子读写与成员标记名单查询。
 *
 * 职责边界：
 * - 应用配置在 `config-store.ts`（app-config.json），本类不再读写配置
 * - 建树逻辑在 `domain/member-tree.ts`（纯函数）
 * - 屏蔽 / 关注名单的匹配与过滤在 `domain/member-flags.ts`（纯函数），本类只管落库
 * - IPC 注册在 `ipc/register-database-ipc.ts`
 *
 * 模块导入无副作用：单例懒创建（首次 instance() 时构造），init() 由 app.ts 显式调用。
 * dbPath 支持注入，便于脱离 Electron 做测试。
 */
class Database {
  /** 成员树：starInfo 的内存派生（不落盘），见 domain/member-tree.ts */
  public memberTree: MemberTreeGroupNode[] = []
  public db!: DatabaseShape
  public membersDB: StarInfoItem[] | undefined

  private static database: Database | null = null

  private storage: SafeJSONFileSync<DatabaseShape>
  private readonly dbPath: string
  /**
   * 名单 / 升格的小改动走落盘防抖：一次写盘 = 备份 copyFile + 全量 stringify + fsync + rename，
   * 库里带几百条成员记录时单次约 3 MB 级同步 I/O。批量关注（几十个点击 / 账号同步合并）逐次写
   * 会把主进程卡住；合并到一个窗口内只写最后一次即可（内存里的 this.db 始终是最新的，读不延迟）。
   * 300 ms 足够吃掉连续点击，又远小于用户能感知的崩溃丢失窗口。
   */
  private flushTimer: NodeJS.Timeout | null = null
  private dirty = false

  constructor(dbPath?: string) {
    this.dbPath = dbPath ?? join(app.getPath('userData'), 'database.json')
    this.storage = new SafeJSONFileSync(this.dbPath)
  }

  public static instance() {
    this.database ??= new Database()
    return this.database
  }

  /**
   * 初始化成员库：读盘、迁移/清理旧字段、建树，内容有变化才落盘。
   *
   * 配置不在这里处理：旧库里的 `config` 字段原样保留，由 app.ts 交给
   * ConfigStore 迁移（takeLegacyConfig），迁移成功后 dropLegacyConfig() 清理。
   */
  public init() {
    if (!existsSync(dirname(this.dbPath))) {
      mkdirSync(dirname(this.dbPath), { recursive: true })
    }
    const raw = this.storage.read()
    // 落盘判定只跟踪「本次真的动过的字段」，不再把整个库序列化两次做前后比对：
    // 成员库有几百条记录，整库 JSON.stringify 一次 1.6 MB，启动时同做两次纯属白烧 CPU 与临时内存。
    // 下面的规范化动作就是全部可能的改动点，逐条记 dirty 与字符串比对等价，还更省。
    let needsWrite = raw === null
    this.db = raw ?? structuredClone(data)
    this.membersDB = this.db.starInfo

    // 迁移旧存储字段：hiddenMemberIds → blockedMemberIds（一次性，读到旧键即搬运并删除）
    if (this.db.blockedMemberIds === undefined && this.db.hiddenMemberIds !== undefined) {
      this.db.blockedMemberIds = this.db.hiddenMemberIds
      delete this.db.hiddenMemberIds
      needsWrite = true
    }

    // 名单字段兜成数组：旧库可能存了非数组值。放在 init 里一次性规范化，
    // 读路径（memberFlagIds）才可能是纯读——它在旧库上被调用时会同步 fsync 全量数据，阻塞主进程。
    // normalizeFlagIds 对已是数组的值原样返回（不改内容），所以「不是数组」就是唯一需要写回的情况
    if (!Array.isArray(this.db.blockedMemberIds)) {
      this.db.blockedMemberIds = normalizeFlagIds(this.db.blockedMemberIds)
      needsWrite = true
    }
    if (!Array.isArray(this.db.followedMemberIds)) {
      this.db.followedMemberIds = normalizeFlagIds(this.db.followedMemberIds)
      needsWrite = true
    }
    // 本地升格记录：缺字段保持缺失（新库首次设置时才落盘），存在时清掉脏记录并去重
    if (this.db.memberTeamPromotions !== undefined) {
      const normalized = normalizeMemberTeamPromotions(this.db.memberTeamPromotions)
      // 升格记录是个位数到几十条的小数组，序列化它比对不值一提；
      // 本版本写回后键序已统一，不会出现「每启动都判脏」的抖动
      if (JSON.stringify(normalized) !== JSON.stringify(this.db.memberTeamPromotions))
        needsWrite = true
      this.db.memberTeamPromotions = normalized
    }

    // memberTree 是内存派生数据，清理旧库中的持久化副本
    if (Object.hasOwn(this.db, 'memberTree')) {
      delete this.db.memberTree
      needsWrite = true
    }

    // 清理已废弃的存储字段：allmembersSimple 是 allmembers 的字段子集，已停止拉取与落库
    if (Object.hasOwn(this.db, 'allmembersSimple')) {
      delete this.db.allmembersSimple
      needsWrite = true
    }

    // 建树（纯内存派生，不写回原始数据）
    this.rebuildMemberTree()

    // 只在内容真的变了才落盘：成员库有数百条记录，每次启动无条件 fsync 会拖慢启动
    if (needsWrite)
      this.storage.write(this.db)
    log('[database.ts]数据库路径', this.dbPath)
  }

  /**
   * 旧库里的配置（升级迁移用）：只读，不改内存也不落盘。
   * 由 app.ts 交给 ConfigStore.init()，校验后写入 app-config.json。
   */
  public takeLegacyConfig(): Partial<AppConfig> | undefined {
    return this.db.config
  }

  /**
   * 迁移完成后的清理：删掉 database.json 里的 config 字段并落盘一次。
   * 只在旧字段确实存在时写（新库无此字段，启动不会多一次 1 MB 级 fsync）。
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
    this.rebuildMemberTree()
    this.storage.write(this.db)
    return { ok: true }
  }

  public getMemberInfo(userId: number): (StarInfoItem & { teamColor: string }) | undefined {
    const member = this.db.starInfo?.find(m => Number(m.userId) === Number(userId))
    if (!member)
      return member
    // teamColor 纯派生：原始 starInfo 不带颜色（颜色只存在于 teamInfo），
    // 与成员树同款规则查 teamInfo 补上；浅拷贝返回，不改写原始数据
    return {
      ...member,
      teamColor: teamColorOf(this.db.teamInfo, member.teamId) || (typeof member.teamColor === 'string' ? member.teamColor : ''),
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
   * 屏蔽 / 关注共用的名单字段；持久化键保持旧格式，避免迁移已有 database.json。
   * 纯读：字段规范化在 init() 完成，此处不再写盘。
   */
  private memberFlagIds(kind: MemberFlagKind): Array<number | string> {
    assertMemberFlagKind(kind)
    return this.db[memberFlagKey(kind)] || []
  }

  /** 队伍色：队伍表优先，缺失时回落到成员记录自带的 teamColor */
  private resolveTeamColor(member: StarInfoItem): string {
    return teamColorOf(this.db.teamInfo, member.teamId) || (typeof member.teamColor === 'string' ? member.teamColor : '')
  }

  public getMemberFlags(kind: MemberFlagKind): MemberFlag[] {
    const ids = this.memberFlagIds(kind)
    return resolveMemberFlags<StarInfoItem>(ids, this.db.starInfo ?? []).map(member => ({
      ...member,
      userId: Number(member.userId),
      realName: member.realName || '',
      teamColor: this.resolveTeamColor(member),
    }))
  }

  /**
   * 名单 id 的轻量读法：只归一出数字 id，不解析成员详情。
   * 给主进程未读检测用（每轮都要读屏蔽名单，没必要为几百条成员记录建一次表）。
   */
  public getMemberFlagIds(kind: MemberFlagKind): number[] {
    return this.memberFlagIds(kind)
      .map(id => Number(id))
      .filter(id => Number.isFinite(id))
  }

  public setMemberFlags(kind: MemberFlagKind, ids: Array<number | string>) {
    assertMemberFlagKind(kind)
    this.db[memberFlagKey(kind)] = ids
    this.queueWrite()
  }

  public addMemberFlag(kind: MemberFlagKind, userId: number) {
    assertMemberFlagKind(kind)
    const key = memberFlagKey(kind)
    const changed = addMemberFlagId(this.db[key], userId)
    if (changed) {
      this.db[key] = changed
      this.queueWrite()
    }
  }

  /** 批量幂等合并（口袋关注同步）：整批只写盘一次，无变化不写 */
  public addMemberFlags(kind: MemberFlagKind, userIds: number[]) {
    assertMemberFlagKind(kind)
    const key = memberFlagKey(kind)
    const changed = addMemberFlagIds(this.db[key], userIds)
    if (changed) {
      this.db[key] = changed
      this.queueWrite()
    }
  }

  public removeMemberFlag(kind: MemberFlagKind, userId: number) {
    assertMemberFlagKind(kind)
    const key = memberFlagKey(kind)
    this.db[key] = removeMemberFlagId(this.db[key], userId)
    this.queueWrite()
  }

  /** 读取当前账号的升格：只回该账号、且不带 ownerId（渲染层不接触账号身份） */
  public getMemberTeamPromotions(ownerId: string): MemberTeamPromotion[] {
    return (this.db.memberTeamPromotions || [])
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
    const next = (this.db.memberTeamPromotions || [])
      .filter(item => !(item.ownerId === owner && Number(item.userId) === record.userId))
    next.push(record)
    this.db.memberTeamPromotions = next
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
    const current = this.db.memberTeamPromotions || []
    const next = current.filter(item => !(item.ownerId === owner && Number(item.userId) === id))
    if (next.length === current.length)
      return
    this.db.memberTeamPromotions = next
    this.queueWrite()
  }

  /**
   * 把这次改动排进防抖窗口：已有待写任务就不重置计时（避免持续点击把落盘无限推迟）。
   * unref：纯后台任务不该把事件循环钉住（退出流程另由 flush() 强制落盘）。
   */
  private queueWrite(): void {
    this.dirty = true
    if (this.flushTimer)
      return
    this.flushTimer = setTimeout(() => {
      // 定时器里抛出的异常没人接，会直接变成 uncaughtException；记日志并保留 dirty，
      // 下次改动或退出前的 flush 还会重试
      try {
        this.flush()
      }
      catch (error) {
        log('[database.ts] 防抖落盘失败，等待下次重试:', error)
      }
    }, 300)
    this.flushTimer.unref?.()
  }

  /** 立即落盘待写改动。退出流程必须在 before-quit 里调用，否则窗口期内的名单改动会丢 */
  public flush(): void {
    if (this.flushTimer) {
      clearTimeout(this.flushTimer)
      this.flushTimer = null
    }
    if (!this.dirty)
      return
    // 先写盘再清脏标记：write 会 rethrow（Windows 上 rename 可能 EBUSY/EPERM），
    // 先清的话失败一次改动就静默丢了，退出前的 flush 也不会再试
    this.storage.write(this.db)
    this.dirty = false
  }

  public hasMembers() {
    return Array.isArray(this.membersDB) && this.membersDB.length > 0
  }

  /** 重建内存派生的成员树 */
  private rebuildMemberTree() {
    this.memberTree = buildMemberTree(this.db.starInfo, this.db.teamInfo, this.db.groupInfo)
  }
}

export { Database }
