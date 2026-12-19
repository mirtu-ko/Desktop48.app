<script setup lang="ts">
import { computed } from 'vue'

const props = defineProps<{
  /** 图标名；以 Filled 结尾者以实心壳渲染，其余为线性 */
  name: keyof typeof ICONS
  /** 边长（px）；缺省 1em 跟随所在文字字号 */
  size?: number
}>()

/**
 * 媒体播控 / 窗口图标：path 数据与渲染壳同处一文件，颜色交给 CSS currentColor。
 * 默认线性壳（fill:none + stroke:currentColor + stroke-width:2），
 * 键名以 Filled 结尾的走实心壳（fill:currentColor），无需调用方指定。
 * 不要改回 @element-plus/icons-vue：其实心图标描边粗细与这里不一致。
 */
const ICONS = {
  play: 'M5 3l14 9-14 9V3z',
  pause: 'M6 4h4v16H6zM14 4h4v16h-4z',
  // 喇叭声波是全套里唯一容易越界的方向，统一收进 ~4..20 安全区（成对改，保持两态一致）
  volumeOn: 'M11 5 6 9H4v6h2l5 4zM14.5 8.5a5 5 0 0 1 0 7M17 5.5a9 9 0 0 1 0 13',
  volumeOff: 'M11 5 6 9H4v6h2l5 4zM20 9.5 15 14.5M15 9.5l5 5',
  // 窗口换档：与 AppTitleBar 最大化/还原同一语言——单框=放大，双叠框=还原
  windowMaximize: 'M5 5h14v14H5z',
  windowRestore: 'M5 15V5h10M8 8h11v11H8z',
  close: 'M6 6 18 18M18 6 6 18',
  minus: 'M5 12h14',
  // 步进加号：与 minus 等长等粗，成对出现在数值调节控件两侧
  plus: 'M12 5v14M5 12h14',
  // 全屏：四角外扩；minimize 为四角内收（全屏态下按钮语义翻转）
  fullscreen: 'M8 3H5a2 2 0 0 0-2 2v3M16 3h3a2 2 0 0 1 2 2v3M21 16v3a2 2 0 0 1-2 2h-3M3 16v3a2 2 0 0 0 2 2h3',
  minimize: 'M8 3v3a2 2 0 0 1-2 2H3M21 8h-3a2 2 0 0 1-2-2V3M3 16h3a2 2 0 0 1 2 2v3M16 21v-3a2 2 0 0 1 2-2h3',
  // 旋转：r7 圆环 + 顶部切向箭头，左右互为镜像。
  // 箭头是小闭三角（内切圆 < 半个描边宽），stroke 会糊满成实心三角头，无需 fill 例外
  rotateLeft: 'M8.4 6a7 7 0 1 0 7.2 0M13.9 5 16.35 4.7 14.85 7.3z',
  rotateRight: 'M15.6 6a7 7 0 1 1-7.2 0M10.1 5 7.65 4.7 9.15 7.3z',
  // 录制（摄像机）/ 下载 / 微调设置（推子）
  videoCamera: 'M3 5h11a2 2 0 0 1 2 2v10a2 2 0 0 1-2 2H3a2 2 0 0 1-2-2V7a2 2 0 0 1 2-2zM23 7l-7 5 7 5V7z',
  download: 'M21 15v4a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2v-4M7 10l5 5 5-5M12 15V3',
  // 复制播放地址（链环）：浮窗标题栏用，两段互扣的弧线即可读作 link
  link: 'M10 13a5 5 0 0 0 7.54.54l3-3a5 5 0 0 0-7.07-7.07l-1.72 1.71M14 11a5 5 0 0 0-7.54-.54l-3 3a5 5 0 0 0 7.07 7.07l1.71-1.71',
  // 弹幕气泡（圆点用零长度线段 + round linecap 画出）
  chat: 'M21 11.5a8.38 8.38 0 0 1-.9 3.8 8.5 8.5 0 0 1-7.6 4.7 8.38 8.38 0 0 1-3.8-.9L3 21l1.9-5.7a8.38 8.38 0 0 1-.9-3.8 8.5 8.5 0 0 1 4.7-7.6 8.38 8.38 0 0 1 3.8-.9h.5a8.48 8.48 0 0 1 8 8v.5zM8 12h.01M12 12h.01M16 12h.01',
  // 发送弹幕（纸飞机）：斜向形状墨迹重心偏右上，圆钮里会显得往上飘，
  // 故几何缩到 90% 再向左下移 1.5 单位（translate(-0.3 2.7) scale(0.9)），四周留白成对相等
  send: 'M19.5 4.5 9.6 14.4M19.5 4.5l-6.3 18-3.6-8.1-8.1-3.6 18-6.3z',
  trash: 'M3 6h18M19 6v14a2 2 0 0 1-2 2H7a2 2 0 0 1-2-2V6m3 0V4a2 2 0 0 1 2-2h4a2 2 0 0 1 2 2v2M10 11v6M14 11v6',
  search: 'M11 3a8 8 0 1 0 0 16 8 8 0 0 0 0-16zM21 21l-4.3-4.3',
  // FloatAudioBar 走带键：实心壳，与线性同名键的几何数据不同
  prevFilled: 'M6 6h2v12H6zm3.5 6 8.5 6V6z',
  playFilled: 'M8 5v14l11-7z',
  pauseFilled: 'M6 19h4V5H6v14zm8-14v14h4V5h-4z',
  nextFilled: 'M6 18l8.5-6L6 6v12zM16 6h2v12h-2z',
  playlistFilled: 'M3 6h13v2H3zm0 5h13v2H3zm0 5h9v2H3zm15-3.5 5 3.5-5 3.5z',
  // 随机播放（交叉箭头）：专辑页右上角全曲库随机入口
  shuffle: 'M16 3h5v5M4 20 21 3M21 16v5h-5M15 15l6 6M4 4l5 5',
  // 总选排名皇冠（实心壳）：金色由调用方 currentColor 决定，数字另叠加
  crownFilled: 'M12 2l2.4 4.9L19 5l-2.1 5.6 2.6 2.3L12 21l-7.5-8.1 2.6-2.3L5 5l4.6 1.9L12 2z',
  // 生日蛋糕（成员页生日墙横幅用）
  cake: 'M5 21h14a1 1 0 0 0 1-1v-6H4v6a1 1 0 0 0 1 1zM4 14c1 2 3 2 4 0c1 2 3 2 4 0c1 2 3 2 4 0c1 2 3 2 4 0M12 6.4v7.6M12 3.4c1.1 1.2 1.1 2.1 0 3-1.1-.9-1.1-1.8 0-3z',
  // 互动奖杯（直播榜层面板开关）
  trophy: 'M8 21h8M12 17v4M7 4h10v5a5 5 0 0 1-10 0V4zM7 6H4v1a4 4 0 0 0 3 3.87M17 6h3v1a4 4 0 0 1-3 3.87',
  // 弹幕摆放到左侧黑边（左分栏）
  panelLeft: 'M3 4h18v16H3zM10 4v16',
  // 确认勾（升格选中态）：一笔折角，与 close 的叉成对
  check: 'M5 12.5 10 17.5 19 6.5',
  // 爱心（实心壳）：升格弹窗的「粉丝心意」标记
  heartFilled: 'M12 21C12 21 3.4 15.3 3.4 9.6A4.85 4.85 0 0 1 12 6.1a4.85 4.85 0 0 1 8.6 3.5C20.6 15.3 12 21 12 21z',
  // 收藏星（线性 / 实心成对）；心形已归「粉丝心意」，收藏一律用星
  star: 'M12 3.5l2.62 5.31 5.86.85-4.24 4.13 1 5.84L12 16.9l-5.24 2.73 1-5.84-4.24-4.13 5.86-.85z',
  starFilled: 'M12 3.5l2.62 5.31 5.86.85-4.24 4.13 1 5.84L12 16.9l-5.24 2.73 1-5.84-4.24-4.13 5.86-.85z',
  // 升格 / 取消升格：双折线阶梯箭头成对出现；倒 V 翼幅比正 V 略收窄，抵消圆钮内倒三角偏大的视错觉
  promote: 'M6.5 11.5l5.5-5 5.5 5M6.5 17.5l5.5-5 5.5 5',
  unpromote: 'M7.5 7l4.5 4.5 4.5-4.5M7.5 12.5l4.5 4.5 4.5-4.5',
  // 右尖角：资料卡等轻入口行尾引导箭头
  chevronRight: 'M9 6l6 6-6 6',
  // 下尖角：互动榜收起入口与展开后的收起指示（展开态由 CSS 旋转 180°）
  chevronDown: 'M6 9l6 6 6-6',
  // 图钉（实心壳）：房间左列「已置顶」标记与右键菜单同一枚。
  // 针身取 2.1 单位宽，11~13px 下仍有近 1 个物理像素，不会糊成虚线
  pushpinFilled: 'M7.6 2.6h8.8a2.1 2.1 0 0 1 0 4.2h-.5l-1.6 5.6h1.7a.95.95 0 0 1 0 1.9H7.8a.95.95 0 0 1 0-1.9h1.7L7.9 6.8h-.3a2.1 2.1 0 0 1 0-4.2zM12 15.1a1.05 1.05 0 0 1 1.05 1.05v5.4a1.05 1.05 0 0 1-2.1 0v-5.4a1.05 1.05 0 0 1 1.05-1.05z',

  // 微博（实心壳）：外轮廓 + 双电波，内眼环挖空
  weiboFilled: 'M10.4 7.5C11.8 7.5 12.1 8.6 11.6 10.3C13.1 9.8 14.7 9.9 15.2 10.6C15.6 11.1 15.3 11.9 14.9 12.6C16.6 13.3 17.5 14.4 17.5 15.7C17.5 18.4 13.9 20.6 9.6 20.6C5.2 20.6 2.0 18.4 2.0 15.5C2.0 13.4 3.4 11.2 5.7 9.3C7.8 7.7 9.4 7.5 10.4 7.5zM9.3 13.5a3.3 2.4 0 1 0 0 4.8 3.3 2.4 0 1 0 0-4.8zM8.9 14.65a1.35 1.35 0 1 1 0 2.7 1.35 1.35 0 1 1 0-2.7zM14.2 6.8A4.6 4.6 0 0 1 18.4 11.8a.75.75 0 0 1-1.5-.1A3.1 3.1 0 0 0 14.1 8.3a.75.75 0 0 1 .1-1.5zM14.5 3.6A7.8 7.8 0 0 1 21.6 12.1a.8.8 0 0 1-1.6-.1A6.2 6.2 0 0 0 14.3 5.2a.8.8 0 0 1 .2-1.6z',
} as const

const filled = computed(() => props.name.endsWith('Filled'))
</script>

<template>
  <svg
    class="media-icon"
    :class="{ 'is-filled': filled }"
    :style="size ? { width: `${size}px`, height: `${size}px` } : undefined"
    viewBox="0 0 24 24"
    aria-hidden="true"
  >
    <path :d="ICONS[name]" />
  </svg>
</template>

<style scoped>
/* 播放器统一线性壳：全项目使用同一套 stroke 粗细 */
.media-icon {
  display: block;
  flex-shrink: 0;
  width: 1em;
  height: 1em;
  fill: none;
  stroke: currentColor;
  stroke-width: 2;
  stroke-linecap: round;
  stroke-linejoin: round;
}

/* 实心壳：走带键等需要块面质感的图标 */
.media-icon.is-filled {
  fill: currentColor;
  stroke: none;
}
</style>
