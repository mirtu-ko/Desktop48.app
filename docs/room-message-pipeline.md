# 房间消息链路

本文说明「房间」页的核心架构、跨进程边界、数据流与关键约束。与之并行的直播播放链路见 [live-playback-pipeline.md](./live-playback-pipeline.md)，私信「消息」页见 [message-box-pipeline.md](./message-box-pipeline.md)，房间发言与 QChat 协议细节见 [room-message-send.md](./room-message-send.md)。

## 1. 架构定位与分层

房间消息是口袋 App「房间」tab 的成员留言流，与浮窗播放器里的「直播间弹幕」是两套独立体系（QChat / HTTP vs NIM 聊天室）。所有口袋接口经主进程发出，token 不出主进程：

| 层级     | 模块                                                                 | 职责                                                    |
| -------- | -------------------------------------------------------------------- | ------------------------------------------------------- |
| 页面层   | `src/renderer/src/pages/Rooms.vue` / `components/rooms/{AuthenticatedRoomsPane,GuestRoomsPane,RoomSmallGateCard,RoomDialogMessageList}.vue` | 按登录态分流挂载、置顶/菜单共享壳、双栏展示、门禁卡片与弹层共用列表 |
| 房间操作 | `components/rooms/{RoomAlertSettings,RoomMessageToolbar,RoomMessageMenu}.vue` / `composables/rooms/use-room-follow.ts` | 通知偏好、工具栏、共用菜单与关注操作。当前查看频道由页面上报，弹层开关不改变消息订阅 |
| 视口交互 | `src/renderer/src/composables/rooms/{use-room-viewport-scroll,use-room-unread-divider,use-room-long-text,use-room-arrivals}.ts` | 滚动钉底与 KeepAlive 视口还原、未读分割线补页、长文折叠与到达高亮 |
| 编排层   | `src/renderer/src/composables/use-pocket-rooms.ts` / `composables/rooms/{types,use-room-directory,use-small-room-gate,use-room-message-session,use-room-qchat}.ts` | 薄门面组装名单排序、小房间门禁、一等 `ChannelSession` 分页轮询与 QChat 订阅 |
| 协议归一 | `src/renderer/src/utils/pocket-room-message.ts`                      | HTTP 与 QChat 消息统一归一为 `PocketRoomMessageView`    |
| 预加载桥 | `src/preload/ipc-contract.d.ts` / `src/preload/index.ts`             | 强类型 IPC 契约（与 `register-pocket-ipc.ts` 三处同步） |
| 主进程   | `pocket-auth.ts` / `pocket-room-api.ts` / `pocket-unread-store.ts` / `pocket-room-registry.ts` / `pocket-room-alert-prefs.ts` / `pocket-unread-marks.ts` / `pocket-unread.ts` / `room-alerts.ts` / `pocket-room-qchat.ts` | 接口请求、未读持久化与广播、频道拓扑与小房间发现、提醒偏好与大房间名补齐、未读计数与水位对齐、调度门面、后台订阅提醒引擎、QChat 长连接 |

## 2. 核心接口（`pocketapi.48.cn`）

| 用途             | 端点                                            | 要点                                                              |
| ---------------- | ----------------------------------------------- | ----------------------------------------------------------------- |
| 口袋关注 ID      | `user/api/v1/friendships/friends/id`            | 仅返回 ID 数组，昵称/头像由本地成员目录与 `officialInfo` 反查     |
| 解析房间频道     | `im/api/v1/im/server/jump`                      | `{ starId, targetType: 1 }` → `{ serverId, channelId }`           |
| 批量最新消息     | `im/api/v1/team/classic/last/message/get`       | 仅作未读探测触发与左列预览（`msgTime` 恒为 0，`unreadCount` 恒空） |
| 消息列表         | `im/api/v1/team/message/list/{homeowner,all}`   | `msgTime` 倒序 + `nextTime` 游标；`homeowner` 混入官方号 `121569667` |
| 精华消息         | `im/api/v1/team/essence/message/list`           | 频道级内容，与消息范围无关；进房时按频道缓存 5 分钟，不随轮询复查 |
| 频道详情与门禁   | `im/api/v1/im/team/room/info`                   | 房主反查、关闭判定（`hasMsgBoard`）、发言权限（`sendText`/`cdTime`）、门禁定性 |
| 暗号校验         | `im/api/v1/team/channel/question/answer/verify` | `{ answer, questionId }` → `success: true` 放行                   |
| Server 频道列表  | `im/api/seine/server/detail`                    | 拉取真实频道名与枚举小房间（主进程 5 分钟缓存）                   |

## 3. 列表加载、排序与临时房间

