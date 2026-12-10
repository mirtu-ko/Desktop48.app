/**
 * 任务注册表，两类状态：快照表（渲染端刷新后经 List 恢复，直到显式 Remove 才删）与占用表
 * （同一 liveId 上一进程须完全退出并写完文件尾后才能重启，避免两个 ffmpeg 同写一个文件）。
 *
 * 占用表按「凭据」校验：claim() 返回的 TaskClaim 是唯一一任占用的身份，release / markStopping /
 * markFinish / markError 都要回传它。旧进程迟到的 close、error 回调（同 liveId 已被新任务接管）
 * 因此自行失效，不会抹掉新占用的登记或新任务的快照。
 */

/** 某 liveId 对一个 ffmpeg 进程及其输出文件的占用 */
export interface TaskClaim {
  filePath: string
  /** 进程完全退出（含写文件尾）后 resolve */
  close: Promise<void>
  /** 已请求停止：进程正在收尾，此时允许后续启动等它退出后重启 */
  stopping: boolean
  /** 已自动续录次数（分段数 - 1）；续录沿用同一凭据，旧分段的迟到回调靠 activeProcess 区分 */
  attempts: number
}

export interface TaskSnapshot {
  liveId: string
  url: string
  filename: string
  filePath: string
  saveDirectory: string
  status: 'running' | 'finish' | 'error'
  startedAt: number
  error?: string
}

export class TaskRegistry {
  private readonly snapshots = new Map<string, TaskSnapshot>()
  private readonly claims = new Map<string, TaskClaim>()

  list(): TaskSnapshot[] {
    return Array.from(this.snapshots.values())
  }

  get(liveId: string): TaskSnapshot | undefined {
    return this.snapshots.get(liveId)
  }

  put(snapshot: TaskSnapshot): void {
    this.snapshots.set(snapshot.liveId, snapshot)
  }

  remove(liveId: string): void {
    this.snapshots.delete(liveId)
  }

  /** 正常结束（含用户 stop）记为 finish；快照不存在或凭据已失效时静默跳过 */
  markFinish(liveId: string, claim: TaskClaim): void {
    const snapshot = this.claimedSnapshot(liveId, claim)
    if (snapshot)
      snapshot.status = 'finish'
  }

  markError(liveId: string, claim: TaskClaim, message: string): void {
    const snapshot = this.claimedSnapshot(liveId, claim)
    if (snapshot) {
      snapshot.status = 'error'
      snapshot.error = message
    }
  }

  /** 登记占用：同一 liveId 同时只允许一个；返回凭据，后续释放/标记须原样回传 */
  claim(liveId: string, filePath: string, close: Promise<void>): TaskClaim {
    const claim: TaskClaim = { filePath, close, stopping: false, attempts: 0 }
    this.claims.set(liveId, claim)
    return claim
  }

  /** 续录：同一任占用换新进程与新分段路径（凭据身份不变），续录次数 +1 */
  resumeClaim(claim: TaskClaim, filePath: string, close: Promise<void>): void {
    claim.filePath = filePath
    claim.close = close
    claim.attempts += 1
  }

  /** 该凭据是否仍是这个 liveId 的当前占用（旧进程的迟到回调据此自证失效） */
  isCurrentClaim(liveId: string, claim: TaskClaim): boolean {
    return this.claims.get(liveId) === claim
  }

  /** 快照也要按凭据认：新任务接管后，旧任务不得改它的状态 */
  private claimedSnapshot(liveId: string, claim: TaskClaim): TaskSnapshot | undefined {
    return this.isCurrentClaim(liveId, claim) ? this.snapshots.get(liveId) : undefined
  }

  getClaim(liveId: string): TaskClaim | undefined {
    return this.claims.get(liveId)
  }

  /** 该输出路径是否已被在跑的进程占用——文件落盘前磁盘上还查不到，冲突判定必须一并看这里 */
  isPathClaimed(filePath: string): boolean {
    for (const claim of this.claims.values()) {
      if (claim.filePath === filePath)
        return true
    }
    return false
  }

  /** 标记已请求停止：进程正在收尾，放行后续启动的等待（凭据已失效则忽略） */
  markStopping(liveId: string, claim: TaskClaim): void {
    if (this.isCurrentClaim(liveId, claim))
      claim.stopping = true
  }

  /** 释放占用（进程已退出 / spawn 失败）；凭据已失效时静默忽略，避免删掉接任的新占用 */
  release(liveId: string, claim: TaskClaim): void {
    if (this.isCurrentClaim(liveId, claim))
      this.claims.delete(liveId)
  }
}
