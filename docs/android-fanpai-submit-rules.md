# 发翻牌提问：Android 提交链路与校验规则

桌面端「发翻牌」的字段、端点与校验顺序全部对齐口袋48 Android 7.1.44
（apktool 产物 `~/DevProjects/48/work/pocket-smali`）。本文记录**成员侧粉丝提问**
这条链路——记录浏览、成员回答、撤回不在范围内（另见
[message-box-pipeline.md](./message-box-pipeline.md) 与 [room-message-pipeline.md](./room-message-pipeline.md)）。

## 1. 调用链

> 官方包的类名被混淆成一串汉字，抄进代码注释里既读不懂也搜不到。本文与代码注释一律
> **按角色称呼**；要回查 APK 时用未混淆的定位锚点：`ItemComitFanPaiBinding`（提问卡）、
> `FragmetCommonFaiPaiBinding`（提问页）、`FanPaiViewModel`、`SNHInnerPermissionRequestor`，
> 配合下文行号。

```
提问卡「提问」按钮 (item_comit_fan_pai.xml → btnCommit)
  └→ 提问页 Fragment 的提交校验回调        全部业务校验（smali :208-911）
       └→ SNHInnerPermissionRequestor.checkAndRun(ctx, cb, "成员翻牌")   发言风控
            └→ 回调成功分支 → CustomDialog「确认提问」
                 └→ 确定 → FanPaiViewModel.commitQuestion(CreateQuestion)
                      └→ POST api/idolanswer/v1/user/question
```

提问卡 Adapter 的绑定方法（smali :538-1646）只负责渲染与草稿回填，不含校验；`rvFanPai` 的
`OnItemTouchListener` 只做 `requestDisallowInterceptTouchEvent`，不是提交入口。

## 2. 端点

| 用途 | 端点 | 请求体 |
| --- | --- | --- |
| 拉价格表 | `POST /idolanswer/api/idolanswer/v2/custom/index` | `{ memberId }` |
| 提交提问 | `POST /idolanswer/api/idolanswer/v1/user/question` | `{ type, answerType, content, cost, memberId }` |

翻牌走**独立服务**，不是 user 服务：Android 里这个 Retrofit 实例的 baseUrl 是
`https://pocketapi.48.cn/idolanswer/`（`r9` 里的 `idolanswer` 基址常量），而接口注解
`value` 自带 `api/idolanswer/...`，拼起来才是 `/idolanswer/api/idolanswer/...`。
实测（无 token，只探路由）：`/user/api/v1/idolanswer/...` 一律 404
（Spring `{"status":404,"message":"No message available"}`），而
`/idolanswer/api/idolanswer/...` 返回 200 + `{"status":400,"message":"参数异常"}`，
说明路由存在、只是缺参数。

价格表回包 `content.customs: FanpaiCustom[]`：

```ts
interface FanpaiCustom {
  answerType: number // 1 文字 / 2 语音 / 3 视频
  baseCost: number
  normalCost: number // 公开
  privateCost: number // 私密
  anonymityCost: number // 匿名
  status: number
}
```

`cost` 以 **answerType** 为键。最低价按公开范围取：

```ts
type === 1 ? normalCost : type === 3 ? anonymityCost : privateCost
```

提交回包只关心 `content.totalMoney`（提问后的鸡腿余额）。

## 3. 校验规则（严格按 Android 判定顺序）

| # | 条件 | 表现 | 可恢复 |
| --- | --- | --- | --- |
| 1 | `createQuestion == null` | 静默返回 | — |
| 2 | `!isAgree()` | 弹《问答相关规则》，确定后 `setAgree(true)` | 是 |
| 3 | 内容为空 | Toast「内容不能为空」 | 是 |
| 4 | `currentCost == 0` | Toast「请输入鸡腿」 | 是 |
| 5 | 价格表里没有该回答形式 | 静默返回（桌面端改为提示） | 是 |
| 6 | `minCost > currentCost` | Toast「低于设定鸡腿数」 | 是 |
| 7 | 余额 < `currentCost` | 弹窗「鸡腿不足请充值」 | 充值后 |
| 8 | `getReceiveGiftStatus() == null` | Toast「请稍后再试」 | 重试 |
| 9 | `getReceiveGiftStatus() == 0` | 弹窗展示 `getReceiveGiftTips()` | 否 |
| 10 | 同成员 + 同内容重复提交 | 静默拦截 | 否 |
| 11 | 风控 gate（见下） | Toast / 引导 | 视情况 |

前端另有两条硬限制，不在这条链里：

- **200 字**：提问卡 Adapter（smali :43 `const/16 0xc8`）的 TextWatcher 直接
  `substring(0,200)` 并 Toast「不能超过200字」。
- **按钮可点**：`CreateQuestion.isCanCommit()` 只判内容非空，价格为空也能点。

## 4. 发言风控 gate（含实名认证）

翻牌在业务校验全部通过后调用一次共用的发言闸门（评论、弹幕共用同一个），scene 固定「成员翻牌」：

```
业务校验通过 → 防重 → 发言闸门 checkAndRun(ctx, cb, "成员翻牌")
   ├ 通过 → 回调成功分支 → CustomDialog「确认提问」
   └ 拒绝 → 回调失败分支（翻牌侧是空实现，表现就是「点了没反应」）
```

### 4.1 判定依据

两个服务端下发的字段（`user/info/reload` 回包里的 `UserInfo`）：