- **口袋关注缓存**　后台订阅和各窗口通过主进程的 `getFollowedIds()` 共享当前账号的关注名单。成功读取后缓存 5 分钟，过期后下次读取再请求。房间列表和设置页的手动刷新会跳过缓存，并发读取合并为一次请求。关注或取关成功后立即更新名单，先前发出的请求返回时保留这些变更。退出登录、登录失效或切换账号时清空缓存。
- **首灌与复用**：`load()` 先从 `localStorage`（`room-list-snapshot`）首帧水合列表，再并行拉取直播状态与关注名单，通过一次批量 IPC（`pocketGetRoomChannels`）命中主进程持久化频道缓存，最后回填预览并落快照。`KeepAlive` 切回（`onActivated`）时，若成员集合签名未变且在 60s 复用窗口内直接沿用列表；登出或换号时调用 `clearAccountCaches()` 清空账号相关缓存。
- **名单口径**：`口袋关注 ∪ 本地关注 − 本地屏蔽`（主进程与渲染层同源）。关注与屏蔽正交，屏蔽优先；屏蔽名单或本地关注变化时左列就地同步。官方号回退 `officialInfo` 展示，默认消息范围为 `all`。
- **七级排序**（`sortRooms`）：临时房间 → 本地置顶 → 已关闭沉底 → 直播中 → 有未读 → 最新未读时刻降序 → 中文昵称。**只在未读「浮上来」时重排**，读掉未读不立即抽走当前条目。
- **可用性与关闭判定**：
  - 列表过滤只认频道解析是否有效（`im/server/jump` 返回有效频道；`star/server/map/get` 仅用于提前过滤无房间成员，不看语义不明的 `channelStatus`）。
  - 房间关闭后 `jump` 可能退到直播频道（`hasMsgBoard=0`），此时仍留在左列但标为已关闭并沉底；主进程将关闭前的旧留言频道随快照广播，供「按日期查看」读取历史。关闭态按频道分别判定：实时结论按 `channelId` 存，小房间关闭不会污染同一成员大房间的关闭标记。
- **临时房间与深链**：`/rooms?member=<userId>` 命中已关注成员时直接走 `enterRoom(userId, 'query')` 并清掉 query；未关注成员建临时条目（仅存内存、不参与未读），保留 query 维系其生命周期。

## 4. 消息流、轮询与归一化

### 开发模式下的本地统计

登录后可在主进程控制台过滤 `[PERF][room-minute]`。每分钟输出一次，切换账号清空计数。采样只含汇总值，不含消息正文、用户或频道标识，不写文件。采样定时器不会阻止进程退出。生产模式不启动采样。

| 字段 | 统计口径 |
| --- | --- |
| `elapsedMs`、`backgroundOnline` | 实际采样时长、采样结束时在线的后台频道数 |
| `pushFrames`、`pushBodyBytes` | 过滤前收到的 QChat `24/11` 推送数及包体字节数。每分钟推送频率为 `pushFrames × 60000 / elapsedMs` |
| `qchatReceivedBytes` | QChat 数据连接收到的总字节数，含协议应答和推送，不含独立 NIM 连接、HTTP、TCP/IP 头或上行 |
| `backgroundFiltered`、`ownerPreviews` | 仅后台订阅时在查权限前过滤的推送数、通过去重后交给房主预览处理的实时消息数 |
| `reads`、`rateLimited`、`cooldownSkips` | 房间读取接口经过缓存和合并后发起的调用数，按消息、权限、预览、精华、跳转、目录分组。另计收到的 429 和本地冷却拦截数 |
| `unreadWrites`、`unreadBroadcasts` | 未读状态持久化成功次数、全量快照广播次数 |

开发模式默认保留性能采样。在「设置 → 开发 → 调试输出开关 → 房间详细日志」可切换主进程的逐帧日志、频道详情回包与枚举明细，已连接的频道立即生效。开关默认关闭，单独保存在本机开发配置中，主窗口启动时自动同步。主窗口同步前或未保存过开关时，沿用启动环境 `DESKTOP48_ROOM_TRACE=1` 的设置。生产版没有此开关。详细日志可能包含个人资料，请勿直接公开。预览日志省略消息正文，IPC 的发言、引用和房间暗号参数始终脱敏。

订阅参数没有推送频率选项。后台每秒最多启动两次订阅，这个限制只影响建立订阅的速度。

### 消息加载与更新

