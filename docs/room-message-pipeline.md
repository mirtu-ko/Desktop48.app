# 房间消息链路

本文说明「房间」页的核心架构、跨进程边界、数据流与关键约束。与之并行的直播播放链路见 [live-playback-pipeline.md](./live-playback-pipeline.md)，私信「消息」页见 [message-box-pipeline.md](./message-box-pipeline.md)，房间发言与 QChat 协议细节见 [room-message-send.md](./room-message-send.md)。

## 1. 架构定位与分层

房间消息是口袋 App「房间」tab 的成员留言流，与浮窗播放器里的「直播间弹幕」是两套独立体系（QChat / HTTP vs NIM 聊天室）。所有口袋接口经主进程发出，token 不出主进程：

| 层级     | 模块                                                                 | 职责                                                    |
| -------- | -------------------------------------------------------------------- | ------------------------------------------------------- |
| 页面层   | `src/renderer/src/pages/Rooms.vue` / `components/rooms/{AuthenticatedRoomsPane,GuestRoomsPane,RoomSmallGateCard,RoomDialogMessageList}.vue` | 按登录态分流挂载、置顶/菜单共享壳、双栏展示、门禁卡片与弹层共用列表 |
| 视口交互 | `src/renderer/src/composables/rooms/{use-room-viewport-scroll,use-room-unread-divider,use-room-long-text,use-room-arrivals}.ts` | 滚动钉底与 KeepAlive 视口还原、未读分割线补页、长文折叠与到达高亮 |
| 编排层   | `src/renderer/src/composables/use-pocket-rooms.ts` / `composables/rooms/{types,use-room-directory,use-small-room-gate,use-room-message-session,use-room-qchat}.ts` | 薄门面组装名单排序、小房间门禁、一等 `ChannelSession` 分页轮询与 QChat 订阅 |
| 协议归一 | `src/renderer/src/utils/pocket-room-message.ts`                      | HTTP 与 QChat 消息统一归一为 `PocketRoomMessageView`    |
| 预加载桥 | `src/preload/ipc-contract.d.ts` / `src/preload/index.ts`             | 强类型 IPC 契约（与 `register-pocket-ipc.ts` 三处同步） |
| 主进程   | `pocket-auth.ts` / `pocket-room-api.ts` / `pocket-unread-store.ts` / `pocket-room-registry.ts` / `pocket-unread.ts` / `pocket-room-qchat.ts` | 接口请求、未读持久化与广播、频道拓扑与小房间发现、未读水位引擎、QChat 长连接 |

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

- **首灌与复用**：`load()` 先从 `localStorage`（`room-list-snapshot`）首帧水合列表，再并行拉取直播状态与关注名单，通过一次批量 IPC（`pocketGetRoomChannels`）命中主进程持久化频道缓存，最后回填预览并落快照。`KeepAlive` 切回（`onActivated`）时，若成员集合签名未变且在 60s 复用窗口内直接沿用列表；登出或换号时调用 `clearAccountCaches()` 清空账号相关缓存。
- **名单口径**：`口袋关注 ∪ 本地关注 − 本地屏蔽`（主进程与渲染层同源）。关注与屏蔽正交，屏蔽优先；屏蔽名单或本地关注变化时左列就地同步。官方号回退 `officialInfo` 展示，默认消息范围为 `all`。
- **七级排序**（`sortRooms`）：临时房间 → 本地置顶 → 已关闭沉底 → 直播中 → 有未读 → 最新未读时刻降序 → 中文昵称。**只在未读「浮上来」时重排**，读掉未读不立即抽走当前条目。
- **可用性与关闭判定**：
  - 列表过滤只认频道解析是否有效（`im/server/jump` 返回有效频道；`star/server/map/get` 仅用于提前过滤无房间成员，不看语义不明的 `channelStatus`）。
  - 房间关闭后 `jump` 可能退到直播频道（`hasMsgBoard=0`），此时仍留在左列但标为已关闭并沉底；主进程将关闭前的旧留言频道随快照广播，供「按日期查看」读取历史。关闭态按频道分别判定：实时结论按 `channelId` 存，小房间关闭不会污染同一成员大房间的关闭标记。
