# 播放链路

本文说明直播、录播（回放）与公演播放的核心架构、跨进程边界、状态流转与关键约束。与之并行的房间消息链路见 [room-message-pipeline.md](./room-message-pipeline.md)。

## 1. 架构定位与分层

48 官方直播源为 `rtmp://`，浏览器内核无法直播，需由主进程 spawn FFmpeg 转封装为本地 HTTP-FLV；录播（VOD）为 `http(s)` 的 `.m3u8` / `.mp4`，渲染层直连播放，不经过 FFmpeg。

| 层级       | 模块                                                                 | 职责                                                       |
| ---------- | -------------------------------------------------------------------- | ---------------------------------------------------------- |
| 入口与汇聚 | `Shows.vue` / `Lives.vue` / `Playbacks.vue` → `stores/float-players` | 载荷归一、开播前唯一 FFmpeg 守卫（`checkLiveReady`）       |
| 浮窗与公告 | `FloatWindowApp.vue` / `FloatAnnouncementPopover.vue`                | 独立播放窗壳、置顶/复制地址、标题栏直播公告胶囊与锚定浮层  |
| 播放器编排 | `LivePlayer.vue` / `PlaybackPlayer.vue` 及 `composables/live/*`      | 详情拉取、实例、恢复/禁言编排、榜与结束态子组件、弹幕快捷键 |
| 预加载桥   | `src/preload/index.ts` / `src/preload/ipc-contract.d.ts`             | 将主进程能力暴露为 `window.mainAPI.*`                      |
| 主进程转流 | `main/stream.ts` / `main/http-server.ts` / `main/ffmpeg/graceful-stop` | 会话登记、延迟 spawn FFmpeg、本机回环 HTTP-FLV、优雅退出   |
| 主进程窗口 | `main/window/float-window.ts` / `common/float-window.ts`             | 独立播放窗去重、载荷回取、自适应尺寸定形与生命周期         |
| 主进程请求 | `main/bilibili/api-client.ts` / `main/net/allowed-hosts.ts`          | B 站 API 白名单校验、统一请求头、超时与风控状态码识别      |
| 主进程弹幕 | `main/ipc/subscriber-batch-hub.ts` 及双源会话模块                    | 双源长连接会话管理、订阅者生命周期与 150ms 攒批下发        |

主进程边界：`main/stream.ts` 只导出纯业务函数，由 `main/ipc/register-stream-ipc.ts` 经 `handleTraced` 统一接线；任何交给 FFmpeg 的地址都必须先过 `main/net/allowed-hosts.ts` 白名单（48 源走 `isAllowedStreamUrl`，B 站源走 `isAllowedBilibiliMediaUrl`）。

## 2. 直播播放主链路与转流保障

```
列表页点击 → stores/float-players.openLive (checkLiveReady 校验 FFmpeg)
  ──IPC──▶ [main/window/float-window.ts] 按 kind:liveId 去重，打开独立播放窗 (#/float?kind&liveId)
  ▼
[LivePlayer.vue] floatPlayerGetPayload 回取全量载荷 → use-live-session.getLiveOne()
  ├─ fetchLiveDetail()：open 源 pickPreferredStream(playStreams) / user 源单档 rtmp
  └─ createLiveStream(rtmpUrl, liveId)
       ──IPC──▶ [main/stream.ts] 白名单校验后等本地服务 bind 就绪，仅登记 { liveId → rtmpUrl }（同 liveId 换新地址时顺手停掉旧进程）
       ◀── http://127.0.0.1:<port>/live/<id>.flv
  ▼ （写入 localPlaybackUrl，经 buildPlaybackUrl 附 ?t=&r=，watch immediate 驱动挂载）
[use-live-player.ts] mpegts.js GET 本地地址
  ──HTTP──▶ [main/http-server.ts] Origin 校验 → 此刻才 spawn FFmpeg (-c:v copy；48 源音频重编码 aac，B 站源 copy -f flv pipe:1) → stdout.pipe(res)
  ▼
mpegts 解析 FLV → MSE → <video> oncanplay → 解除 loading
```