- **双链路收消息**：
  - **房间布局**　登录与游客视图共用 `RoomWorkspace`。点击顶部的头像或昵称切换房间资料。主栏可用宽度达到 792px 时并排显示可折叠的资料栏，更窄时打开抽屉。两种布局复用同一组资料和相册组件，抽屉覆盖消息时暂停贴底自动已读。多频道在主栏不足 650px 时改用下拉菜单，角标优先显示另一频道的未读数。频道切换仍由 `onViewModeChange` 处理。离开底部后可点击「回到最新」，若有新消息则同一入口显示条数。
  - **失败恢复**　首屏失败时可在原频道和当前消息范围重试。已有会话只重拉消息，未解析到频道时重新解析。小房间门禁卡支持手动复查，仍须服务端确认放行。只读预览重试沿用预览数据源。
  - **历史翻页**　触顶自动加载，列表较短时也能手动加载。失败后保留已有消息和游标，暂停滚动触发的翻页及未读自动补页，用户可在列表顶部重试。主进程返回 HTTP 429 和等待秒数时，重试按钮显示倒计时，到期后由用户主动重试。
  - **实时推送**　进入房间时窗口加入当前账号的 QChat 频道，复用后台已建立或正在建立的订阅。切房只释放窗口引用，后台仍在监听的频道保持连接。聊天列表合并推送、发送回显和 HTTP 补拉结果并去重。新消息和历史页按时间顺序衔接时直接拼接，迟到的消息或重叠的分页按发送时间归位，再进行窗口裁剪。见 [room-message-send.md](./room-message-send.md)。
  - **首屏与历史**　成员房间默认用 HTTP `homeowner`。已关注的大房间切到「全部消息」时，若当前窗口在本次连接上已有普通订阅、五分钟内普通消息接口确认可读且通过房间权限复核，则优先用 QChat `24/16`。每页最多 50 条，上翻带最早时间和排除 ID。连接不可用、访问记录过期、首屏空白或请求超时会回到 HTTP。明确的权限拒绝或账号变更直接终止读取。即使门禁类型是 `unknown`，`room/info` 的业务码 403 或明确的无权限提示也会终止读取。拒绝前已经发出的旧请求不能恢复读取权限。小房间、精华、按日期查看沿用原入口。
  - **HTTP 补漏**　前台每 5 秒检查一次。QChat 首次订阅成功后，需再发起一次 HTTP 补查，成功后才停止定时拉取。断线时继续检查。补查失败从 5 秒起指数退避，429 从 30 秒起，超过 5 秒的等待加入最多 20% 随机延迟，客户端退避上限为 5 分钟。窗口隐藏或离开页面时暂停，恢复可见和重连成功触发的补查也遵守退避。若已有请求在途，等它结束后合并补拉一次。切房或隐藏窗口会取消这次补拉。相同账号、频道和范围的并发首页请求共享一份结果。
  - **权限和限流**　普通消息页明确拒绝访问时退出当前窗口的频道订阅，停止补查并清理该频道各范围的消息与精华缓存。大房间可重新点选，小房间继续走门禁检查。主进程按登录会话和读取接口共享 429 冷却，两个消息范围共用期限。`Retry-After` 支持秒数和 HTTP 日期。日期优先按响应头 `Date` 计算等待时间，缺少有效服务端时间时使用本机时钟。主进程将有效等待时间限制在 5 秒至 1 小时，返回 0 或已过期的日期时冷却 5 秒。缺失或无效时从 30 秒起指数退避至 5 分钟。冷却期间强制刷新同样不发请求。限流和网络故障不累计频道失效次数。
  - **前后台协调**　窗口可以立即取最新页。首订或重连成功后，主进程将新请求与此前的在途请求分开。若窗口先取到本次补查的 `homeowner` 首页，后台可直接用它重算未读、补发符合条件的提醒。首次探测等待批量预览或排队时，也可接收同一轮进房的首页。结果只供该次探测使用。`all`、历史翻页和精华不参与。新推送、再次重连、权限复核、更新的预览时间或换号都会阻止复用旧页。前后台并发查询相同一组 server 的列表预览时也只发一次请求。
- **分页与游标约束**：
  - `append` 轮询与 QChat 推送不直接推进 `historyCursor`，也不判到头；消息窗口裁剪时会归零游标并清 `historyExhausted`。
  - QChat 按回包分页状态判断到底。HTTP 上翻连续 2 次无进展（无新增且游标未前移）才置 `historyExhausted`；游标归 0 时改用最早持有消息的 `msgTime` 兜底探测。
  - 切换 `只看成员 / 全部消息` 走 `reloadMessagesForScope()`，加载前暂停轮询，保留当前频道与精华缓存。加载失败时保持暂停，成功后按可见性和订阅状态恢复轮询。`selectRoom` 复位默认范围（官方号 `all` / 成员 `member`）时用 `suppressScopeReload` 跳过该 watcher：这是换房初始化，不应重拉一页消息，也不应推进 `selectRequestId` 把在途 `openChannel` 打断在末尾 `syncQChatChannel()` 之前（否则官方号与成员互切时 QChat 会停在 `connecting`）。
- **左列预览所有权**：日常更新由主进程 `pocketUnreadBatch.previews` 镜像广播（替代渲染层自有预览轮询）；选中且在大房间视图的未关闭房间归消息轮询即时维护，批量预览不回写。
- **归一化要点（`pocket-room-message.ts`）**：
  - `DELETE` 返回 `null` 过滤；未识别类型降级展示不丢弃；`TEXT` 中不含 `text`/`messageType` 的非空 JSON 字面量原样保留文本（`{}` 返回空串）。
  - `TEXT` 正文里的富文本内嵌对象占位符（U+FFFC，实测 `bodys` 原文就是「￼」）直接剔除；剔空后退回 `[未识别的表情]`（已入占位文案集合，不进复制清单）——对象数据不随报文下发，官方端也只留一个不可见字符。
  - `replyInfo.text` 是本条回复正文，`replyInfo.replyText` 是被引用内容。
  - 翻牌（`FLIPCARD*`）兼容 `flipCard*` / `filpCard*` 拼写，独立渲染为问答卡（不复用引用块）。
  - 网页分享（`SHARE_WEB`）归一为 `share` 卡：`shareInfo.shareTitle` → `[分享] 标题`、`shareDesc` 摘要、`sharePic` 换 `source.48.cn` 封面；`jumpPath` 仅接受 `http(s)` 才写入 `shareUrl`，缺字段时降级只读卡，不再落 `[新消息]` 兜底。
  - 网页分享卡的 `shareUrl` 进复制清单（`key: 'link'`，文案「复制链接」）：hover 快捷条与右键菜单都走 `pocketRoomCopyTargets`，缺链接的只读卡无复制项。
  - 网页分享点击走 `main/window/share-web-window.ts`：`h5.48.cn` 官方 H5 在 Chrome 里缺 App 的 dsbridge token（接口报「token解密失败」），故用独立窗口 + 仅受信任域生效的 preload 注入 `snhAppInfo` / `snhUserInfo`（当前账号 token 只经受信任 sender 的同步 IPC 传入），并补 `ontouchstart` 让 `common_v1.js` 识别为 App WebView；其他外链仍交系统浏览器，切换账号 / 登出会关闭旧分享窗。preload 同时兼容桌面鼠标输入：滚轮/按住拖动优先滚动页面内可滚动容器，没有可滚动容器时合成 touch 事件，供官方 H5 的移动端手势翻页/自定义触摸滚动使用。
  - 表情占位符（`[爱心]`）仅在用户原文处映射为 emoji，不对 `[图片消息]` / `[礼物]` 等业务前缀替换。