- **临时房间与深链**：`/rooms?member=<userId>` 命中已关注成员时直接走 `enterRoom(userId, 'query')` 并清掉 query；未关注成员建临时条目（仅存内存、不参与未读），保留 query 维系其生命周期。

## 4. 消息流、轮询与归一化

- **双链路收消息**：
  - **实时推送（主路径）**：进房即自动订阅 QChat（见 [room-message-send.md](./room-message-send.md)），推送 `24/11`、发送 ACK 与 HTTP 轮询按 `msgIdClient` 三源去重。
  - **HTTP 轮询（兜底）**：`fetchRoomPage` 统一首屏 `replace`、上翻 `prepend`、增量 `append`。QChat 健康时自动降频到 **30s**，断线切回 **5s**；`KeepAlive` 切去其他页面时暂停定时器并拦截后台推送，切回 `onActivated` 时通过 `pollRoomMessages(true)` 绕过 30s 节流立即补拉；窗口隐藏同样暂停轮询，恢复可见立即补拉。QChat 从断开/重连恢复 `connected` 时也立即补拉一次。
- **分页与游标约束**：
  - `append` 轮询与 QChat 推送不直接推进 `historyCursor`，也不判到头；消息窗口裁剪时会归零游标并清 `historyExhausted`。
  - 上翻连续 2 次无进展（无新增且游标未前移）才置 `historyExhausted`；游标归 0 时改用最早持有消息的 `msgTime` 兜底探测。
  - 切换 `只看房主 / 全部消息` 走 `reloadMessagesForScope()`，只复位消息流，保留当前频道与精华缓存。`selectRoom` 复位默认范围（官方号 `all` / 成员 `member`）时用 `suppressScopeReload` 跳过该 watcher：这是换房初始化，不应重拉一页消息，也不应推进 `selectRequestId` 把在途 `openChannel` 打断在末尾 `syncQChatChannel()` 之前（否则官方号与成员互切时 QChat 会停在 `connecting`）。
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

`main/pocket48/pocket-unread.ts` 持有全部未读状态并持久化至 `userData/pocket48-unread/<accountId>.json`（按账号拆分，原子写；旧版单文件 `pocket48-unread.json` 首次挂载时迁移并删除），变化经 `pocketUnreadBatch` 广播并同步 Dock / 托盘角标。

- **两步计数（60s 一轮）**：先用批量预览接口比对 `seenKeys` 判「哪些频道有新消息」，再对触发的频道拉一页 `homeowner` 消息（剔除官方号 `121569667`），数出比 `readMarks` 水位更新的条数（单频道封顶 `ROOM_MESSAGE_LIMIT`）。触发频道中大房间不降频（每轮按名额探测），小房间每 5 轮才探测一次（首见锚定与 `alignPending` 不降频）；常态轮最多探测 12 个频道，按上次探测时刻轮转。
- **首轮放宽**：`lastProbeAt` 只在进程内，重启后全空、轮转没有依据，按常态名额排队会让最慢的房间等上几分钟（关注 60 人约 5 轮）。故本进程首轮（`probeRound === 0`，切号后同样从 0 起算）名额放宽到 60 个、并发 6 路，并按预览 `msgTime` 从新到旧排，先点亮房间列表最上面那几行；首轮末尾还会补探本轮才被 `healChannelOwners` / `discoverSmallChannels` 发现的频道（小房间通常没有预览条目，否则要等下一轮）。第二轮起回到 12 个 / 3 路、60s 一轮不变。
- **自愈机制**：
  - 未归属频道通过 `room/info` 反查房主或门禁（`healChannelOwners`），并记录已关闭的历史频道。明确的负缓存（「频道不存在」/ 元数据判定非聊天频道）TTL 拉长到 6 小时；归属不唯一的门禁频道仍按 30 分钟重试。
  - 有效大房间按 60 分钟 TTL 定期复核归属（每轮最多 2 个）；有未读且超 30 分钟未探测的大房间强制补探并校对归属（小房间仍按 5 轮节拍）。
