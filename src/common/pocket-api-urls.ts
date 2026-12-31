/**
 * 口袋48 pocketapi 接口地址（唯一来源）。
 *
 * 同一批地址被两个请求层共用：地址相同，但两端的**身份**不同——
 * - 渲染层站点请求：`renderer/src/services/api-urls.ts` → `Request`（移动端浏览器 UA）
 * - 主进程 App 域请求：`main/pocket48/pocket-auth.ts` → `postPocket`（Android 档客户端伪装头 + pa + token）
 *
 * 边界：cgt48.com 的曲库属**其它域名**，留在渲染层 api-urls.ts；B 站链路、网易云信 lbs、
 * 主进程域名白名单（allowed-hosts.ts）各有独立域名体系，不并入本文件；成员名单（h5.48.cn）
 * 不在 pocketapi 域，但同步与网络诊断共用，一并放这里。
 */

/** pocketapi 统一 origin：域名变更只需改这一处 */
const ORIGIN = 'https://pocketapi.48.cn'

// ===== 直播 / 回放（渲染层 Apis.* 调用；LIVE_ONE_URL 同时被主进程 getLiveRoom 使用） =====

export const LIVE_LIST_URL = `${ORIGIN}/live/api/v1/live/getLiveList`
/** 公演排期列表 */
export const OPEN_LIVE_LIST_URL = `${ORIGIN}/live/api/v1/live/getOpenLiveList`
export const OPEN_LIVE_URL = `${ORIGIN}/live/api/v1/live/getOpenLiveOne`
/** 直播详情：仅带 token 的请求才返回 chatroomId（实测无 token 时 roomId 恒 0 且无 chatroomId 字段） */
export const LIVE_ONE_URL = `${ORIGIN}/live/api/v1/live/getLiveOne`
/**
 * 直播结束复盘（下播后浮窗展示的总观看 / 本场时长 / 礼物流水 / 榜单前三）：
 * 必须带登录 token（实测无 token 服务端报 400「缺少请求参数」）；进行中也可查，下播即时可用
 */
export const LIVE_RESULT_URL = `${ORIGIN}/live/api/v1/live/result`

// 个人直播礼物
export const LIVE_GIFT_LIST_URL = `${ORIGIN}/gift/api/v1/gift/list`
export const LIVE_GIFT_STATE_URL = `${ORIGIN}/gift/api/v1/gift/get_receive_gift_state`
export const LIVE_GIFT_QUANTITY_URL = `${ORIGIN}/gift/api/v1/gift/quantity_select`
export const LIVE_GIFT_SEND_URL = `${ORIGIN}/gift/api/v1/gift/send`

// ===== 官方视频（渲染层 Apis.officialVideos 调用） =====

/**
 * 口袋48 官方视频列表：公开只读，免登录、免 pa 签名，返回明文 JSON。
 * 请求体 `{ ctime, typeId, groupId, limit }`：ctime 是严格小于的毫秒游标（0=最新），
 * limit 必须为 1–30，typeId / groupId 传 0 表示全部。列表不含播放地址。
 */
export const OFFICIAL_VIDEO_LIST_URL = `${ORIGIN}/media/api/media/v1/video/list`
/**
 * 官方视频详情：`{ resId: 视频 ID }` → content.data.filePath（MP4，旧数据可能是相对路径）。
 * 同时给出 duration / descp / 参与成员 / 下一集 ID 等展示字段；与列表同为公开只读接口。
 */
export const OFFICIAL_VIDEO_DETAIL_URL = `${ORIGIN}/media/api/media/v1/video`

// ===== 成员数据同步（starInfo / teamInfo 等分节的全量拉取） =====

export const UPDATE_INFO_URL = `${ORIGIN}/user/api/v1/client/update/group_team_star`

// ===== 成员名单（h5.48.cn，非 pocketapi 域；同步与网络诊断共用同一组地址） =====

/**
 * 静态快照（主源）：一次 941KB 的全量名单，34 字段与下方 jsonp 接口同构。
 * 接口自 2026-10 起常态 502 时它仍可用，`apis.ts` 的 ALL_MEMBER_SOURCES 以它打头。
 */
export const ALL_MEMBER_SNAPSHOT_URL = 'https://h5.48.cn/resource/json/allmembers_0.jsonp'
/** jsonp 接口（备源）：动态名单，需 App 身份头 */
export const ALL_MEMBER_URL = 'https://h5.48.cn/resource/jsonp/allmembers.php?gid=00'

// ===== 账号 / 登录（主进程 pocket-auth 调用） =====