## 5. 未读检测与已读水位（主进程唯一真相）

`main/pocket48/pocket-unread.ts` 作为主进程调度门面（对外导出不变），与 `pocket-unread-store.ts`、`pocket-room-registry.ts`、`pocket-room-alert-prefs.ts`、`pocket-unread-marks.ts`、`room-alerts.ts` 构成无环单向分层；全部未读状态持久化至 `userData/pocket48-unread/<accountId>.json`（按账号拆分，原子写；旧版单文件 `pocket48-unread.json` 首次挂载时迁移并删除），变化经 `pocketUnreadBatch` 广播并同步 Dock / 托盘角标。

- **实时计数**　口袋关注与本地关注取并集，剔除屏蔽成员。主进程按账号订阅可读的大房间和已解锁小房间。房主发言按频道、服务端和客户端消息 ID 去重，更新未读和大房间预览，再按提醒设置和窗口焦点决定是否弹窗。房主的网页分享、投票、动态、直播分享和回放分享也更新未读和大房间预览，但不弹出发言通知。小房间正文不进入全局预览。连续发言合并在 300 毫秒内落盘和刷新托盘。
- **目录同步与 HTTP 补漏**　每分钟同步关注和频道目录。登录、重新登录或切换账号后立即同步并恢复订阅，无需等待旧会话的请求返回。启动、断线、权限异常、订阅排队或名额不足时，按需查批量预览和 `homeowner` 消息页。首订成功后合并校对批量预览，预览键未变时可跳过消息页，缺失或变化时补拉消息。已有实时覆盖的频道不再因同一 server 的其他频道触发常规消息拉取。恢复连接后即使预览键未变也会补查。HTTP 消息页按 `readMarks` 重算未读，单频道封顶 `ROOM_MESSAGE_LIMIT`。普通小房间补查每 5 轮一次，首见、已读对齐和重连补漏可提前执行。
- **官方只读公告**　仅对已建立水位的官方只读副频道降频。连续两次命中已探测的预览键后，按每 5 轮一次的节奏检查。同一 server 上其他频道需要补查时复用回包。预览变化、缺失、请求失败或主动读取该频道后恢复常规频率。用户进房直接读最新页。开发日志 `room-unread` 中的 `previewServers` 记录本轮参与预览查询的 server 数，`deferredAnnouncements` 记录本轮因降频跳过的公告频道数。
- **补查限速**　启动或切号后首轮最多检查 60 个频道、并发 6 路，优先处理最近发言的频道。常态每轮最多 12 个频道、并发 3 路。批量重连积压超过 12 个频道时，单轮上限放宽到 60 个，并发仍为 3 路。新发现的频道在每轮末尾使用剩余名额补齐读权限和初始水位，超出名额的频道和首次探测暂时失败的频道在当前会话中排队，即使已有访问记录、没有预览也继续按原预算补查。首次确认可读时，空页以零水位起算，有消息时仅将发现后排队期间的新发言计入未读。若此前明确被拒，首次获准读取时按当前最新消息建立水位。
- **自愈机制**：
  - 未归属频道通过 `room/info` 反查房主或门禁（`healChannelOwners`），并记录已关闭的历史频道。明确的负缓存（「频道不存在」/ 元数据判定非聊天频道）TTL 拉长到 6 小时；归属不唯一的门禁频道仍按 30 分钟重试。
  - 有效大房间每 60 分钟复核归属，每轮最多 2 个。缺少实时覆盖且有未读的频道超过 30 分钟未探测时，再补查消息和归属。归属复核仅处理当轮入选的补查频道，按成员去重，最多 4 路并发。限流或网络故障保留原 `resolvedAt`，按 5、10、20、40、60 分钟退避，遵守更长的接口冷却。到期重试与定期复核共用每轮 2 个名额。预览里未归属的频道和待复核的关闭频道另共用每轮 12 个反查名额，失败项重新排队。
- **水位与竞态护栏**：
  - 水位只在**首见锚定**与 **`markRead`** 对齐时推进；常规检测轮计数不推进水位。
  - `markRead` 返回清零前的旧水位供渲染层画分割线，递增 `markEpoch` 使在途探测回包作废，再按频道清零、广播。目标频道没有未读时不广播，仅当水位或触发锚变化时写盘。实时推送已确认最新发言时直接对齐。进房时，同一窗口可在收到成员首页后 2 秒内确认一次已读。主进程核对账号、频道、未读状态和权限，使用自己从首页提取的水位，不接收渲染层传来的消息 ID。其他手动已读和一键已读不借用进房首页。有未读且无法确认水位时仍拉取最新页。对齐成功后清除该频道的 `seenKeys`，允许下一轮重探相同预览键。失败时加入 `alignPending`，下一轮补齐。
  - 正在看的频道收到发言时，主进程暂存消息 ID 和时间。页面贴底确认后用推送更新水位。离开频道或合并刷新时仍未确认的发言计入未读。单房间和全部已读均优先复用最新推送水位，避免重复请求。
