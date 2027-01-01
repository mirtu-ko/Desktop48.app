# 房间发送消息（QChat）

本文说明成员房间内「发言 / 回复 / 删除自己消息」与实时推送的协议链路和主进程会话设计。整体房间消息链路见 [room-message-pipeline.md](./room-message-pipeline.md)。

## 1. 架构概览

房间发言没有 HTTP 端点，只走网易云信 **QChat（圈组）** TCP 长连接；删除自己刚发的消息走 HTTP。

| 模块                                      | 职责                                                                 |
| ----------------------------------------- | -------------------------------------------------------------------- |
| `src/main/pocket48/nim-common.ts`         | varint / 属性表编解码 / RC4 / RSA 握手（与 `nim-chatroom.ts` 共用）  |
| `src/main/pocket48/nim-qchat.ts`          | QChat 协议客户端：LBS、NIM 登录、QChat 登录、订阅、收发、重连        |
| `src/main/pocket48/pocket-room-qchat.ts`  | 账号级会话复用、频道引用计数、发言冷却（`cdTime`）、精准投递与回显合成 |
| `src/main/pocket48/room-message-payload.ts` | 构造文本 / 回复报文与 `ext.user` 发言者资料快照                    |
| `src/renderer/src/composables/rooms/use-room-qchat.ts` | 串行同步订阅（`syncQChatChannel`）、发送/删除编排、冷却倒数镜像（由 `use-pocket-rooms.ts` 门面挂载） |
| `src/renderer/src/components/rooms/AuthenticatedRoomsPane.vue` | 输入条、发言阻断提示、按频道草稿暂存、右键回复/删除入口 |

## 2. 会话生命周期与连接策略

- **进房即常驻连接**：进入房间就绪后自动调用 `pocketRoomQChatEnter` 建连并订阅；`KeepAlive` 切去其他页面时保持连接常驻（切回房间页秒发消息、无重连延迟）。
- **消息范围复位不打断进房**：`selectRoom` 会把默认消息范围复位为官方号 `all`、成员 `member`，这一步属于换房初始化，不能触发 `messageScope` watcher 重拉消息；否则 watcher 推进 `selectRequestId` 会让在途 `openChannel` 提前返回，跳过末尾的 `syncQChatChannel()`，表现为官方号与成员互切时 QChat 一直停在 `connecting`。
- **先订新房再退旧房**：同一账号共用一条 QChat 连接（按 `accid` 索引），切换房间时串行执行「先订阅新频道，成功后再退订旧频道」，避免旧频道作为最后一条订阅被退掉时销毁整条连接。
- **退订不阻塞切房**：主进程 `leaveChannel` 对退订请求 fire-and-forget（失败只记 debug）；最后一个订阅退订时立即销毁连接，连接销毁本身即完成退订。渲染层 `leaveQChatChannel` 同样不阻塞串行同步链。
- **并发与投递隔离**：
  - `ChannelState.subscribing` 复用同频道的在途订阅 Promise，防止并发进房提前返回 `ok`。
  - `pushBatch` 对 `kind === 'message'` 只投递给订阅了对应 `(serverId, channelId)` 的窗口；`kind === 'status'` 对同一 `WebContents` 去重后投递。
- **重连与失效清理**：
  - 网络断开后按退避自动重连，重连时轮询切换 `qchatAddresses` 候选地址，断开前通过 `destroySessions()` 释放旧会话引用；重连成功后按内部订阅表自动恢复频道。
  - 订阅请求超时为 2 秒。`code 0` 在同一连接重发一次，渲染层对可恢复的进房失败再尝试一次普通订阅。手动重试也复用账号连接。
  - 恢复期间，单频道拒绝、超时或限流只摘除受影响的订阅并通知对应窗口。后台引用交还限速队列。连接中断和账号认证失败仍由会话层处理。
  - 发送遇到「房间连接已失效 / 房间连接已断开」时，渲染层重新进入当前频道，成功后重发一次。失败时把原因写入 `qchatHint` 并置 `disconnected`。
  - **手动重试与 `forceReconnect`**　保留兼容参数，主进程保护其他窗口、后台频道或已连接租约使用的会话。渲染层用 `qchatAttempt` 防止旧 enter 回包覆盖新状态。重试入口为输入条发送钮旁的独立圆形图标按钮，正常 `connecting` 不显示，仅 `disconnected`、`reconnecting` 或 `connecting` 超过 8 秒时显示，不额外占行避免切房布局跳动。
  - 同房重选会尝试恢复断开的连接。
  - 登出或 token 失效时调用 `resetRoomQChatSessions()` 销毁全部会话；应用退出时调用 `cleanupRoomQChatSessions()`。
- **凭据隔离**：`getImCredentials()` 仅在主进程内部调用，IM token 不出主进程。

## 3. QChat 协议与报文

### 3.1 连接步骤

