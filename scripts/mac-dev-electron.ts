import { execFileSync, spawnSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import { copyFileSync, cpSync, existsSync, readFileSync, rmSync } from 'node:fs'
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
  const revision = createHash('sha256').update(JSON.stringify(identity)).update(readFileSync(icon)).digest('hex').slice(0, 12)
  const cache = join(root, 'node_modules/.cache', `desktop48-electron-${version}-${process.arch}-${revision}`, `${name}.app`)
  const executable = join(cache, 'Contents/MacOS/Electron')
  if (existsSync(executable) && spawnSync('/usr/bin/codesign', ['--verify', '--deep', cache]).status === 0)
    return executable

  rmSync(cache, { recursive: true, force: true })
  cpSync(join(dist, 'Electron.app'), cache, { recursive: true, verbatimSymlinks: true })
  const plist = join(cache, 'Contents/Info.plist')
  for (const [key, value] of Object.entries(identity))
    execFileSync('/usr/bin/plutil', ['-replace', key, '-string', value, plist])
  copyFileSync(icon, join(cache, 'Contents/Resources', identity.CFBundleIconFile))
  execFileSync('/usr/bin/codesign', ['--force', '--deep', '--sign', '-', cache])
  execFileSync('/usr/bin/codesign', ['--verify', '--deep', cache])
  return executable
}