- **48 源音频必须重编码**：48 官方 RTMP（Zego 推流）的 AAC 音轨缺少 AudioSpecificConfig，`-c:a copy` 会让 FFmpeg 写出只有 `af 00` 的空 AAC 序列头，mpegts.js 报 `Flv: Invalid AAC packet, missing AACPacketType or/and Data!` 且不派发音轨元数据（无声）。故 48 源转流用 `-c:v copy -c:a aac -b:a 64k` 由编码器补齐合法 ASC；B 站 HTTP-FLV 的 ASC 完整，保持 `-c:a copy` 不浪费转码开销。录制任务（仅 48 源）同理在通用 `-c copy` 后覆盖 `-c:a aac -b:a 64k`，否则录出的 FLV 同样没有音轨配置。
- **B 站源分支**：公演可配置 B 站优先，关注直播直接以 `source='bilibili'` 建流；主进程 `handleCreateBilibiliLiveStream` 解析 B 站 playurl 并登记 HTTP-FLV 会话（`kind: 'bilibili'`），FFmpeg 加 UA/Referer 拉流，未出首帧即失败时按候选轮换：先轮换多个 FLV CDN，再兜底尝试 HLS(ts/avc)（实测 B 站 FLV 路径偶发 404 期间 HLS 仍可用，FFmpeg 转封装成 FLV 对播放器透明）。全部候选失败且非主动停止时清理该房间 playurl 缓存，下一次重试重新解析新鲜地址。
- **延迟启动与首帧发头**：`handleCreateLiveStream` 不启动 FFmpeg，播放器真正发起 HTTP GET 时才 spawn（避免建窗即关留孤儿进程；同地址复用会话）。`http-server.ts` 延迟到收到 `ffmpeg.stdout` 首块流数据时再发 `200 video/x-flv` 头：未出首帧即退出/超时返回 `502`/`504`（读错误返回 `500`），已发 200 后异常退出一律空 `res.end('')`，不向二进制流追加纯文本污染 FLV。
- **Linux FFmpeg 回落**：`resolveFfmpegEnvironment` 按「显式目录 → 系统 `ffmpeg`（`findSystemFfmpeg`）」优先级查找。`ffmpeg-static` 的 Linux 静态链接产物无动态加载器，解析域名会 `EAI_SYSTEM`/SIGSEGV（`-version` 冒烟测不出来），故 deb 包声明 `depends: ffmpeg` 兜底。
- **本地服务端口与绑定策略**：只绑 `127.0.0.1`（不触发 macOS 应用防火墙/本地网络授权弹窗）。候选端口 `39300-39303`（IANA 未分配段，避开 8080 这类被容器/内网穿透占坑的注册端口与 macOS AirPlay 的 5000/7000）→ 最后退 `0`（系统分配临时端口）。`EADDRINUSE`/`EACCES`/`EADDRNOTAVAIL` 换下一个候选；`EPERM`（macOS 沙盒缺 `network.server`）/`EMFILE`/`ENFILE`/`EINVAL` 立即终止，换端口无用。端口对渲染层透明：`handleCreateLiveStream` 开头 `await getLocalStreamReady()` 拿到实际端口再拼 URL，绑定失败时错误原文直达渲染层（并附 win32 保留端口段的排查提示）；首轮失败不判死，下次开播惰性重试，无需冷却与定时器。
- **双向资源回收**：渲染层 `onUnmounted` 销毁播放器并停会话；HTTP `close`/`finish`/`aborted` 直接 `SIGKILL` 对应进程；`handleStopLiveStream` 优雅写 `'q'` → 2s 未退调 `forceKill`（`SIGTERM` 后 1s 超时升级 `SIGKILL`）；主窗口关闭或 `before-quit` 调 `cleanupStreamSessions()` 清空全部会话。
- **两类地址区分**：`LiveDetail.playStreamPath` 是接口契约字段（官方 `rtmp://` 输入），不可更名；`localPlaybackUrl` 是内部状态（本地 `http://127.0.0.1:...` 输出）。