| 步骤 | 动作                                               | 服务号 / 指令号                 | 说明                                                    |
| ---- | -------------------------------------------------- | ------------------------------- | ------------------------------------------------------- |
| 1    | LBS 取接入地址 `lbs.netease.im/lbs/conf.jsp`       | —                               | 取 `common.link[0]`（不同于聊天室的 `lbs/chat.jsp`）    |
| 2    | NIM 登录                                           | `2` / `2`                       | 终端类型恒 `1`（AOS），客户端身份取自 `client-profile.ts` |
| 3    | 索取 QChat 服务器地址列表                          | `24` / `1`                      | 返回候选地址数组（重连时轮询使用）                      |
| 4    | QChat 登录                                         | `24` / `2`                      | 使用硬编码常量 `IM_APP_KEY` 与 `accid` / `imToken`      |
| 5    | 订阅频道（正式成员优先，业务拒绝回退访客）        | `24`/`15` 或 `25`/`10` → `25`/`9` | 访客先 25/10 进入 server 再 25/9 订阅；心跳 `1`/`2`（15s）；订阅超时 2s 同连接重发一次 |

> **订阅身份（APK 证据，Pocket48 7.1.44）**：`ChannelMsgViewModel` 按 `visitor` 选择 `MessageManger.subscribeChannel`（成员，`QChatSubscribeChannelParam(CHANNEL_MSG, SUB)` → `24/15`）或 `subscribeChannelAsVisitor`（访客，`QChatSubscribeChannelAsVisitorParam` → `25/9`）；进房入口按 `JumpResp.isFriend()` 计算 `visitor`（非好友/未关注为访客，好友为成员）。SDK 报文操作属性：成员 `{1:1, 2:1}`、访客 `{1:6, 2:1}`。官方 server（`serverType=2`）在 QChat 订阅上没有特殊分支。
>
> 本应用按房间关注来源选择首选订阅身份：口袋关注（`followSource` 为 `pocket` / `both`）走成员订阅；本地关注（`local`）与临时房间在服务端不是好友，按官方客户端口径走访客订阅；首选身份被业务拒绝（排除超时 408、限流 429、5xx 和认证致命码 302/422）才回退另一种身份，`followSource` 缺失时保守走成员优先。官方客户端实际按 `room/info` 的 `followFlag` 选边（false → `25/10` + `25/9`）；本应用暂以关注来源近似，即使选错也会在业务拒绝后回退到正确身份。订阅超时（`code 0`）在同一连接重发一次，不当作被拒；断线重连时按上次成功的身份优先恢复。
>
> **订阅回包格式（APK SDK 证据）**：25/9 访客订阅回包为 `varint failedCount + failedCount × 属性表 {1: serverId, 2: channelId}`（`qchat/d/c/df`）；24/15 成员订阅回包先给 `varint unreadCount + unreadCount × 未读属性表`，随后可选 `varint failedCount + failedCount × 失败属性表`（`qchat/d/c/dg`）。失败清单命中当前 `channelId` 视为订阅被拒，按业务拒绝回退另一种身份；不能把回包误当属性表或嵌套长度清单解析。
>
> 官方 App 的访客模式会先发 `25/10 enterAsVisitor`（属性 `{1: "[serverId]"}`，回包是长度前缀 JSON 失败 serverId 数组）再发 `25/9` 订阅频道，退出时发 `25/11 leaveAsVisitor`（报文同 `25/10`）释放游客名额（单账号同时最多进入 10 个访客 server）；Desktop48 同样先进入 server 再访客订阅（同一连接同 server 只进一次，重连后重新进入；退订最后一个访客频道或 `25/9` 失败时立即 `25/11` 退出）。此前只发 `25/9` 时部分 server 会拒绝，导致成员/访客两条路都 403；server 级访客订阅（`25/9`，操作属性 `subType = 7`，见 `qchat/d/b/cy`）官方只在自动恢复场景使用，channel 级流程不需要。
>
> **历史排查记录**：「进入袋王官方频道后订阅很慢，再切回成员也慢」的根因不在 QChat 订阅身份或官方 server，而是官方号默认消息范围 `all` 与成员房 `member` 互切时触发了 `messageScope` watcher，重拉消息并推进 `selectRequestId`，把 `openChannel` 打断在 `syncQChatChannel()` 之前。修复见 `room-message-pipeline.md`。

> 应答匹配必须同时比对 `serial` 与服务号/指令号，避免同 serial 的 `24/11` 推送顶替请求应答。

### 3.2 发送、回显与删除

- **发送（`24/10`）**：
  - 纯文本：`type = 0`，正文放 `body`（属性 10）。
  - 回复：`type = 100`，`body` 留空，`attachment`（属性 11）放 `{ replyInfo: { replyName, replyText, replyMessageId, text }, messageType: 'REPLY' }`；回复目标为礼物消息时改为 `{ giftReplyInfo: { ...replyInfo, giftInfo }, messageType: 'GIFTREPLY' }`。
  - `ext`（属性 12）：包含 `module: 'QCHAT'` 与从 `user/api/v1/user/info/reload` 拉取并缓存的 `user` 资料（不支持伪造他人身份）。
