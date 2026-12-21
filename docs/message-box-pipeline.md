# 消息盒子链路

本文说明「消息」页（口袋 App 的私信会话与聊天记录，含语音 / 视频 / 图片 / 翻牌消息）的架构、跨进程边界、数据流与关键约束。房间留言流是另一套体系，见 [room-message-pipeline.md](./room-message-pipeline.md)；直播弹幕与播放链路见 [live-playback-pipeline.md](./live-playback-pipeline.md)；主号 / 小号切换的账号上下文见 [§7](#7-账号上下文与切号隔离)。

## 1. 架构定位与分层

消息盒子是 `pocketapi.48.cn` 的**私信**体系（`message/api/v1/user/*`），与房间留言（QChat `im/api/v1/team/*`）、直播间弹幕（NIM 聊天室）三套互不相通：消息盒子是 HTTP 拉取、无长连接、无推送。所有请求经主进程发出，token 不出主进程；渲染层只拿归一化后的强类型载荷。

| 层级     | 模块                                                       | 职责                                                         |
| -------- | ---------------------------------------------------------- | ------------------------------------------------------------ |
| 页面层   | `src/renderer/src/pages/Messages.vue`                      | 双栏（会话列表 / 聊天记录）、门口门禁、滚动锚定、账号切换重建 |
| 编排层   | `src/renderer/src/composables/use-pocket-messages.ts`      | 两套独立分页器（会话 / 记录）、选中会话、切号与切会话作废     |
| 媒体组件 | `components/rooms/RoomVoiceBar.vue` / `components/ui/MessageVideo.vue` | 语音条（与房间共用、全局单播）、内联视频播放器       |
| 预加载桥 | `src/preload/ipc-contract.d.ts` / `src/preload/index.ts`   | `PocketConversation` / `PocketDirectMessage` / `PocketMessagePage<T>` 契约 |
| 主进程   | `src/main/pocket48/pocket-message-api.ts`                  | 请求、分页游标、字段归一、媒体识别、长整型 ID 修复            |
| 接线     | `src/main/ipc/register-pocket-ipc.ts`、`pocket-auth.ts`    | IPC handler 与 `pocket-auth` 的 re-export（**新模块导出必须在此补一行**） |

## 2. 核心接口（`pocketapi.48.cn`）

两个端点都由主进程 `postPocket` 发出（Android 客户端伪装头 + `pa` + token）。

| 用途       | 端点                                 | 请求体                        | 响应要点                                                    |
| ---------- | ------------------------------------ | ----------------------------- | ----------------------------------------------------------- |
| 会话列表   | `message/api/v1/user/message/list`   | `{ lastTime, limit: 20 }`     | `content.data[]` 会话数组 + `content.lastTime` 游标          |
| 聊天记录   | `message/api/v1/user/message/info`   | `{ lastTime, limit: 10, targetUserId }` | `content.data[]` 消息数组 + `content.lastTime` 游标 |

- **分页口径**：两个 `limit` 与 Android 一致（会话 20、记录 10，取自 7.1.44 APK 的 `MessageBoxFragModel` / `MsgDetailViewModel`）。`lastTime` 是服务端时间戳游标，首次传 `0`，之后传上一页响应里的 `content.lastTime`；条数不足 `limit` 时主进程将游标归 0（视为到底）。
- **`targetUserId`**：会话对象里的**对端 userId**（私信按人聚合，不按 `conversationId` 拉取），经 `toApiId()` 转成服务端可接受的数字形态；非法值在进入请求前就被拒绝（`/^[1-9]\d*$/`）。
- **响应校验**：`fetchPage` 统一做四件事——`lastTime` 非负整数校验、`content.data` 必须是数组或 `null`（否则 `TypeError('消息列表数据格式异常')`）、信封 `success` 判定（失败取 `message`）、`TOKEN_INVALID_STATUSES` → `throwAuthExpired()`（清凭证并要求重登）。
- **在途换号护栏**：`postPocket` 在发请求前比对 `getToken() === token`（发前一刻换号直接抛错），`fetchPage` 在回包后再比对一次，不一致即抛 `登录状态已变更，请重试`，避免旧账号的响应污染新账号的列表。

## 3. 会话列表（`getConversations`）

`content.data[]` → `PocketConversation`，字段映射与 Android `MsgDialog` 一一对应：

| 桌面字段     | 取值顺序 / 来源                                                        |
| ------------ | ---------------------------------------------------------------------- |
| `id`         | `conversationId` → `user.userId` → `club.clubId`（三者皆缺则丢弃该条） |
| `targetUserId` | `user.userId`（空串表示该会话不能读记录，见「俱乐部会话」）           |
| `name`       | `club.clubName` → `user.nickname` → `user.nickName` → `'未知会话'`      |
| `avatar`     | `club.clubAvatar` → `user.avatar`（渲染层经 `Tools.sourceUrl()` 补全）  |
| `preview`    | 见下「预览嗅探」                                                       |
| `timestamp`  | `newestMessagetime`                                                    |
| `unreadCount`| `noreadNum`（服务端未读数，用于会话行与「消息」页签红点，不参与 Dock 角标） |

- **预览嗅探**：`newestMessage` 可能是纯文本，也可能是序列化后的媒体 JSON。先用 `mediaRecord()` 尝试解析，能被 `messageAudio` / `messageVideo` 识别就替换成 `[语音消息]` / `[视频消息]`，否则保留原文（原文是 JSON 时也照原样展示，不做二次加工）。
- **未读口径**：这里是**单一会话的 `noreadNum`**，由「消息」页签红点 `hasUnreadPocketMessages` 汇总展示（房间页激活时轻量探测），打开会话加载后本地清零该会话未读；与房间未读体系（`pocket-unread.ts` 的 `readMarks` / Dock 角标 / 两步计数）完全隔离——消息盒子不写房间未读状态、不参与 `markRead`。
- **刷新时机**：`onMounted`（先 `refreshPocketAuthState()` 再放行）、`KeepAlive` 的 `onActivated`、账号 key 变化、手动刷新按钮；`onDeactivated` 只作废在途请求（`cancelPending()`）不重拉。**没有定时轮询**——服务端没有可靠的增量通道，靠切页与手动刷新兜底。

## 4. 聊天记录（`getConversationMessages`）

`content.data[]` → `PocketDirectMessage`：

| 桌面字段       | 来源                                                                 |
| -------------- | -------------------------------------------------------------------- |
| `id`           | `messageId`                                                          |
| `senderId`     | `user.userId` → `club.clubId` → `entry.userId`                       |
| `senderName`   | `user.nickName` → `user.nickname` → `club.clubName`                  |
| `senderIsClub` | 有 `club` 且没有 `user` 时为 `true`（俱乐部客服号）                   |
| `text`         | `content.text`（媒体消息清空，见下「正文让位」）                      |
| `image`        | `content.image`，**仅当** `messageType === 'IMAGE'`                   |
| `audio`        | `{ url, duration }`，见 §5                                            |
| `video`        | `{ url, poster? }`，见 §5                                             |
| `timestamp`    | `timestamp`                                                           |

- **对端识别**：`isOutgoing(message)` = 非俱乐部发送者且 `senderId === pocketAuthState.userId`，只有这一条判定决定气泡左右（不靠服务端字段）。
- **排序**：页面层 `[...items].reverse().sort((a, b) => a.timestamp - b.timestamp)`——服务端按时间倒序返回，上翻加载到的更早消息因此能自然插到顶部。
- **上翻锚定**：加载更早消息时先 `watch(history.items, …, { flush: 'sync', once: true })` 在回包后、DOM 更新前记下 `scrollHeight / scrollTop`，`nextTick` 后按 `top + nextHeight - height` 还原，用户等待期间滚到的位置不会被吞掉；会话已切换（`id` 或 `targetUserId` 变化）则直接放弃还原。
- **会话内刷新**：`watch(sessions)` 发现当前 `selected` 在列表里出现新版时只替换 `selected`（同一会话同 `targetUserId` 走「仅替换」分支，不重置记录），从列表拿到的头像 / 名称变化会即时反映到头部。

## 5. 消息类型与媒体归一

### 5.1 类型与载体

| `messageType`      | 桌面处理                                                          |
| ------------------ | ----------------------------------------------------------------- |
| `TEXT` / 其它       | 正文直出；不认识类型不丢弃，仍按文本展示                          |
| `IMAGE`            | `content.image` → `<img>`（`referrerpolicy="no-referrer"`）       |
| `AUDIO`            | 强制按语音解析，不看扩展名                                        |
| `VIDEO`            | 强制按视频解析（`videoInfo.playUrl` 兜底）                        |
| `FLIPCARD_QUESTION`| 翻牌提问：正文按文本，媒体进占位文案                              |
| `FLIPCARD_ANSWER`  | 翻牌回答：**载体由 `content.answerType` 声明**，见 5.2            |

### 5.2 翻牌回答的 `answerType`

Android 私有约定，`BoxQaIncomingMediaMsgVH` 的分支即定义：**1 = 文字、2 = 语音、3 = 视频**。桌面端用常量固化（`FLIP_ANSWER_AUDIO = 2` / `FLIP_ANSWER_VIDEO = 3`）：

```ts
const typedAudio = type === 'AUDIO' || (flipAnswer && answerType === FLIP_ANSWER_AUDIO)
const typedVideo = type === 'VIDEO' || (flipAnswer && answerType === FLIP_ANSWER_VIDEO)
```

- `typed*` 为真时**跳过扩展名启发式**：CDN 会给签名路径、错扩展名甚至无扩展名，一律按服务端声明的载体播放。
- 占位文案：回答按 `answerType` 命名（`[翻牌回答·语音]`），解析不出附件时降级 `[翻牌回答·语音不可播放]`；提问没有这一约定，按解析结果命名 `[翻牌提问·媒体]`。
- 未识别（`answerType > 1` 但素材解析失败）时不丢消息，仍以占位文案留在时间线上。

### 5.3 媒体识别规则（`mediaUrl` / `messageAudio` / `messageVideo`）

- **取址**：先剥掉 `[text](url)` 形态的 markdown 链接，再以 `https://mp4.48.cn` 为默认 base 解析相对路径；封面 base 为 `https://source.48.cn`。带用户名 / 密码的 URL 与不在 `allowed-hosts` 白名单内的 host 一律拒绝（`.48.cn` / `.snh48.com` / `.yunxinsvr.com` 后缀）。
- **语音**（`messageAudio(value, typed)`）：`url` 必填；非 `typed` 时必须同时满足「有 `duration` 或 `size`」且「路径带音频扩展名（aac / m4a / mp3 / wav / ogg / opus / amr / flac）」——这条启发式只服务会话预览与来源不明的正文，已由 5.2 的 `typed` 覆盖。
- **视频**（`messageVideo(value, typed)`）：`url` 依次尝试 `videoUrl` / `url` / `mp4Url` / `playUrl` / `videoPath` / `path`；路径像音频则直接放弃；非 `typed` 时要求 `answerType === 3` 或路径带视频扩展名（mp4 / mov / m4v / webm）；封面依次尝试 `previewImg` / `coverUrl` / `cover` / `poster`。
- **正文让位**：识别出可播放语音、或识别出视频且原始正文就是媒体 JSON 时清空 `text`，避免把 JSON 原文当消息内容展示；两者都没有且原文为空时给 `[消息内容不可预览]`；`AUDIO` / `VIDEO` 解析失败分别给 `[语音消息不可播放]` / `[视频消息不可播放]`。

### 5.4 播放与互斥

- 语音复用 `RoomVoiceBar`：与房间语音共用 `utils/voice-solo.ts` 的单播仲裁——**全局同时只有一条在播**，播新的自动停旧的；组件 `onDeactivated` / `onUnmounted` 释放槽位。
- 视频用 `MessageVideo`：`<video controls playsinline preload="metadata">`，固定 `280px` 宽 / `16:9` / `object-fit: contain`；`src` 变化或页面被 `KeepAlive` 切走即 `pause()`，加载失败回退 `[视频加载失败]`。

## 6. 长整型 ID（精度约束）

`conversationId` / `messageId` / `userId` / `clubId` 在服务端是 64 位整数，早已超过 `Number.MAX_SAFE_INTEGER`；Android 用 `long` 天然无损，JS 侧 `JSON.parse` 会静默截断。

- `postPocket(url, params, token, undefined, reviveMessageId)` 注入 reviver：字段名命中 `messageIdFields`、值是非安全整数、且 `context.source` 的原始字面量是 `^[1-9]\d{0,18}$` 且不超过 `2^63-1` 时，**保留字符串原样**；越界则置空串（宁可丢 ID 也不给错 ID）。
- 于是所有 ID 在契约里都是 `string`，渲染层比较、IPC 传参一律按字符串。
- 服务端把 `noreadNum` / `timestamp` 这类数值字段以字符串返回的情况由 `natural()` 归一（`^\d+$` 才转数字，其余归 0）。

## 7. 账号上下文与切号隔离

消息盒子的全部状态都挂在「当前口袋账号」上，切号必须整体重建：

- **账号 key**：`pocketAccountKey(state)`（`src/common/pocket-accounts.ts`）：有 `accountId` 时为 `` `${accountId}|${loggedIn}|${identity}|${savedAt}` ``，否则为 `` `${loggedIn}|${identity}|${savedAt}` ``，其中 `identity = userId || mobileMasked|nickname`。登录态、身份、凭证保存时刻任一变化即视为换号。
- **页面重建**：`watch(() => pocketAccountKey(pocketAuthState.value), …, { flush: 'sync' })` → `reset()`（清空两套分页器与选中会话）+ 两个滚动容器归零 + 重新拉首屏。`flush: 'sync'` 保证同一 tick 内不会再拿旧账号的响应渲染新账号的界面。
- **分页器作废**：`useMessagePages` 内部持有 `revision`，`reset()` / `cancelPending()` / 切换会话都自增；回包时 `request !== revision` 直接丢弃（既不写数据也不写错误）。同时保证同一时刻只有一个在途请求（`loading` 早退），`retry()` 复用 `requestedCursor` 重放上一次的游标。
- **游标去重**：`seenCursors` 记录已请求过的 `lastTime`，`cursor` 只在「本页非空且新游标没见过」时推进，否则置 0 判定到底——防止服务端重复返回同一游标导致无限「加载更多」。条目按 `id` 去重（`id` 为空的消息不参与去重，保留）。
- **跨账号串写防护**：主进程侧 `pocket-unread.ts` 的 `accountRevision`、关注链路的 `checkFollowAccount()`（`口袋账号已切换，请重试`）与这里的 `revision` 是同一套思路——**异步回包必须证明账号没变，否则丢弃**。

## 8. 页面级交互约束（`Messages.vue`）

- **门禁**：`ready` 之前只展示「正在读取账号…」；未登录展示登录引导 `components/ui/LoginGate.vue`（跳设置页），不发任何请求。
- **双栏布局**：左栏宽 `clamp(240px, 30vw, 300px)`，与房间页左栏同宽、`.side-head` 同结构同内边距，切页时分栏线与左上角图标不跳动。
- **错误分态**：`loading` → 加载提示态；`error` → 错误文案 + 重试（记录消息重试带上「是否已有内容」以决定是否走锚定分支）；空列表 → 占位文案；有游标 → 「加载更多会话 / 加载更早消息」按钮。三态互斥，避免「空列表」与「加载中」同时出现。
- **俱乐部会话**：`targetUserId` 为空（只有 `club`）的会话照常出现在左栏，但右侧只显示「当前无法读取此会话的聊天记录」——私信接口只接受对端 `userId`。
- **时间显示**：会话侧当日 `HH:mm`、跨日 `MM-DD`；气泡侧走 `formatRelativeDate`（相对时间）。
- **未读徽标**：`unreadCount > 99` 显示 `99+`，`aria-label` 报精确条数。

## 9. 明确未实现（与 Android 的边界）

| 能力                                   | 现状                                                              |
| -------------------------------------- | ----------------------------------------------------------------- |
| 发送私信                               | **未实现**，本页纯只读；主进程只有弹幕 / QChat 的 `sendMessage`    |
| 发翻牌提问                             | **已实现**，见 [android-fanpai-submit-rules.md](./android-fanpai-submit-rules.md)；私信发送仍未做 |
| 小号绑定 / 解绑（`bigsmall/add`、`bigsmall/remove`） | 未实现，只支持在已绑定账号间切换（见 [§7](#7-账号上下文与切号隔离)） |
| 通知 / 评论页签                         | 未实现，只做私信会话列表                                          |
| 未读接入 Dock 角标 / 托盘              | 不做，`noreadNum` 仅用于会话行与「消息」页签红点                   |
| 定时轮询 / 实时推送                     | 不做，依赖进页、切页、切号与手动刷新                              |

## 10. 验证与回归点

- 单测在 `test/pocket-messages.test.ts`，覆盖：字段映射、会话预览嗅探、语音 / 视频识别（含 `answerType` 2 / 3 与错扩展名）、长整型 ID 原样保留与越界置空、`targetUserId` 透传、发送者与俱乐部判定、翻牌占位文案。
- 回归时优先跑 `npm run typecheck:node && npm run typecheck:test`（主进程与测试的类型契约）与 `npx vitest run test/pocket-messages.test.ts`。
- 改动本文涉及的端点或字段时，同步检查 `src/common/pocket-api-urls.ts`（地址唯一来源）与 `src/preload/ipc-contract.d.ts`（契约）——三处（主进程 / preload / contract）必须一致。
