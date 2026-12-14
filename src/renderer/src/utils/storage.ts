export function readStoredRaw(key: string): string | null {
  try {
    return globalThis.localStorage?.getItem(key) ?? null
  }
  catch {
    return null
  }
}

export function writeStoredRaw(key: string, value: string): void {
  try {
    globalThis.localStorage?.setItem(key, value)
  }
  catch {}
}

export function readStoredJson<T>(key: string): Partial<T> | null {
  const raw = readStoredRaw(key)
  if (!raw)
    return null
  try {
    const parsed: unknown = JSON.parse(raw)
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed))
      return null
    return parsed as Partial<T>
  }
  catch {
    return null
  }
}

export function writeStoredJson(key: string, value: unknown): void {
  try {
    writeStoredRaw(key, JSON.stringify(value))
  }
  catch {}
}