- **页面可见性与桌面端 IM 体验**：
  - 页面可见性定义为 `pageVisible = pageActive && docVisibility === 'visible'`。窗口隐藏或 `KeepAlive` 切去其他页面时一律不标已读；切回可见、贴底且有未读时，截旧水位画「以下是 N 条新消息」分割线再清零（未贴底则等回底再标）。
  - `markRoomReadCapturing` 与 `settleBigRoomEnter` 入口均复核 `selectedUserId` 与 `viewMode`，防止切房/切页签加载中误清未在看频道。
  - 分割线与底部未读胶囊共用 `unreadShownText`（非 `beyond` 报精确条数，`beyond` 补页触顶后统一走 `50+` 封顶）；水位沉出首屏时由 `fillUnreadWindow` 最多补拉 4 页。

## 6. 小房间与门禁

- **发现与缓存**：主进程通过 `seine/server/detail` 枚举同 server 下非大房间频道并试探 `room/info`，被 `question`（暗号）或 `chicken-leg`（赠送鸡腿）门禁拦下即记入 `smallChannels`（按 server 30 分钟节流，频道失效时 `invalidateSmallChannel` 立即作废、下一轮强制重枚举）。已解锁时，若无门禁命中，仅将房主匹配且唯一的额外 `CHAT_CHANNEL` 认作小房间；`channelPocketType=1` 且 `serverType≠2`（排除官方 server 频道）是判据，缺失时回退 `functionType + 唯一性`。共享 server 上缺少频道归属时跳过。**例外**：`serverType=2` 的额外频道若房主本身是官方账号（如袋王的公告频道 `1590786`），允许作为官方账号的第二个频道展示；官方频道的 `hasMsgBoard=0` 表示禁言/只读公告，不按成员小房间判成已关闭。小房间记录同时缓存 `channelPocketType` / `pocketAccessMode` / `hasMsgBoard` / `closed`；`hasMsgBoard=0` 的已关闭小房间跳过常规未读探测与门禁查询，等发现轮复核是否重开。临时房间（未关注成员）由 `refreshSmallChannel` 临时解析一次大房间频道参与本轮枚举，不写入关注频道缓存。
- **门禁定性（`classifyChannelGate`）**：按「暗号信封 → 文案关键字（鸡腿）→ 业务码（2002/2003 贡献/守护）→ `unknown`」顺序判定；门禁拒绝在 `probeChannels` 中不计 `failCount`。
- **界面与解锁**：选中房间后页签栏始终渲染（至少有大房间页签，小房间未发现时也不隐藏）。暗号门禁提供输入框并通过 `question/answer/verify` 校验（解锁态存渲染层内存）；鸡腿与贡献/守护等不可作答门禁只展示服务端原文与说明，不给输入框。页签锁图标覆盖暗号与不可作答门禁两类，关闭的频道在页签上标「已关闭」。
- **解锁确认**：verify 成功不代表 `room/info` 立刻放行，渲染层按 `[0, 750, 2000]ms` 强制重查 `room/info` 门禁；只有门禁真正解除（返回无门禁）才写解锁表并打开小房间，仍未解除则返回失败、保持锁定，提示服务端原文。
- **403 重锁**：消息接口返回「暂无权限访问该频道」（`getRoomMessages` 挂 `ROOM_ACCESS_DENIED` 结构化 code）时，渲染层立刻作废该频道解锁态、清空消息、停止消息轮询并展示 403 提示等待门禁重查；主进程同时失效该频道 `room/info` 短缓存并同步未读探测冷却，避免按普通失败每 5 秒重试。
- **门禁单一真相源**：主进程未读缓存中的 `smallChannels[].gate` 与渲染层缓存双向失效——`inspectRoomChannel`（经 IPC `pocketInspectRoomChannel` 或主进程内部调用）作为单一出口，在每次收到 `room/info` 回包后通过 `setRoomChannelInspectListener` 通知 `syncSmallChannelGate` 写入/清除主进程门禁并持久化；渲染层探测返回 `ok`（即使权限受限）或门禁变化也会清掉本地 `smallGate` / `smallQuestion` 缓存，防止旧缓存把已解锁房间一直挡在门外。
- **门禁自动重查**：不可作答门禁锁定期间，页面可见时每 60 秒、窗口聚焦时立即强制重查 `room/info`（绕过 5 秒缓存）；若门槛解除且当前仍停留在该小房间视图，自动清门禁并加载消息。
- **开发调试只读预览（仅开发模式）**：设置 → 开发 → 「小房间 QChat 只读预览」默认关闭，存储于 `dev-flags` localStorage，生产构建恒不可用（`registerDevRoomQChatHistoryIPC` 由 `isDev` 守卫，`window.__desktop48Dev` 仅 DEV 注入）。开启后**不解除门禁、不跳过门禁查询**：小房间处于任意门禁锁定态（暗号 / 鸡腿 / 贡献 / 守护等）时，渲染层以 `pocketRoomQChatEnter(..., readOnly=true)` 只读订阅频道（复用同一账号 QChat 会话；主进程不向只读订阅投递实时 `24/11` 推送，`assertRoomWriteAllowed` 拒绝该窗口发言/删除/送礼），再经 dev-only IPC `dev:pocket-room-qchat-history` 调主进程 QChat `24/16` 历史接口分页读取（`serverId` + `channelId` 毫秒时间窗，最新在前；「只看成员」本地过滤，最多连翻 4 页凑 12 条）。预览不启动 HTTP 消息轮询，丢弃实时推送与写操作；历史请求自身的 403 等业务失败只回错误、**不会清除登录态**（只有 QChat 建连认证失败才按凭证过期处理）。纯历史会话空闲 60 秒自动回收。鸡腿/贡献/守护等无输入框门禁同样进入只读预览，底部保留原说明层（无输入框）；服务端答题通过（仅暗号门禁）或门槛解除后同一频道订阅切回普通模式（解除写保护），恢复官方 HTTP 首屏、轮询与实时链路；关闭开关立即清空预览、退订只读频道并恢复原门禁界面。
- **门禁快照与频道发现**：门禁与题面按频道作为同一 `GateSnapshot { gate, question, closed, at }` 原子缓存（`shallowReactive`），避免两个缓存 TTL 不同步；`smallGateClosed` 统一处理服务端直接回报已关闭（不再进房/拉消息/订阅）；频道发现带 `smallDiscoveryId` 请求序号，快速重选不会让旧回包覆盖新的频道校正结果；门禁与题面在途请求合并，加载中不允许提前普通进房，确认受限后才清空消息并退订 QChat。
- **订阅归属与写操作权限复核**：`NimQChatClient.confirmedConnection` 把订阅确认绑定到当前连接（重连恢复期间 / 旧连接订阅不算有效）；主进程发送/历史读取只认调用窗口自己的有效订阅（`findSubscription` + `assertCurrent`）；发送与删除消息前均通过 `inspectRoomChannel(channelId, { force: true })` 实时复核 `room/info` 权限（与账号代际）；只读预览订阅继续由 `assertRoomWriteAllowed` 拦截写入。
- **推送权限复核与补拉**　后台独占的频道先过滤无关发言。投递前确认当前连接订阅与 `room/info` 权限，小房间与门禁频道复用 5 秒短缓存、已确认公开大房间放宽至 60 秒并合并在途请求（写操作与门禁重查仍强刷）。明确的门禁拒绝直接丢弃。网络或未知异常只发送不含正文的 `sync-needed` 信号，前后台复核权限成功后再补拉消息。
- **`room/info` 请求复用**：主进程将 `room/info` 收敛为单一可辨识联合入口 `inspectRoomChannel(channelId, { force })`（返回 `ok | gated | missing`），对原始回包做 5 秒短缓存并合并同频道在途请求（权限 / 门禁 / 题面 / 房主反查 / 送礼上下文共用；暗号校验通过、403 重锁与换号时失效），不再另设独立权限缓存。门禁确认、送礼前复核与自动重查传 `force: true` 绕过该缓存，且旧的在途请求不得把新结果覆盖回旧回包。
- **频道元数据统一解析**：`channelInfo` 与 `userChatConfig` 由同一套解析器收口（房主反查与发言权限共用），所有频道统一获得 `channelName` / `ownerId` / `ownerName` / `bgImg` / `userChatConfigBgImg` / `bubbleId` / `channelPocketType` / `pocketAccessMode` / `hasMsgBoard` / `functionType` / `serverType`。`channelName` 作为页签 / 头部频道名在 `server/detail` 缺失时的兜底；`channelPocketType` / `functionType` / `serverType` 同时约束未归属频道自愈，防止小房间或非聊天频道被补成大房间。

