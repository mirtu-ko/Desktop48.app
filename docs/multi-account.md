# 多账号登录与切换设计说明

> 目标：在口袋48客户端内登录并保存多个**独立账号**，支持切换账号、切换到游客身份与移除账号；同一时间只保持一个在线会话。

## 1. 范围与边界

- 多次独立登录（短信/密码/丝瓜/token）后保留多个账号档案，可在设置页的「切换口袋账号」弹窗中切换、添加、移除。
- 同一口袋账号绑定的大/小号切换仍保留，但与多账号共用一个弹窗；大/小号切换不产生新账号条目：目标 userId 尚未保存时原地更新当前条目，目标 userId 已是另一个已保存账号时只切换激活到该条目，当前条目继续保留。
- 可切换到游客身份：取消当前激活账号但保留所有已保存账号及凭证。
- 退出登录只移除当前激活账号，**不**自动切换到其它账号；失效账号保留资料并标记「已失效」，重新登录同一 userId 会恢复该条目。
- 不在范围内：多账号同时在线（长连接/未读轮询仍单账号）；设备级数据（屏蔽、游客关注、置顶、收藏、界面偏好、窗口状态）保持全局不按账号隔离。

## 2. 数据模型

### 2.1 存储

`userData/pocket48-accounts.json`（`SafeJSONFileSync` 原子写 + `.bak`）：

```ts
interface StoredAccount extends StoredAuth {
  id: string // 稳定 uuid，创建后不变
  lastUsedAt: number
  expired?: boolean // token 失效时仅保留资料
}

interface AccountsFile {
  version: 1
  activeId: string | null
  accounts: StoredAccount[]
}
```

- 每个账号 token 独立加密（系统加密不可用时该账号降级明文并标记 `plainFallback`）。
- 加载与切换只解密当前激活账号；非激活账号在磁盘上保留密文，内存不持有明文 token。
- 旧版单账号文件 `userData/pocket48-auth.json` 在首次加载时迁移为一个账号条目并删除旧文件；迁移失败保留旧文件。
- 账号条目 id 与 userId 分离：`PocketAuthState` 增加 `accountId`，`pocketAccountKey` 纳入 `accountId`。`accountId` 是条目身份，同一 userId 重新登录沿用原条目 id；会话是否变化以主进程 `sessionGeneration`（token 变化、失效、切换都会递增）为准，渲染层账号指纹统一用 `pocketAccountKey`。

### 2.2 账号规则

- **登录去重**：新登录按 userId 查找已有条目并更新（token/资料/lastUsedAt），否则新建并激活；登录即激活该账号。
- **大/小号切换**：目标 userId 已是另一账号条目时激活目标条目并保留当前条目，避免同一 userId 出现两张卡。
- **退出登录**：删除当前激活条目，`activeId=null`，广播未登录状态。
- **token 失效**：仅清空当前条目的 token、标记 `expired=true`、保留资料并取消激活；重新登录清除 `expired`。
- **切换账号**：只解密目标账号 token 并激活，更新 `lastUsedAt`；失效条目拒绝切换。
- **移除账号**：删除任意条目；删除激活条目等同退出登录。
- **游客身份**：`activeId=null`，保留全部账号与凭证。
- **会话代际**：每次激活账号、换 token、失效、退出、进游客态都自增 `sessionGeneration`；在途请求的响应头写入、结果返回、资料回写与失效处理都需校验代际与当前 token，防止串号。

## 3. 主进程

### 3.1 账号仓库 `account-vault.ts`

封装多账号文件读写、加解密、激活态与代际管理，提供加载/迁移、列表、保存、资料与 postKey 回写、切换、退出、进游客态、失效、移除等操作；对外只暴露不含 token 的账号列表（`PocketAccountEntry`）。

### 3.2 认证核心与请求层

