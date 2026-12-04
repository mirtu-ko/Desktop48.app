/**
 * B 站请求的浏览器标识，**唯一来源**（room-info 与 danmaku-session 共用）。两处打同一个接口
 * `room/v1/Room/get_info`（公演名兜底 / 弹幕握手取真实房间号）；曾各写一份、两套桌面 UA 打同一
 * 接口、同一出口 IP 下自相矛盾，故收敛。取 macOS 那套：握手链对风控最敏感，且已带 Referer。
 */
export const BILIBILI_USER_AGENT
  = 'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36'

/** 接口与长连接都要求 Referer 在直播域，与 UA 成对出现 */
export const BILIBILI_REFERER = 'https://live.bilibili.com/'
