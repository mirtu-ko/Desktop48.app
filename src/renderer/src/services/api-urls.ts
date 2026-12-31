/**
 * 渲染层 `Apis.*` 用的接口地址（无状态常量）。
 *
 * pocketapi 域与成员名单（h5.48.cn）地址统一在 `src/common/pocket-api-urls.ts`（与主进程同源）；
 * 登录 / 关注 / 签到 / 消息 / IM 会话等地址也归主进程（`main/pocket48/pocket-auth.ts`）。
 *
 * 本文件被 `tsconfig.node.json` 的 include 显式收录，同属 node / web 两个工程，
 * 引用 `src/common` 必须用 `@common/...`。
 */
import { ALL_MEMBER_SNAPSHOT_URL, ALL_MEMBER_URL, LIVE_LIST_URL, LIVE_ONE_URL, OFFICIAL_VIDEO_DETAIL_URL, OFFICIAL_VIDEO_LIST_URL, OPEN_LIVE_LIST_URL, OPEN_LIVE_URL, UPDATE_INFO_URL } from '@common/pocket-api-urls'

const ApiUrls = {
  // 直播 / 回放：getLiveList 为在播列表，getOpenLiveList 为公演排期
  LIVE_LIST_URL,
  LIVE_ONE_URL,
  OPEN_LIVE_LIST_URL,
  OPEN_LIVE_URL,

  // 官方视频列表（公开只读，游标分页）
  OFFICIAL_VIDEO_LIST_URL,
  OFFICIAL_VIDEO_DETAIL_URL,

  // 成员数据同步（starInfo / teamInfo / groupInfo 全量）
  UPDATE_INFO_URL,

  // 成员名单：静态快照为主、jsonp 接口为备（两者同构，见 apis.ts 的 ALL_MEMBER_SOURCES）
  ALL_MEMBER_SNAPSHOT_URL,
  ALL_MEMBER_URL,
  // 专辑曲库三团官方静态 JSON（同主机 cgt48.com 为最新快照，其他主机旧文件缺 sid=13/20 两张；
  // sid 全团共享编号三份零重叠。music_ckg.json/music_cgt.json 是 SNH 专辑元数据旧快照（song 全空），切勿并入，见 apis.ts musicAlbums）
  MUSIC_LIST_URLS: [
    'https://www.cgt48.com/json/music_snh.json',
    'https://www.cgt48.com/json/music_bej.json',
    'https://www.cgt48.com/json/music_gnz.json',
  ],

  // SNH48 官网视频列表（JSONP，按 gid 分团；需 Referer，地址在渲染层按 gid 拼 query）
  OFFICIAL_SITE_VIDEO_LIST_URL: 'https://api.snh48.com/getvideolist.php',
}

export default ApiUrls