### 6.1 `room/info` 回包字段速查

端点：`POST im/api/v1/im/team/room/info`，入参 `{ channelId }`。成功回包外层为 `{ status: 200, success: true, message: "OK", content: {...} }`；失败时 `status` 常见 `2001`（暗号门禁，`message` 内嵌 `{questionId, question}` JSON）、`2002`（鸡腿/贡献类门槛）、`500`（业务异常/房间关闭中/频道不存在）。失败回包通常没有 `content.channelInfo`。

#### `content.channelInfo`（频道属性，大小房间同 server/team/owner）

| 字段 | 实测值 / 含义 | 备注 |
|---|---|---|
| `channelId` / `channelName` | 频道 ID / 名称 | 房间频道主键 |
| `serverId` / `teamId` | 所属 server / 团队 ID | 同一成员的大、小房间相同 |
| `ownerId` / `ownerName` | 房主 userId / 昵称 | 小房间归属判断用 |
| `channelPocketType` | `0` 主房间（大房间）；`1` 小房间/额外频道 | **官方 server 的公告频道也可能为 `1`**（如袋王 `1590786`，同时 `serverType=2`、`hasMsgBoard=0`），不能单独作为小房间判据 |
| `pocketAccessMode` | `0` 默认开放；`1` 口令/暗号访问；`2` 最近赠送过礼物可访问 | 这是频道的访问策略，不代表当前账号被拦；关闭的房间也可能保留原值（如 `7079270` 为 `2`） |
| `hasMsgBoard` | `1` 开放发言/有留言板；`0` 关闭/无留言板 | **确认可作为关闭判据**；大房间关闭后 jump 退到的直播频道也是 `0`。官方公告频道也可能为 `0` |
| `functionType` | 频道功能类型，聊天频道为 `CHAT_CHANNEL` | 已知非聊天：`H5_INFO` / `ANSWER_INFO` / `USER_LIVE`；关闭房间可能退到 `USER_LIVE` |
| `serverType` | 成员 server 为 `1`；官方 server（如袋王）为 `2` | 可辅助排除官方公告频道，避免误认小房间 |
| `channelStatus` | 正常/关闭房间都可能是 `1` | **不可用于判断关闭** |
| `speakLevelLimit` | 发言等级限制（样本中为 `1`） | 含义未完全验证，目前未用于逻辑 |
| `bgImg` | 频道背景图相对路径 | 小房间可能没有该字段 |
| `activitySwitch` | 活动/互动开关（样本中 `false`） | 含义未完全验证 |

