import fs from 'node:fs/promises'
import path from 'node:path'

/** 包装脚本标记：写进 shell 脚本，也用作 afterPack 的幂等判据 */
const WRAPPER_MARKER = '# desktop48-launcher-wrapper'

/** Crostini（ChromeOS 的 Linux 容器）：sommelier 注入的变量，或 cros-guest-tools 的固定路径 */
const CROSTINI_CHECK = '[ -n "$SOMMELIER_VERSION" ] || [ -n "$SOMMELIER_VM_IDENTIFIER" ] || [ -d "/opt/google/cros-containers" ]'

/**
 * 生成同名 shell 包装脚本。
 *
 * 参数必须在命令行上：Chromium 在 main 脚本执行前就解析完 ozone 后端，
 * `appendSwitch` / `relaunch` 都改不动它。
 *
 * `--no-sandbox` 同理必须在脚本里补：legacy AppImage 工具集的 AppRun 会无条件追加，
 * 但静态 runtime 工具集（toolsets.appimage >= 1.0.0）完全不加，而 Chrome 沙箱依赖
 * user namespace（Ubuntu 23.10+ 的 AppArmor 限制）、SUID helper 或无 SUID 挂载三种路径，
 * 构建期无法判定。这里按运行时探测结果决定，探测不到就退回无沙箱启动（可用性优先）。
 *
 * DESKTOP48_TEST_SANDBOX 仅供测试注入，产物运行时不会设置。
 */
export function buildWrapperScript(binaryName) {
  return `#!/bin/sh
${WRAPPER_MARKER}
# 打包时由 scripts/after-pack.mjs 生成，真二进制是同目录的 ${binaryName}
HERE="$(dirname "$(readlink -f "$0")")"
EXTRA_ARGS=""

# 与 Electron 自身的定位顺序一致：SUID 版 chrome-sandbox 须 root:root 且 setuid。
# 先后用 \$() 取值 → dash 会 fork 子 shell，末尾的 exit 不会带倒主脚本。
CHROME_SANDBOX="$HERE/chrome-sandbox"
SANDBOX_OK=""
if [ -n "\${DESKTOP48_TEST_SANDBOX-}" ]; then
  [ "$DESKTOP48_TEST_SANDBOX" = "ok" ] && SANDBOX_OK=1
elif [ -u "$CHROME_SANDBOX" ] && [ "$(stat -c '%u:%g' "$CHROME_SANDBOX")" = "0:0" ]; then
  SANDBOX_OK=1
elif [ "$(cat /proc/sys/kernel/unprivileged_userns_clone 2>/dev/null)" = "0" ]; then
  : # Debian/Ubuntu 显式关闭了非特权 user namespace
elif [ -n "\${XDG_RUNTIME_DIR-}" ] && [ -f "\${XDG_RUNTIME_DIR}/chromium/.sandbox-ok" ]; then
  SANDBOX_OK=1
elif unshare -Ur true 2>/dev/null; then
  SANDBOX_OK=1
fi
[ -n "$SANDBOX_OK" ] || EXTRA_ARGS="$EXTRA_ARGS --no-sandbox"

if ${CROSTINI_CHECK}; then
  # sommelier 的 Wayland 路径不认识缩放与最大化，钉死 X11 才正常；用户自带开关则以用户为准
  OZONE_GIVEN=""
  for arg in "$@"; do
    case "$arg" in
      --ozone-platform|--ozone-platform=*) OZONE_GIVEN=1 ;;
    esac
  done
  [ -n "$OZONE_GIVEN" ] || EXTRA_ARGS="$EXTRA_ARGS --ozone-platform=x11"
fi

exec "$HERE/${binaryName}" $EXTRA_ARGS "$@"
`
}

const ELECTRON_FUSES = {
  runAsNode: false,
  enableNodeCliInspectArguments: false,
  enableNodeOptionsEnvironmentVariable: false,
  enableEmbeddedAsarIntegrityValidation: true,
  onlyLoadAppFromAsar: true,
}

async function applyElectronFuses(context) {
  const { packager } = context
  if (typeof packager?.generateFuseConfig !== 'function' || typeof packager?.addElectronFuses !== 'function')
    return

  const fuseConfig = await packager.generateFuseConfig(ELECTRON_FUSES)
  await packager.addElectronFuses(context, fuseConfig)
}

/**
 * afterPack 钩子：
 * 1. 全平台翻转 Electron fuses（必须在 Linux 改名之前、以及 Windows/macOS 签名之前执行）。
 * 2. 仅 Linux：主可执行文件改名 `<name>-bin`，原位放 shell 包装脚本，
 *    在 Chromium 初始化之前注入参数（Crostini 下 `--ozone-platform=x11`，其余桌面不加）。
 */
export default async function afterPack(context) {
  if (context.electronPlatformName !== 'linux') {
    await applyElectronFuses(context)
    return
  }

  const appOutDir = context.appOutDir
  const executableName = context.packager.executableName
  const wrapperPath = path.join(appOutDir, executableName)
  const binaryName = `${executableName}-bin`
  const binaryPath = path.join(appOutDir, binaryName)

  // 幂等：重复处理同一产物目录时，原位已是包装脚本，再 rename 会覆盖真二进制，
  // 也不能再对包装脚本执行 fuses。
  const current = await fs.readFile(wrapperPath, 'utf8').catch(() => '')
  if (current.includes(WRAPPER_MARKER))
    return

  await applyElectronFuses(context)
  await fs.rename(wrapperPath, binaryPath)
  await fs.writeFile(wrapperPath, buildWrapperScript(binaryName), { mode: 0o755 })
}
