/**
 * 异步互斥：runExclusive 传入的临界区不与其它调用交错，后到的排队等前一个结束。
 * 前一个抛错不影响后续调用（队列只等它 settle）。
 */
export function createMutex() {
  let tail: Promise<unknown> = Promise.resolve()
  return function runExclusive<T>(task: () => Promise<T> | T): Promise<T> {
    const result = tail.then(task, task)
    tail = result.then(() => {}, () => {})
    return result
  }
}

/**
 * 保序有界并发映射：最多 limit 个任务在途，结果按输入顺序返回。
 * 任一任务抛错即整体拒绝（`Promise.all` 立即 reject）：failed 置位后其余 worker 不再取
 * 新条目，已在途的任务不会被取消，其后续结果一并丢弃。
 */
export async function mapWithConcurrency<T, R>(items: T[], limit: number, task: (item: T) => Promise<R>): Promise<R[]> {
  const results: R[] = Array.from<R>({ length: items.length })
  let cursor = 0
  let failed = false
  const workers = Array.from({ length: Math.min(limit, items.length) }, async () => {
    while (!failed) {
      const index = cursor++
      if (index >= items.length)
        return
      try {
        results[index] = await task(items[index])
      }
      catch (error) {
        failed = true
        throw error
      }
    }
  })
  await Promise.all(workers)
  return results
}