## 3. 独立播放窗与数据形态

| 关注点   | 关键实现与约束                                                                                                                 |
| -------- | ------------------------------------------------------------------------------------------------------------------------------ |
| 窗口与载荷 | `frame:false` + `alwaysOnTop` + `backgroundThrottling:false`（防失焦节流弹幕/轮询）；hash 只带 `kind`+`liveId`，全量载荷由主进程持有以支持 reload 自愈 |
| 尺寸定形 | `computeInitialWindowSize` 按所在显示器 `workArea` 连续插值计算初始尺寸；公演（`source === 'open'`）与 B 站直播（`source === 'bilibili'`）建窗即按 16:9 横屏初始化，个人直播/回放默认 9:16 兜底，电台（`liveType === 2`，无视频轨、永不上报 aspect）按 7:10 并缩放到 80%；首次 `@aspect` 无条件定形，落定后才尊重用户缩放（`decideAutoFit`） |
| 平台与控制 | 窗口控制一律按 `BrowserWindow.fromWebContents(event.sender)` 定位；Linux 下 `closeAllFloatWindows()` 走 `destroy()` 不触发 `unload`，须在主窗口 `closed` 调 `cleanupStreamSessions()` |
| 详情归一化 | `fetchLiveDetail` 将公演多档 `playStreams` 与个人单档归一为 `LiveDetail`；在线人数首帧来自详情，个人直播登录用户走口袋云信 `LIVEUPDATE`，未登录游客每 90s 轮询详情补拉 |

## 4. 播放器编排、故障恢复与结束态

`LivePlayer.vue` 组合多个核心 composable 与展示子组件（`LiveRankPanel.vue` / `LiveEndOverlay.vue` / `PlayerPopupSelect.vue`）：

| composable                          | 负责                                                            | 不负责                             |
| ----------------------------------- | --------------------------------------------------------------- | ---------------------------------- |
| `use-live-session`                  | 拉详情、补拉聊天室 ID、开/停转流会话、界面状态同步              | 播放器实例、重试节奏、弹幕订阅     |
| `use-live-player`                   | mpegts 实例创建/销毁、媒体元素复位                              | 地址来源、错误处理策略             |
| `composables/live/use-live-recovery` | 重试节奏、15s 看门狗、风控倒计时、换流合并与重试耗尽下播复核    | 播放器实例创建、UI 渲染            |
| `composables/live/use-live-danmaku-compose` | 弹幕输入草稿、禁言检测、`DISABLE_SPEAK` 竞态隔离与发送节流 | 弹幕订阅、气泡层渲染               |
| `use-stream-retry`                  | 重试节奏（默认 2s × 3，决策走纯函数 `nextRetryAttempt`）        | 具体恢复逻辑（由 `attempt` 注入）  |
| `use-video-rotation`                | 旋转 / 容器全屏 / 播放暂停 / 音量                               | 地址、重试                         |
| `use-sleep-blocker`                 | 播放期间阻止系统休眠                                            | 播放行为                           |
| `use-media-download`                | 录制发起（仅 48 源原始 RTMP 直存，不经本地转封装；B 站源禁用）  | 页面播放链路                       |
| `use-live-danmaku`                  | 双源弹幕订阅、正序常驻缓冲（含 3000 条本场历史）、裁剪门控与自发回推认领 | 播放行为、滚动交互、视图渲染       |
| `composables/live/use-live-danmaku-scroll` | 弹幕收起态滚动状态机（6–7 行定高配合、10s 无操作自动回底、未读统计与自发回底） | 弹幕订阅、播放器实例               |
| `use-danmaku-expanded-window`       | 直播与录播共用展开检索面板的窗口渲染、搜索、直播贴底未读与录播播放头锚定 | 弹幕订阅、播放器实例               |
| `use-danmaku-layer`                 | 弹幕层锚定（画面内 / 左侧黑边）、字号与宽度上限计算             | 弹幕内容与生命周期                 |
| `composables/live/use-live-companion-feeds` | 直播页伴随公演排期缓存与 B 站关注直播预览（空态与少直播共用） | 页面布局、列表主请求               |