- **水位与竞态护栏**：
  - 水位只在**首见锚定**与 **`markRead`** 对齐时推进；常规检测轮计数不推进水位。
  - `markRead(userId, target)` 返回清零前的旧水位（供渲染层画分割线），先递增 `markEpoch` 使在途 `probeChannels` 回包作废，再按频道清零、广播；若有未读再拉一页列表对齐水位并失效该频道 `seenKeys`（下一轮允许重探相同预览键的新消息；对齐失败入 `alignPending` 下轮补齐）。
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
- **开发调试只读预览（仅开发模式）**：设置 → 开发 → 「小房间 QChat 只读预览」默认关闭，存储于 `dev-flags` localStorage，生产构建恒不可用（`registerDevRoomQChatHistoryIPC` 由 `isDev` 守卫，`window.__desktop48Dev` 仅 DEV 注入）。开启后**不解除门禁、不跳过门禁查询**：小房间处于任意门禁锁定态（暗号 / 鸡腿 / 贡献 / 守护等）时，渲染层以 `pocketRoomQChatEnter(..., readOnly=true)` 只读订阅频道（复用同一账号 QChat 会话；主进程不向只读订阅投递实时 `24/11` 推送，`assertRoomWriteAllowed` 拒绝该窗口发言/删除/送礼），再经 dev-only IPC `dev:pocket-room-qchat-history` 调主进程 QChat `24/16` 历史接口分页读取（`serverId` + `channelId` 毫秒时间窗，最新在前；「只看房主」本地过滤，最多连翻 4 页凑 12 条）。预览不启动 HTTP 消息轮询，丢弃实时推送与写操作；历史请求自身的 403 等业务失败只回错误、**不会清除登录态**（只有 QChat 建连认证失败才按凭证过期处理）。纯历史会话空闲 60 秒自动回收。鸡腿/贡献/守护等无输入框门禁同样进入只读预览，底部保留原说明层（无输入框）；服务端答题通过（仅暗号门禁）或门槛解除后同一频道订阅切回普通模式（解除写保护），恢复官方 HTTP 首屏、轮询与实时链路；关闭开关立即清空预览、退订只读频道并恢复原门禁界面。
- **门禁快照与频道发现**：门禁与题面按频道作为同一 `GateSnapshot { gate, question, closed, at }` 原子缓存（`shallowReactive`），避免两个缓存 TTL 不同步；`smallGateClosed` 统一处理服务端直接回报已关闭（不再进房/拉消息/订阅）；频道发现带 `smallDiscoveryId` 请求序号，快速重选不会让旧回包覆盖新的频道校正结果；门禁与题面在途请求合并，加载中不允许提前普通进房，确认受限后才清空消息并退订 QChat。
- **订阅归属与写操作权限复核**：`NimQChatClient.confirmedConnection` 把订阅确认绑定到当前连接（重连恢复期间 / 旧连接订阅不算有效）；主进程发送/历史读取只认调用窗口自己的有效订阅（`findSubscription` + `assertCurrent`）；发送与删除消息前均通过 `inspectRoomChannel(channelId, { force: true })` 实时复核 `room/info` 权限（与账号代际）；只读预览订阅继续由 `assertRoomWriteAllowed` 拦截写入。
- **推送权限复核与补拉**：收到 `24/11` 推送先确认当前连接订阅与 `room/info` 权限（复用 5 秒短缓存与在途合并，避免高活跃房间打爆接口）；明确门禁拒绝直接丢弃，网络/未知异常发送 `sync-needed`（不携带消息内容），渲染层标记 `roomSyncPending` 并在下一轮轮询先复核权限再 HTTP 补拉（回到 30s 最坏 5s 重试节奏）。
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