#### `content.userFunction`（当前账号在当前频道的权限）

| 字段 | 含义 |
|---|---|
| `sendText` | 能否发文字；房间级禁言/个人禁言/等级限制都被服务端合并进该布尔值 |
| `sendImage` / `sendVideo` / `sendVoice` | 能否发图片/视频/语音 |
| `sendGif` / `sendEmoticon` / `sendForward` | 能否发 GIF / 表情 / 转发 |
| `sendGift` | 能否在当前房间送礼；送礼入口只认明确的 `true` |
| `cdTime` | 房间级发言冷却（秒）；实际冷却取 `max(1.5s, cdTime)` |
| `voiceChat` / `muteVoiceManage` / `channelManage` / `inTeamServer` | 语音/管理/团队相关权限位，当前业务未依赖 |
| `gameCenter` / `gameCenterIcon` | 游戏中心入口配置，空串表示没有 |

#### `content` 顶层其他字段

| 字段 | 含义 |
|---|---|
| `roomRole` | 当前账号在频道的身份；`"0"` = 普通成员（房主/管理可能另有取值） |
| `userChatConfig.bgImg` | 当前用户的聊天区背景；大房间可与 `channelInfo.bgImg` 相同，小房间可为空 |
| `userChatConfig.bubbleId` | 聊天气泡皮肤 ID |
| `monthCardBadge` | 月卡/徽章相关对象，当前样本为空对象 |
| `hasRedEnvelopeSwitch` | 红包功能开关，当前未使用 |
| `followFlag` | 代码注释曾记为“是否关注成员”，但实测已关注成员的回包也可能为 `false`，**不可靠，勿用于关注/权限判断** |

#### 大小房间对比样例

- 大房间 `7095802 反pai动物园`：`channelPocketType=0`、`pocketAccessMode=0`、`hasMsgBoard=1`、有 `bgImg`，`userChatConfig.bgImg` 与频道背景一致。
- 已关闭小房间 `7079270 汗蒸房🧖`：`channelPocketType=1`、`pocketAccessMode=2`、`hasMsgBoard=0`、无 `bgImg`，`userChatConfig.bgImg` 为空。
- 开放小房间 `36377366 门中门`（刘诗彤 server）：`channelPocketType=1`、`pocketAccessMode=0`、`hasMsgBoard=1`。
- 官方公告频道 `1590786 都进来看公告🔥`（袋王）：`channelPocketType=1`、`pocketAccessMode=0`、`hasMsgBoard=0`、`serverType=2`，用于区分“额外频道 ≠ 成员小房间”；官方账号本人（袋王）的该频道按第二个频道展示，`hasMsgBoard=0` 表示禁言而非关闭。

## 7. 页面级交互约束（`Rooms.vue`）

- **按频道暂存草稿**：以 `${userId}:${viewMode}` 为键暂存输入草稿，切房或切大小房间不串房，登出清空；发送前截下 `sendKey` 防止发送在途切房误清目标房间草稿。
- **滚动与长文**：`atBottom` 为钉底开关，仅用户主动上滚时退钉，图片/视频加载撑高后自动补贴底；正文超 10 行用 `max-height` 折叠以保持 `scrollHeight` 测量稳定。
- **KeepAlive 视口还原**：停用会把消息子树搬进离线容器，重新插回文档时浏览器丢弃布局、`scrollTop` 归零（实测不派发 `scroll` 事件）。`onDeactivated` 记下 `savedAtBottom` / `savedScrollTop`（子树已 detach 时退回 `lastSeenScrollTop` 基线），`onActivated` 的 `nextTick` 后还原：贴底则重新钉底并 `markBottomReached()`，否则回到原位置；还原期间 `restoringScroll` 压住可能派发的假滚动，否则会被判成用户上翻（退钉底 → 触顶翻更早历史 → 视口停在最上面 → 新消息只进「N 条新消息」浮标）。
- **翻历史不抢视口**：`onLoadMore` 回包后若平滑回底在途（`smoothRaf !== 0`）直接让位（滚动锚定会自行补偿头部插入）；否则若期间已回底（`atBottom` 为真）则 `scrollToBottom()`，而非按插入增量把视口拽回旧位置。`evaluateListScroll` 在平滑回底在途时也不触发触顶补页。
- **按日期查看**：`RoomDateDialog` 走独立只读轨道，不干扰主消息流、已读水位与轮询。
- **消息行组件与列表更新**：每条气泡由 `components/rooms/RoomMessageRow.vue` 独立渲染（props 浅比较跳过未变化行），页面不再对整列做 `v-memo`；左列预览用 getter 延迟读值，避免单条新消息触发整列 `RoomListItem` 重渲染。到达高亮用独立伪元素只动画 `opacity`，`.msg-item` 开 `contain: layout style`。

## 本地桌面提醒与试用

在已关注成员的房间里点击「提醒」，可分别开启大房间房主发言和个人开播。小房间解锁后，在大房间或小房间的「提醒」面板都能设置「小房间房主发言」。两个页签共用同一个开关。三个开关默认关闭。关闭其中一项只撤销该项通知，不打断其他提醒。仅开发模式提供「发送测试通知」。