### 关键约束与状态流转

- **响应式与复位**：composable 参数统一传 getter（防 props 固化）；播放器重建统一由 `watch(localPlaybackUrl, { immediate: true })` 驱动；`resetMediaElement` 清空 `onerror`/`oncanplay`/`onloadedmetadata`/`onended` 防止旧句柄串场；`requestId` 拦截过期详情回包，`streamRestartToken` 拼入 `?r=` 防止 mpegts 复用缓存。
- **断流与静默故障**：
  - 主播连麦换签名时旧流结束不触发 mpegts `ERROR`（也不能用 `LOADING_COMPLETE`，worker 模式下会被丢弃），统一由媒体元素 `onended` 按网络错上抛进 `retry.schedule()`，并在 `oncanplay` 清零连续失败计数。
  - `main/stream-idle-guard.ts` 监控 `ffmpeg.stdout`，10s 无数据即结束响应（未发头回 `504`，已发头空结束触发 `ended`），把本机断网/推流静默挂死转入既有重试链。
  - **播放期冻结守卫**（`use-live-player.ts`）：`stream-idle-guard` 只认「零字节」，数据以低于码率的速率细水长流时画面冻在最后一帧且无人报错。渲染层 canplay 后每 1s 采样播放位置（`readPlaybackProgress`），从位置最后一次前进的那一拍起连续 6s 不推进（`isPlaybackStarving`，判据是 `currentTime` 而非 `readyState`/前向缓冲——追帧与 seek 会让缓冲假性见底但位置仍在动）即按网络错误上抛进 `retry.schedule()`；6s 在正常抖动区间之上、10s 零字节守卫之下，先接管「变慢」类故障。起播超时仍归 15s stall 看门狗（守卫只在 canplay 后武装，慢起播不抢重试预算）；上报后守卫即自停，重建/销毁随实例自动注销。
  - 所有失败出口收敛至 `loadFailureKind`（`stream | detail | offline`）与 `markLoadFailed()`，离线直接短路详情与列表请求，`online` 事件自动触发 `retryAfterStall()`；`request()` 对随机 `{status:1017}` 与网络异常默认重试 3 次，业务结论不重试。
- **下播结束态 vs 下架删除**：
  - `enterLiveEnded`（下播结束卡，不关窗）的入口：`CLOSELIVE` 推送、详情/换流（`handleLiveRestream`）判 `review=true` / VOD 地址 /「回放生成中」、重试耗尽后复核已无本场（user 源查进行中列表，open 源查公演列表）。进入后停流停计时停弹幕、广播 `live-unavailable` 刷新列表，并拉 `POST live/api/v1/live/result` 展示复盘（必须带登录 token，`liveTime`/`totalMoney`/`liveId` 按字符串宽松解析；拉不到降级简版卡）。
  - `closeUnavailableLive`（详情或换流明确报 `10049 已被删除`）为错误态，停流并立即关窗。
- **交互与空态细节**：
  - 快捷键共用 `useMediaShortcuts`，直播不接 `←/→`，电台模式仅禁用旋转快捷键、保留 `↑/↓` 调音量。
  - 房间消息隐藏时点「发送弹幕」会同步开启消息层并聚焦输入条。
  - 直播列表空态 `use-live-idle` 每 30s 推进 `clock` 刷新「已等待 N 分钟」，并同步 `useLiveStatusStore.lastFetchedAt` 更新「上次检查」时间。

## 5. 弹幕链路

双源按直播类型分流，由 `use-live-danmaku` 统一投放至气泡层，几何布局由纯函数 `computeDanmakuLayout` 负责：

