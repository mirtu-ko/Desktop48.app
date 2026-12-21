# 口袋48 `pa` 签名

`pa` 是口袋48 HTTP 请求头里的设备签名，官方 7.1.44 APK 在
`KTokenHeaderInterceptor` 里生成，桌面端由 `src/main/pocket48/pa-sign.ts` 复刻。

## 算法

```text
ts   = 当前毫秒时间戳
uuid = UUID v4，去掉连字符后的 32 位 hex
md5  = MD5(ts + uuid + postKey)
raw  = `${ts},${uuid},${md5},${postKeyVersion}`
pa   = Base64(raw)
```

与 APK 的差异仅在于实现语言：APK 用 `EncryptlibUtils.MD5`（native），桌面端用
`node:crypto`。Base64 均为标准字母表、带 padding、不换行。

## 密钥来源

服务端在响应头 `klbrsk` 里下发 `postKey|postKeyVersion`：

- `klbrsk` → `postKey`，**只**用于 `pa` 的 MD5
- `klbrmk` → `imKey`，只用于聊天室消息的 `md5`（见 `nim-chatroom.ts`）

两者不可混用。桌面端在当前激活会话的响应带 `klbrsk` 时更新 `postKey`，写入
`userData/pocket48-accounts.json` 中当前激活账号的 `postKey` / `postKeyVersion` 字段；启动或切号时恢复。

尚未拿到动态值时回退 2021 年快照（`PA_SNAPSHOT_POST_KEY` / `PA_SNAPSHOT_VERSION`），
与旧版静态 `pa` 行为一致。

快照本身可自检：旧版静态 `pa` 解码后为
`1636017315000,769275d59bee42d48ec9b2a30cad9d39,771acd0cbbd8dd53d7cdf7a714f36ee8,2021060901`，
其中第三段等于 `MD5(ts + uuid + PA_SNAPSHOT_POST_KEY)`，即快照密钥与官方 2021 年口径对得上。

## 固定测试向量

```text
ts      = 1700000000123
uuid    = 0f0e0d0c0b0a49088706050403020100
postKey = ejrw9u345h32u@#&%^#G
version = 2021060901
md5     = f60e6de46b900d0b9be1798b931266b6
```

见 `test/pa-sign.test.ts`。修改签名实现后先跑该测试，再用真实账号确认服务端接受。