- `pocket-auth-core.ts` 以 `AccountVault` 作为唯一凭证状态源；动态 `postKey` 随当前激活账号恢复与清理，`imKey` 仅存内存、切号时清空。
- 每次激活账号（登录保存、切换）都会清空内存中的动态 postKey/imKey 并从目标条目恢复 `postKey`，登录前的候选 token 请求不写回当前账号的响应头密钥。
- `postPocket` 捕获请求发起时的会话代际与 token：仅当请求属于当前激活会话（或游客态）且会话未变化时更新响应头里的 postKey/imKey；携带 token 的请求（含候选登录 token）在会话变化后旧回包直接以「登录状态已变更，请重试」失败；无 token 的公开请求不受账号切换影响。
- `saveAuth` 写入并激活账号（同 userId 去重、expectedToken 校验）；`listAccounts/switchAccount/switchToGuest/removeAccount` 供 IPC 调用。
- `verifyLogin` 校验代际与 token，旧会话的资料回写与失效处理不得影响新账号。

### 3.3 未读按账号隔离

- 未读文件按账号拆分：`userData/pocket48-unread/<accountId>.json`；未登录时只使用内存空快照，不写盘。
- `setActiveAccount(accountId | null)` 作废在途轮询、清空运行时状态并加载目标账号文件后广播快照。
- 同一条目内大/小号原地切换（accountId 不变、userId 变化）视为换身份：清空未读 / 水位 / 触发锚，但保留频道缓存；同账号重新登录（userId 不变）保留未读。
- 旧版 `userData/pocket48-unread.json` 在首个账号挂载时迁移并删除。
- 账号切换期间所有异步轮询继续用 `accountRevision` 守卫，旧轮次不得写入新账号状态。

### 3.4 IPC 与事件

- 新增 invoke：`pocketListAccounts`、`pocketSwitchAccount(accountId)`、`pocketSwitchToGuest`、`pocketRemoveAccount(accountId)`；`pocketLogout` 只移除当前激活账号。
- `afterActiveAccountChanged(prev, next)` 统一处理激活态变化：重置弹幕/聊天室长连接、切换未读账号、广播 `pocketAuthChanged`；登录、大/小号切换、账号切换、进游客、退出均走该路径（`verifyLogin` 成功也会触发）。token 失效走独立分支，重置连接并广播 `pocketAuthExpired` 与 `pocketAccountsChanged`。
- 账号列表变化广播 `pocketAccountsChanged`（`PocketAccountEntry[]`）；失效仍广播 `pocketAuthExpired`。
- 带账号参数的接口（关注等）继续用 `pocketAccountKey` 校验，切换后旧界面回包被拒绝。

## 4. 渲染层

- `stores/pocket-auth.ts`：登录态新增 `accountId`；新增 `pocketAccounts` 列表与 `refreshPocketAccounts()`；新增 `switchPocketAccount`、`switchToGuest`、`switchPocketLinkedAccount`、`removePocketAccount`，同时监听主进程广播。身份指纹变化时作废小房间解锁状态。
- `composables/use-pocket-account.ts`：维护账号弹窗状态、账号列表、大/小号列表与统一忙态；提供切换、移除确认、进游客、添加账号、大/小号切换等流程；登录成功通知父组件并刷新账号列表。
- 设置页账号卡：
  - 已登录时提供「切换账号」入口；未登录且存在已保存账号时提供「切换已有账号」。
  - 「切换口袋账号」弹窗包含游客模式、已保存账号列表、当前账号关联的大/小号，以及「添加账号」。
  - 当前激活账号行展示其绑定的大/小号，少于 2 个时不展示；失效账号点击可重新登录；当前账号行操作为「退出」，其它账号为「移除」。
  - 退出登录提示仅影响当前账号。
- 房间列表快照 owner 使用 `pocketAccountKey`，避免同 userId 不同账号会话共用快照。

## 5. 测试与核验

- `test/account-vault.test.ts`：多账号保存/去重/切换/移除/退出/失效/游客态/迁移/只解密激活项/代际。
- `test/pocket-auth-storage.test.ts`：多账号文件、退出删除、大/小号去重。
- `test/pocket-auth-verify.test.ts`：多文件 mock、切换与失效隔离。
- `test/pocket-auth-session-gen.test.ts`：在途请求、响应头、资料回写与失效的跨账号防护。
- `test/pocket-unread.test.ts`：按账号读写未读文件、切换清空旧状态、旧文件迁移。
- `test/pocket-auth-store.test.ts`、`test/use-pocket-rooms.test.ts`：列表刷新、账号指纹、快照归属。
- 核验命令：`env -u NODE_OPTIONS npm run lint` → `typecheck` → `test` → `build` 全部通过。
