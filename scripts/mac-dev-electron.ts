import { execFileSync, spawnSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import { constants, copyFileSync, cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, renameSync, rmSync } from 'node:fs'
import { join } from 'node:path'
import process from 'node:process'

// 独立的 Bundle ID 让 macOS 分开管理开发版、正式版和其他 Electron 应用的通知。
// 保留 Electron 可执行文件名，避免改变 app.isPackaged 和开发入口的行为。
export function macDevElectron(root: string): string {
  const dist = join(root, 'node_modules/electron/dist')
  const version = readFileSync(join(dist, 'version'), 'utf8').trim()
  const name = 'Desktop48 Dev'
  const identity = {
    CFBundleIdentifier: 'com.electron.desktop48.dev',
    CFBundleName: name,
    CFBundleDisplayName: name,
    CFBundleIconFile: 'desktop48.icns',
  }
  const icon = join(root, 'build/icon.icns')
  // 版本、架构、应用信息或图标变化时才换缓存，避免每次启动都复制和签名。
  const revision = createHash('sha256').update(JSON.stringify(identity)).update(readFileSync(icon)).digest('hex').slice(0, 12)
  const directory = join(root, 'node_modules/.cache', `desktop48-electron-${version}-${process.arch}-${revision}`)
  const cache = join(directory, `${name}.app`)
  const executable = join(cache, 'Contents/MacOS/Electron')
  if (existsSync(executable) && spawnSync('/usr/bin/codesign', ['--verify', '--deep', cache]).status === 0)
    return executable

  // 在临时目录签名，失败时只清理本次副本。支持写时复制的文件系统可减少磁盘占用。
  mkdirSync(directory, { recursive: true })
  const temp = mkdtempSync(join(directory, 'prepare-'))
  try {
    const bundle = join(temp, `${name}.app`)
    cpSync(join(dist, 'Electron.app'), bundle, { recursive: true, verbatimSymlinks: true, mode: constants.COPYFILE_FICLONE })
    const plist = join(bundle, 'Contents/Info.plist')
    for (const [key, value] of Object.entries(identity))
      execFileSync('/usr/bin/plutil', ['-replace', key, '-string', value, plist])
    copyFileSync(icon, join(bundle, 'Contents/Resources', identity.CFBundleIconFile))

    // 修改 Info.plist 和图标后需重新签名。使用本地 ad-hoc 签名，无需开发者证书。
    execFileSync('/usr/bin/codesign', ['--force', '--deep', '--sign', '-', bundle])
    execFileSync('/usr/bin/codesign', ['--verify', '--deep', bundle])
    rmSync(cache, { recursive: true, force: true })
    renameSync(bundle, cache)
    return executable
  }
  finally {
    rmSync(temp, { recursive: true, force: true })
  }
}