/** v2 发码：来源 7.1.44 APK `LoginViewModel → api/v2/sms/send_sms` */
export const SMS_SEND_URL = `${ORIGIN}/user/api/v2/sms/send_sms`
/** v2 手机验证码登录：来源 7.1.44 APK Retrofit 接口注解 */
export const SMS_LOGIN_URL = `${ORIGIN}/user/api/v2/login/app/app_login`
export const TOKEN_CHECK_URL = `${ORIGIN}/user/api/v1/user/info/reload`
/** 已绑定主号 / 小号切换，来源：口袋48 7.1.45 APK 的账号管理流程。 */
export const SWITCH_LINKED_ACCOUNT_URL = `${ORIGIN}/user/api/v1/bigsmall/switch/user`
/** 口袋钱包余额：验证登录态时顺带展示，接口失败不影响登录态判定 */
export const USER_MONEY_URL = `${ORIGIN}/user/api/v1/user/money`
/** 每日签到（口袋 App 的「每日礼品」）：成功返回成长值 / 鸡腿 / 鸡翅奖励 */
export const CHECKIN_URL = `${ORIGIN}/user/api/v1/checkin`
/**
 * 理性消费配置：consumptionGlobalEnabled / scenesConfig.sendGift 等。
 * 来源：口袋48 7.1.44 APK `ApiRiver.consumptionConfig`（无请求体）。
 */
export const CONSUMPTION_CONFIG_URL = `${ORIGIN}/user/api/v1/consumption/config`
/**
 * 今日剩余消费额度：`todayRemainder`，送礼前判断是否已达阈值。
 * 来源：口袋48 7.1.44 APK `ApiRiver.consumptionToday`（无请求体）。
 */
export const CONSUMPTION_TODAY_URL = `${ORIGIN}/user/api/v1/consumption/today`
/** 关注成员 ID 列表（账号维度，一次性返回无分页；只给 ID，详情由本地成员树解析） */
export const FRIENDS_IDS_URL = `${ORIGIN}/user/api/v1/friendships/friends/id`
/** 关注 / 取消关注成员（桌面端 toggle 双写用） */
export const FRIEND_ADD_URL = `${ORIGIN}/user/api/v2/friendships/friends/add`
export const FRIEND_REMOVE_URL = `${ORIGIN}/user/api/v2/friendships/friends/remove`

// 消息盒子「消息」页签的会话列表与聊天记录（口袋48 Android 7.1.45）。
export const MESSAGE_CONVERSATIONS_URL = `${ORIGIN}/message/api/v1/user/message/list`
export const MESSAGE_HISTORY_URL = `${ORIGIN}/message/api/v1/user/message/info`

// ===== 翻牌（问答） =====
//
// 注意基址：翻牌走独立服务 `/idolanswer/`（Android Retrofit 实例的 baseUrl），接口 path 自带
// `api/idolanswer/...`，完整路径是 /idolanswer/api/idolanswer/...；
// 实测 `/user/api/v1/idolanswer/...` 一律 404（Spring "No message available"），
// 而 `/idolanswer/api/idolanswer/...` 返回 200 + {"status":400,"message":"参数异常"}（路由存在）。

/**
 * 成员翻牌价格表：`{ memberId }` → `content.customs[]`，每项按 answerType(1 文字/2 语音/3 视频)
 * 给出 baseCost / normalCost(公开) / privateCost(私密) / anonymityCost(匿名)。
 * 来源：口袋48 7.1.44 翻牌接口包装类的「拉价格表」方法（参数只有 memberId）。
 */
export const FANPAI_COST_URL = `${ORIGIN}/idolanswer/api/idolanswer/v2/custom/index`
/**
 * 提交翻牌提问：`{ type, answerType, content, cost, memberId }`，回包 `content.totalMoney`。
 * 来源：口袋48 7.1.44 翻牌接口包装类的「提交提问」方法（成员侧粉丝提问）。
 */
export const FANPAI_QUESTION_URL = `${ORIGIN}/idolanswer/api/idolanswer/v1/user/question`

// ===== IM 凭据与成员房间（主进程 pocket-auth 调用） =====

/** 网易云信 IM 凭据（直播聊天室连接用）：需登录 token，额外带 P-Sign-Type 头 */
export const IM_USER_INFO_URL = `${ORIGIN}/im/api/v1/im/userinfo`
/** 成员 userId → 房间频道（team server + channel）解析：starId 即成员 userId */
export const SERVER_JUMP_URL = `${ORIGIN}/im/api/v1/im/server/jump`
export const ROOM_INFO_URL = `${ORIGIN}/im/api/v1/im/team/room/info`
/**
 * 关注成员 userId → serverId 映射（Android 聚聚 login 流程）：一次返回 userServerMap，
 * 用于过滤没有房间的关注成员，避免逐个 server/jump 试探；需登录 token。
 */