| 直播类型                    | 数据源         | 会话锚点                              | 主进程模块                         |
| --------------------------- | -------------- | ------------------------------------- | ---------------------------------- |
| 公演（`source='open'`）     | B 站只读弹幕   | `bilibiliHint`（payload 携带线索，房间号在播放窗解析） | `main/bilibili/danmaku-session.ts` |
| 个人直播（`source='user'`） | 口袋48互动消息 | `chatroomId`（`use-live-session` 补拉） | `main/pocket48/pocket-danmaku.ts`  |
| B 站关注直播（`source='bilibili'`） | B 站只读弹幕 | `bilibiliRoomId`（payload 直接携带，跳过标题匹配） | `main/bilibili/danmaku-session.ts` |

- **主进程会话治理**：两处会话表的 `subscribers` 均为 `Map<WebContents, () => void>`，显式退订或会话销毁时同步摘除 `destroyed` 监听防止累积；`handleDanmakuStart` 与 `handlePocketDanmakuStart` 在异步握手/取凭据后均复核并发入册的会话，防止重复建连与旧连接泄漏；登录态变更时 `resetPocketDanmakuSessions()` 断开全部口袋会话。
- **公演 → B 站房间号**（`utils/bilibili-room.ts` + `composables/use-bilibili-room.ts`）：payload 只带线索（`bilibiliHint`：`teamList[0].groupId`、`teamNames`、标题与副标题原文），房间号由播放窗裁决，原因是不下结论才能重试。
  - **准入**：`pickBilibiliRoom` 用五间官方房间的**实时** `title` + `liveStatus` 佐证。只认开播中（1）与轮播（2）。先取公演名（书名号段、副标题首词 2 字起、其余 ≥4 字长词）命中房间标题的房间；都没有命中时退回线索点名的团体/队伍房间（`groupId` 或文本里的团体名/队伍名，各团官方直播间绝大多数时候就在播本团），但该房间标题若在播另一场有名字的公演（带书名号）仍判无。房间没开播也判无，宁可不接弹幕，也不给一层空弹幕层。
  - **归一与同分**：比对前两边都做大写化 + 去空白标点（全角转半角）；同分按 `GROUP_ROOMS` 顺序取靠前，能走到同分的只有「联合公演点名两个团体」与「无团体名但两间房都被同一公演名佐证」，都是同一场，取哪间都不算接错场。
  - **重试**：`BILIBILI_ROOM_RETRY_DELAYS_MS = [0, 8s, 16s, 32s, 48s]`，覆盖「开播瞬间官方标题还没改」，命中即停；首轮读主进程缓存，重试带 `force` 绕过缓存。5 次用尽置 `exhausted`，胶囊状态栏给「暂无弹幕」空态（`live-danmaku-hint`），不弹窗。
  - **主进程缓存**（`main/bilibili/room-info.ts`）：按房间缓存，成功 5 分钟、失败 30 秒，并发请求同房间合并；接口失败以空标题占位下发，渲染层据此排除该房间。
- **口袋消息路由与发送**：`LIVEUPDATE` 驱动在线人数与互动榜；`CLOSELIVE` 进下播结束态；`INFORM_PULL_STREAM` 触发 `handleLiveRestream` 拉详情换流（地址未变跳过，已下播/下架走对应分流）；其余 13 类连麦/PK 指令静默丢弃。发送弹幕仅个人直播可用，复用当前聊天室会话（`sourceId` 必传 `liveId`），发送成功后本地先上屏并在 10s 窗口按 ID 或 `userId+正文` 认领服务端回推。发送前按房主 userId 解析成员大房间并读取 `room/info` 的 `userFunction.sendText`（与房间页禁言同判据）：`sendText === false`（且非关闭房间退到的直播频道）即禁言，发送入口置灰并在展开 / 发送时拦截提示；权限未知或接口失败按可发言放行，由服务端兜底。

## 6. 录播（回放）链路与调试