同一条本机账号记录下，绑定的大号和小号按各自的口袋用户 ID 独立保存提醒。切换身份会清空未读计数和已读水位，切回来会恢复该身份的提醒。取关只清理当前身份的对应提醒。切换到游客或登录失效时保留设置，主动退出登录或移除账号时删除该条记录下所有身份的设置。

设置 → 内容与可见性 → 消息通知 → 管理，列出当前账号已开启任一提醒的成员。勾选和取消立即生效。取消最后一项后，成员仍留在本次弹窗中，重新打开时才移除。未解锁的小房间不能开启提醒，已保存的提醒可以关闭。开发模式下可在弹窗底部发送本地测试通知，无需登录或添加成员。

- 提醒开关只控制通知。关闭最后一项提醒后，后台仍接收发言并更新未读。当前每个账号最多保留 95 个后台频道，给前台预留 5 个。大小房间各占一个名额，开播共用大房间。已开启提醒的频道优先获得后台订阅名额，满额时可替换未开启提醒的后台频道；均已开启提醒时超出部分仍走 HTTP 补漏，有空位时自动递补。每秒最多启动两次后台订阅，重连先恢复前台。频道被拒后约 5 分钟重试，连续失败最长间隔 30 分钟，被拒期间暂停该频道通知。只读预览和临时房间不参与后台订阅。退出进程后停止接收。
- 小房间要通过当前账号的官方门禁，并成功读取普通消息页。在大房间直接开启时，若本次登录还没确认消息权限，主进程会读取一次普通消息页，不清除小房间未读。重启后利用未读探测的名额重新确认权限。遇到超时或门禁状态未知时，冷却后随小房间检测轮重试。明确上锁的房间等待解锁。后台收到可提醒的新发言时复核门禁，同一频道共用 5 秒短缓存和在途请求。门禁不通过、无权限或复核失败时不弹出。点击小房间通知时重新检查原频道和门禁。如果原频道在拉取首屏时失效，退回大房间。新发现的小房间由用户手动进入。
- 房主发言按频道和消息 ID 去重，按账号、成员和大小房间分别合并。首条标题显示「成员名 · 房间名」，第二条起在末尾显示本轮通知数，如「成员名 · 房间名（3）」。正文只显示时间最新的发言，图片、语音和视频用类型标识。每条都立即更新，沿用系统提示音，不设冷却。开播单独提醒，房间试发单独计数。
- 点击通知进入对应房间。点击、标为已读、关闭提醒或收到系统主动关闭事件时，结束本轮计数。Windows 横幅超时后仍可点击通知中心里的记录，系统清理历史时不一定再次报告关闭。Linux 先关闭旧通知再发送新通知，历史记录及关闭事件取决于桌面环境。
- Windows 通知链接直接携带成员 ID，小房间另带原频道 ID，开播另带场次 ID、开播时间和类型。链接不含登录账号、凭证或消息内容。原生点击、协议唤起和冷启动都从链接解析目标。退出时保留系统历史，系统同时发出原生点击和协议唤起时只跳转一次。
- 大房间名随频道列表和进房权限结果按频道保存。通知缺名时复用频道列表，必要时用房间详情补齐。最多等 1.2 秒，超时先显示「大房间」，五分钟内不重复补查。主窗口获得焦点时，所有房间发言都静默，未读和预览照常更新。切到后台后不补弹前台已收到的消息。开播提醒不受主窗口焦点影响。现有未读检测的消息页可以补充最近两分钟的漏收，历史翻页不会触发提醒。
- 「只看成员」控制页面显示范围。桌面消息提醒单独按房主 ID 和消息类型筛选，其他成员串门、粉丝留言和自己的发言都不提醒。
- 房主的文字、图片、表情图、语音、视频、回复（含礼物回复和语音回复）和翻牌会触发消息提醒。网页分享、投票、动态、直播或回放分享、礼物、红包、活动、系统操作和未识别的自定义类型不触发消息提醒。开播卡片只用于确认直播。
- 开播通知显示「成员名开播了：直播标题」，缺少直播标题时显示「成员名开播了」。个人开播由 `LIVEPUSH`、`LIVE_PUSH` 提供线索，核对在播列表的场次、主播和开播时间。已有的完整刷新也会检查近期新场次。后台按需确认在播列表首页，先复用缓存或正在进行的刷新。受限的线索会合并到下次可用的请求，超过两分钟便丢弃。额外请求最多每分钟一次、滚动一小时六次。切换账号不会重置限额，旧账号的缓存和在途结果不能触发新账号的提醒。没有开播卡片、首页暂未收录或断线过久时可能漏报。
- 点击开播通知时，应用会重新查询在播列表，或复用正在进行的查询。若同一成员已重新开播，打开开播时间最新的个人直播或电台。未找到更新场次、查询失败或等待超过 2 秒时，仍打开通知里的原场次。查询期间切换账号或关闭开播提醒不影响本次打开。
- 播放器用场次 ID 查询详情。仍在播时进入直播间，已转回放或回放生成中时显示结束卡，不自动播放回放，也不连接聊天室。场次已被删除时关闭播放器。
- 试用时先切换「只看成员」和「全部消息」，各上翻两页检查顺序及重复消息。再切到其他页面或最小化，观察下一次真实发言和开播。检查同一事件只提醒一次。点击房间消息应唤起主窗口并定位到对应房间。点击开播通知只打开或聚焦独立播放窗，主窗口保持原来的显示、最小化或托盘隐藏状态。取消提醒或切换账号后应停止旧账号的提醒。