- **三源去重**：ACK 只回 `msgIdClient` / `msgIdServer` / 时刻，主进程用入参合成回显返回；ACK 回显、QChat `24/11` 推送与 HTTP 轮询共用归一化逻辑，按 `msgIdClient` 去重。ACK 回显不受「只看成员」过滤，保证自己发言立即可见。
- **删除自己消息（HTTP）**：`POST im/api/v1/team/msg/delete`（`{ accId, msgIdClient, channelId, msgTime }`），成功后本地立即摘除并保留去重键，防止传播延迟内被轮询写回。

## 4. 权限、冷却与 IPC 契约

- **编辑与提交**　房间就绪且允许发言时，连接中、重连、发送中和冷却期间均可编辑草稿。发送按钮和 Enter 共用提交条件，要求连接正常、发送空闲、冷却结束且正文含非空白字符。Shift + Enter 换行，输入法组词时不拦截 Enter。输入框自动扩展至四行，接近 500 字符时显示计数。回执成功仅清理发送时对应的草稿和回复，失败保留输入。
- **发言阻断（`speakBlock`）**：
  - `unfollowed`：成员仅在本地关注或为临时房间（未在口袋账号关注），底栏提示「请关注后发言」。关注操作统一在「成员资料」中完成。
  - `muted`：`im/team/room/info` 的 `userFunction.sendText === false`（房间级或个人禁言），底栏显示禁言说明。
- **发言冷却与写前复核**：主进程进房时异步预热服务端 `cdTime`（常规房间 10s / 禁言房 30s），实际冷却取 `max(1500ms, cdTime)`；冷却起点在拉取发言资料完成后记录，发送失败即清零冷却。渲染层同步镜像倒数与禁用态。发送只允许发起窗口自己的普通订阅（非只读、当前连接已确认），并在发出前复核 `room/info` 的 `sendText`；删除自己消息前后复核访问权限与登录账号代际，防止等待期间切房/换号/重锁。
- **IPC 通道**（`ipc-contract.d.ts` ↔ `preload/index.ts` ↔ `register-pocket-ipc.ts`）：
  - `pocketRoomQChatEnter(serverId, channelId, forceReconnect?, preferVisitor?, readOnly?)`：`readOnly=true` 用于 dev 只读历史预览（沿用普通订阅的频道进入流程，但主进程不投递实时消息、写操作统一拒绝）
  - `pocketRoomQChatLeave(serverId, channelId)`
  - `pocketSendRoomMessage(serverId, channelId, text, reply?)`
  - `pocketDeleteRoomMessage(channelId, msgIdClient, msgTime)`
  - 推送事件：`pocketRoomBatch`（`status` | `sync-needed` | `message`）：`message` 推送前主进程确认当前连接订阅并复核 `room/info` 权限，明确拒绝丢弃、网络异常改发 `sync-needed` 让渲染层先复核权限再轮询补拉
  - dev-only（仅 `isDev` 注册，preload DEV 桥）：`dev:pocket-room-qchat-history`（校验当前窗口已有只读订阅后按 24/16 读取历史）
- **开发调试只读预览（仅开发模式）**：设置 → 开发 → 「小房间 QChat 只读预览」开启后，任意门禁未通过的小房间（暗号 / 鸡腿 / 贡献等）可在不解除门禁的前提下，以 `readOnly=true` 订阅频道后经 dev-only IPC 调 QChat `24/16` 历史接口分页直读（不启动 HTTP 轮询、不接收实时推送、不走 HTTP 消息接口）。主进程在 `pocketSendRoomMessage` / `pocketDeleteRoomMessage` / `pocketSendRoomGift` 入口以 `assertRoomWriteAllowed` 按窗口校验只读订阅者并拒绝写操作；历史请求业务错误（含 403）只回失败，不清登录态，仅 QChat 建连认证失败才按凭证过期处理。服务端答题通过后同一频道订阅切回普通模式并恢复官方链路；关闭开关立即清空预览并退订只读频道。生产构建不注册该 dev 通道，开关恒不可用。

## 5. 关键常量与端点速查

| 项           | 值                                                                 |
| ------------ | ------------------------------------------------------------------ |
| `IM_APP_KEY` | `632feff1f4c838541ab75195d1ceb3fa`                                 |
| IM 凭据      | `POST im/api/v1/im/userinfo`                                       |
| 发言者资料   | `POST user/api/v1/user/info/reload`（`{ from: 'appstart' }`）      |
| 房间权限     | `POST im/api/v1/im/team/room/info`（`userFunction.sendText`/`cdTime`） |
| 删除消息     | `POST im/api/v1/team/msg/delete`                                   |
| LBS（QChat） | `https://lbs.netease.im/lbs/conf.jsp`                              |