export const TEAM_STAR_SERVER_MAP_URL = `${ORIGIN}/im/api/v1/team/star/server/map/get`
/**
 * team server 列表（房间左列头像）：Android 左列显示的是服务器图标，不是成员资料头像。
 * 先 `team/tab/list` 取 tabId，再 `team/server/list` 取 `serverIcon`。
 */
export const TEAM_TAB_LIST_URL = `${ORIGIN}/im/api/v1/im/team/tab/list`
export const TEAM_SERVER_LIST_URL = `${ORIGIN}/im/api/v1/im/team/server/list`
/**
 * 答案校验端点：小房间暗号唯一的真实校验入口，见 checkRoomAnswer 的实测记录。
 * 来源：塞纳河48 客户端 jadx 反编译——Retrofit 接口 `ApiIM#questionAnswer`
 * `@POST("im/api/v1/team/channel/question/answer/verify")`，请求体 `{ answer, questionId }`。
 */
export const ROOM_ANSWER_VERIFY_URL = `${ORIGIN}/im/api/v1/team/channel/question/answer/verify`
/**
 * 频道详情（seine 服务）：给定 team server 返回其下全部频道，含服务端给的 channelName。
 * 房间页「房间 / 小房间」切换要显示真实频道名，而 jump 与 lastMsgList 都不带频道名，
 * 被暗号拦下的 room/info 也拿不到 channelInfo——名称只能从这里取。
 * 参考实现 yaya_msg 同款；该接口只认塞纳河48 客户端特征（含 `X-Custom-Device-Type: ANDROID`），
 * 主进程用 client-profile 的 `seineClientHeaders()` 覆盖公共头（主 App 身份为口袋48）。
 */
export const SEINE_SERVER_DETAIL_URL = `${ORIGIN}/im/api/seine/server/detail`
/**
 * 房间消息列表接口：同一频道两档口径（参考实现 yaya_msg 同款切换）。
 * homeowner 仅房主（成员）发言（会混入官方系统账号 121569667，由渲染层过滤）；
 * all 全员发言。
 */
export const ROOM_MESSAGE_URLS = {
  member: `${ORIGIN}/im/api/v1/team/message/list/homeowner`,
  all: `${ORIGIN}/im/api/v1/team/message/list/all`,
} as const
/** 批量取各 server 下每个频道的最后一条消息（左侧列表预览用；参考实现 yaya_msg 同款） */
export const ROOM_LAST_MESSAGE_URL = `${ORIGIN}/im/api/v1/team/classic/last/message/get`
/** 房间 QChat 气泡 DB 增量资源表（APK `api/v1/bubble/db/client`）：返回 BubbleDBInfo 列表，含 qchatAndroidUrl */
export const ROOM_BUBBLE_DB_CLIENT_URL = `${ORIGIN}/im/api/v1/bubble/db/client`
/** 房间可选气泡列表（APK `api/v1/room/bubbleList`） */
export const ROOM_BUBBLE_LIST_URL = `${ORIGIN}/im/api/v1/room/bubbleList`
/**
 * 当前生效装扮查询（Seine dress_up）：请求体 { sourceTypeList, starId? }。
 * 传 starId（房间所属成员 userId / ownerId）返回该成员房间生效装扮，缺省返回全局装扮；
 * 服务端完成「房间专属 > 通用 > 默认」的优先级解析。
 */
export const ROOM_DRESS_UP_USE_URL = `${ORIGIN}/home/api/dress_up/v1/use`
/**
 * 房间精华消息（口袋 App 房间顶部置顶展示的那批，房主 / 管理员设置）。
 * 回包 `content.essenceMessageList`，元素与普通消息同构（msgId / msgType / bodys / extInfo 一致），
 * 另带 `essenceInfo`（精华设置信息，本版本不消费）。
 * 来源：官方 pocket48 7.1.44 APK 字符串池，请求体与参考实现 yaya_msg 一致
 * （`{ channelId, serverId, nextTime, limit }`）。
 */
export const ROOM_ESSENCE_MESSAGE_URL = `${ORIGIN}/im/api/v1/team/essence/message/list`
/**
 * 删除自己发的房间消息（HTTP；房间发言本身走云信 QChat，删除是唯一的 HTTP 写操作）。
 * 服务端按 accId 校验只能删自己的。参考实现 yaya_msg 同款，请求体
 * `{ accId, msgIdClient, channelId, msgTime }`。
 */
export const ROOM_MSG_DELETE_URL = `${ORIGIN}/im/api/v1/team/msg/delete`
