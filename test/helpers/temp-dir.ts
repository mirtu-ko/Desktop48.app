import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach } from 'vitest'

const createdDirs: string[] = []

/** 创建唯一临时目录，并在当前测试结束后自动删除（避免长期残留 /T/desktop48-*） */
export function createTempDir(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix))
  createdDirs.push(dir)
  return dir
}

afterEach(() => {
  for (const dir of createdDirs.splice(0))
    rmSync(dir, { recursive: true, force: true })
})