| 字段 | 类型 | 客户端读取 |
| --- | --- | --- |
| `commentStatus` | Integer | `j0.getCommentStatus()` |
| `verification` | Boolean | `j0.isVerified()` |

本地另有一个青少年模式开关。快捷判据 `j0.canComment()`：

```java
isLogin() && !青少年模式 && commentStatus == 99   // 99 = 正常可发言
```

### 4.2 分派表

| 前提 | `commentStatus` | 结果 | 用户看到 |
| --- | --- | --- | --- |
| `canComment()` 为真 | `99` | 放行 | — |
| 否 | `99` | 拒绝 | Toast「青少年模式下不允许使用此功能」（走到这里必然青少年模式开着） |
| 否 | `0` | 拒绝 | 已绑手机 → 实名弹窗；未绑手机 → 「…需要绑定手机哦」+「去绑定」 |
| 否 | `1` | 拒绝 | 实名弹窗「需要实名哦」 |
| 否 | `-1` | 拒绝 | 静默刷新用户信息，无提示 |
| 否 | `44` | 拒绝 | **未实名 → 实名弹窗；已实名 → Toast「您已被禁言」** |
| 否 | 其它 | 拒绝 | 静默 |

「未实名」不是一个独立开关，而是 `commentStatus` 的一种状态：客户端只在 `44` 这一支用
`isVerified()` 把「未实名」和「真禁言」区分开。同一条分支在评论输入框里写得更直白
（`commentStatus == 44` 时禁用输入框，右侧按钮文字二选一）：

```java
isVerified() ? "您已被禁言" : "未实名用户不允许评论"
```

### 4.3 实名弹窗与认证流程

布局 `layout_dialog_real_me_tip.xml`：

- 文案：**「该功能仅对实名用户开放\n请实名认证后使用完整功能」**
- 按钮：`取消`（仅关闭弹窗）/ `去实名`

`去实名` → 路由 `/veriry/name?type=0`（原版拼写就是 `veriry`）→ 腾讯云慧眼人脸核身
（`WbCloudFaceVerifySdk`），协议页 `https://h5.48.cn/pocket_agreement/realName.html`、
`face_recognition.html`；失败超过 10 次会提示私信袋王人工处理。

认证成功回调里客户端直接乐观改状态：

```java
userInfo.setVerification(true);
userInfo.setCommentStatus(99);   // 立刻变为「可发言」
Toast("实名验证成功");
finish();
```

所以结论是：**能不能发言由服务端下发的 `commentStatus` 决定，`verification` 只用于 44 分支的
文案分叉和认证成功后的本地写入。**

### 4.4 桌面端的约束

- 没有慧眼 SDK，无法在应用内完成实名；只能提示「请在口袋48 App 内完成实名认证」。
- 拒绝分支在 Android 侧是静默的（回调失败方法空实现），桌面端应给出明确提示，
  不能照抄「点了没反应」。

## 5. 两个已知的原版缺陷

1. **`cost.containsKey(getType())` 用错了键**：`getType()` 是公开范围(1/2/3)，而 `cost` 的键是
   answerType。两者数字碰巧重合时校验才生效，不重合就整段跳过（服务端兜底）。
   桌面端按**意图**实现——用 answerType 取最低价，不复刻这个 bug。
2. **确认弹窗在风控之后**：用户先被问权限，再看到「确认提问」；权限被拒没有任何反馈。

## 6. 桌面端落地

| 层 | 位置 |
| --- | --- |
| 端点 | `src/common/pocket-api-urls.ts`：`FANPAI_COST_URL` / `FANPAI_QUESTION_URL` |
| 主进程 | `src/main/pocket48/pocket-fanpai-api.ts`：`getFanpaiCosts` / `submitFanpaiQuestion` / `getSpeakPermission` |
| IPC | `pocketGetFanpaiCosts` / `pocketSubmitFanpaiQuestion` / `pocketGetSpeakPermission` |
| 渲染层 | `src/renderer/src/components/rooms/FanpaiComposer.vue`（消息页标题栏「发翻牌」） |

规则 1–7 在主进程 `submitFanpaiQuestion` 内按顺序复现（第 7 条用 `user/money` 的
`moneyTotal` 判定）；规则 8–9 需要 `ReceiveGiftStatus`，桌面端当前没有该接口，
提交失败时把服务端 `message` 原样透出；规则 10 由主进程的短时去重表兜住。

### 6.1 发言闸门

规则 11 按 §4 落地：`getSpeakPermission()` 读 `user/info/reload` 的 `commentStatus` 与
`verification`，用纯函数 `speakPermission()` 换算成 `PocketSpeakPermission`
（`allowed` / `reason` / `message` / `commentStatus`），同一 token 缓存 30 秒。

- 调用点：渲染层在**打开弹窗时**就问一次（入口即验，被拦就把整张表单换成原因说明态，
  不让用户白填）；主进程在余额校验之后、防重之前再兜底一次（填写过程中状态可能变化）。
- 与 Android 的差异：Android 把防重放在闸门之前，这里反过来，避免一次风控拦截
  占住 10 秒防重窗口。
- 桌面端没有慧眼 SDK，`去实名` 无法跳转，文案直接要求回 App 完成认证。
- 拿不到 `commentStatus`（接口失败/字段缺失）时放行，交给服务端兜底——
  不因一次资料接口抖动挡住正常用户。