- **回放链路**：`openPlayback(payload)` → `PlaybackPlayer.vue`，直连 VOD 地址不经 FFmpeg。`usePlaybackEngine` 通过 `isHlsSourceUrl`（按 `URL.pathname` 识别，兼容带防盗链 query/hash 的 `.m3u8`）选择 `hls.js` 或原生 `<video>`；`usePlaybackDanmaku` 维护递增请求序号 `loadSeq`（在 `loadBarrages` 与 `resetBarrageSource` 拦截切源/重置后的过期回包）及重置序号 `danmakuSeekSeq`（供 `LiveDanmakuStream` 在 seek/换源后立即复位贴底）。直播与录播共用 `LiveDanmakuStream`（收起态 6–7 行常驻可滚动流，面板顶部轻浮出入口可原地展开为窗口渲染搜索面板；控制条 `chat` 按钮两边统一为弹幕显隐开关，录播展开态支持点击跳转、进度分隔线与拖进度跟随锚定）。
- **调试日志**：scope 定义见 `utils/debug.ts`（播放相关：`live` / `show` / `playback` / `net` / `list`）。渲染层由 `import.meta.env.DEV` 门控，主进程仅由 `isDev` 门控，IPC 由 `handleTraced` 自动记录耗时与错误。

### 6.1 按开播日期查找回放

在回放页选择「开播日期」，即可查看当天开播的回放。日期按设备本地时间计算，与卡片显示一致。例如，周一 23:50 开播、周二 00:30 结束的直播归入周一。日期可以单独使用，也可以与团体、队伍或成员筛选组合使用。清除日期会保留其他筛选条件。2019-04-15 之前的旧回放因 `liveId` 迁移无法全站顺序扫描，需要先选定具体成员再按日期筛选。

选定具体成员后，日历会用圆点标出已查到回放的日期。面板底部统计的是有回放的天数，同一天开播多次只计一天。**没有圆点的可选日期仍可点击查询**。如果面板显示「查询中」「结果可能不全」或「查询失败」，请直接选择目标日期查看列表。

### 6.2 日期分页与日历请求

[回放页](../src/renderer/src/pages/Playbacks.vue) 分别加载回放列表和日历标记。两者都调用 `Apis.playbackList`，列表查询不依赖日历缓存。

- **按日分页**。[loadPlaybackPage](../src/renderer/src/utils/playback-date.ts) 在未选日期时透传原游标。选定日期后，首屏从本地次日零点向前查，两端各留 5 秒余量，最终按 `ctime` 保留当日零点（含）至次日零点（不含）的记录。若边界页没有命中且游标仍可前进，单次加载最多请求 3 页；2019-04-15 之前的旧记录需要从迁移游标上沿顺序扫描，最多请求 20 页。超出上限仍未命中且可继续翻页时，列表提示加载失败。
- **游标假设**。根据实测，`next` 对应末条记录的 `liveId`，高位表示自北京时间 2016-11-01 00:00 起的毫秒数，低 22 位不参与时间计算。2019-04-15 老回放迁移时，旧记录被集中重排到北京时间 09:35:53–09:36:06 的 `liveId` 区间，其高位不再对应 `ctime`，但仍按 `ctime` 倒序排列；早于 2019-04-15 的日期改用该区间上沿游标顺序扫描，并按 `ctime` 判断是否越过当天。计算时使用 `BigInt`，请求时传十进制字符串。若日期筛选出现跨日漏项，先核对接口返回的 `next`、末条 `liveId` 与 `ctime` 是否仍符合这一规律。
- **缓存与限流**。[usePlaybackCalendar](../src/renderer/src/composables/use-playback-calendar.ts) 复用未选日期时的成员列表首屏，按成员和月份缓存日期及分页进度。本月缓存 10 分钟，历史月份缓存 24 小时。每条缓存最多额外请求 3 页，旧记录月份最多请求 20 页，失败也计入次数。日历请求串行执行，两次发起至少间隔 2 秒。查询失败会停止本轮补页。只有收到 HTTP 429 时，所有成员的日历补页才会暂停 60 秒。超时、HTTP 500 或业务错误等情况仍按原有的 2 秒间隔调度。关闭面板或切换月份会取消尚未发出的请求。

开发环境可按 `playback-calendar` 过滤日志，查看缓存复用、查询耗时和停止原因。运行 `npm test -- test/playback-date.test.ts test/playback-calendar.test.ts` 可验证跨日边界、游标精度、缓存与限流行为。
