import type { Plugin } from 'vite'
import { readFileSync } from 'node:fs'
import process from 'node:process'
import { fileURLToPath } from 'node:url'
import vue from '@vitejs/plugin-vue'
import { defineConfig } from 'electron-vite'
import { macDevElectron } from './scripts/mac-dev-electron'
import { resolveUmamiConfig } from './src/common/umami-config'

// 仅处理 macOS 开发启动，优先使用开发者指定的 Electron 可执行文件。
if (process.platform === 'darwin' && process.env.NODE_ENV_ELECTRON_VITE === 'development' && !process.env.ELECTRON_EXEC_PATH) {
  try {
    process.env.ELECTRON_EXEC_PATH = macDevElectron(fileURLToPath(new URL('.', import.meta.url)))
  }
  catch (error) {
    // 未设置路径时 electron-vite 会自行解析原始 Electron，通知调试失败不应阻断其他开发工作。
    console.error('[macOS] 开发版签名副本准备失败，回退到默认 Electron，系统通知可能不可用。', error instanceof Error ? error.message : error)
  }
}

// 跨树别名。一律相对本配置文件解析，不用 resolve()：后者相对 CWD，从子目录启动会指到错误位置。
// 三个 target 与 tsconfig.node.json / tsconfig.web.json / vitest.config.ts 的同名目标保持一致，
// 因此 main 与 renderer 引用 common / preload 契约时写法完全相同（不爬树）。
const sharedAlias = {
  '@common': fileURLToPath(new URL('./src/common', import.meta.url)),
  '@preload': fileURLToPath(new URL('./src/preload', import.meta.url)),
}

// @renderer 只给渲染层：node 工程的 tsconfig 与 main / preload 两个 target 都不配它，
// 于是「主进程引渲染层」在 typecheck 阶段（类型）与构建阶段（取值）都过不去。
// 这是刻意保留的护栏，不要为「三处写法一致」把它并进 sharedAlias
const alias = {
  ...sharedAlias,
  '@renderer': fileURLToPath(new URL('./src/renderer/src', import.meta.url)),
}

const UMAMI_SCRIPT_MARKER = '<!-- umami-script -->'

function escapeHtmlAttribute(value: string): string {
  return value
    .replace(/&/g, '&amp;')
    .replace(/"/g, '&quot;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
}

// Umami 埋点脚本与 CSP 都由构建期配置决定：未配置 VITE_UMAMI_* 时整个埋点关闭，
// 源码默认不会向任何服务器上报；官方发布流水线负责注入自己的配置。
function umamiPlugin(): Plugin {
  let config: ReturnType<typeof resolveUmamiConfig> = null
  return {
    name: 'desktop48-umami',
    configResolved(resolved) {
      config = resolveUmamiConfig(resolved.env)
    },
    transformIndexHtml(html) {
      if (!config)
        return html.replace(UMAMI_SCRIPT_MARKER, '')
      const origin = new URL(config.scriptUrl).origin
      const scriptTag = `<script async src="${escapeHtmlAttribute(config.scriptUrl)}" data-website-id="${escapeHtmlAttribute(config.websiteId)}" data-auto-track="false"></script>`
      return html
        .replace(/script-src ([^;]+);/, `script-src $1 ${origin};`)
        .replace(UMAMI_SCRIPT_MARKER, scriptTag)
    },
  }
}

/**
 * libpag WASM 注入（仅渲染层）：打包页是 file://，不能 fetch 本地 wasm 文件。
 * 把 node_modules/libpag/lib/libpag.wasm 转成 base64 虚拟模块，运行时解码后作为 wasmBinary 传给 PAGInit
 * （见 src/renderer/src/utils/pag-player.ts）。只被全屏礼物特效的懒加载链路引用，随其独立 chunk 加载。
 */
function libpagWasmPlugin(): Plugin {
  const virtualId = 'virtual:libpag-wasm'
  const resolvedId = `\0${virtualId}`
  return {
    name: 'desktop48-libpag-wasm',
    resolveId(id) {
      if (id === virtualId)
        return resolvedId
      return null
    },
    load(id) {
      if (id !== resolvedId)
        return null
      const wasm = readFileSync(fileURLToPath(new URL('./node_modules/libpag/lib/libpag.wasm', import.meta.url)))
      return `export default ${JSON.stringify(wasm.toString('base64'))}`
    },
    generateBundle(_options, bundle) {
      // libpag.esm.js 内含 new URL("libpag.wasm", import.meta.url) 回退分支，Vite 会额外产出未使用的 .wasm 资源；
      // 运行时恒走 virtual:libpag-wasm 的 wasmBinary，直接删除重复产物
      for (const fileName of Object.keys(bundle)) {
        if (/^assets\/libpag-[^/]+\.wasm$/.test(fileName))
          delete bundle[fileName]
      }
    },
  }
}

export default defineConfig({
  // main / preload 必须显式声明：electron-vite 只构建「配置里出现过的」target
  main: {
    resolve: { alias: sharedAlias },
    plugins: [],
  },
  preload: {
    resolve: { alias: sharedAlias },
    plugins: [],
  },
  renderer: {
    resolve: {
      alias,
    },
    plugins: [vue(), umamiPlugin(), libpagWasmPlugin()],
    build: {
      // electron-vite 的默认值是 minify:false（面向调试），产物会保留注释与原始模块头，
      // 入口 chunk 曾因此达到 3.2 MB（element-plus 1.36 MB + hls.js 1.18 MB 全在里面）。
      // 打包产物走 file:// 本地读取，压不压缩只影响解析/编译时间，不影响调试（dev 仍是未压缩的按需编译）。
      // 必须用 'oxc'：本仓是 rolldown 版 Vite 8，esbuild 已不是直接依赖（minify:'esbuild' 会直接报错）。
      minify: 'oxc',
      // 入口 chunk 压缩后仍有数百 KB，默认 500 KB 的告警阈值只会常驻刷屏
      chunkSizeWarningLimit: 1_500,
      rollupOptions: {
        output: {
          // 播放器库只有独立播放窗用得到（FloatingWindowApp 是动态 import 的），
          // 单独立块既能让主窗口完全不下载，也让两处代码互不失效缓存。
          // 其余依赖不强行分包：手工切 element-plus / vue 容易切出循环 chunk 与 CSS 顺序问题，
          // 收益（同属两窗共用）也接近于零。
          manualChunks(id: string) {
            if (id.includes('node_modules/hls.js'))
              return 'vendor-hls'
            if (id.includes('node_modules/mpegts.js'))
              return 'vendor-mpegts'
            return undefined
          },
        },
      },
    },
  },
})
