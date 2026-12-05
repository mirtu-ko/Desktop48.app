export const STREAM_SERVER_HOST = '127.0.0.1'

/**
 * 首选固定端口：IANA 未分配段（39300-39399 全段空白），避开 8080 这类被 Tomcat/容器/内网穿透
 * 长期占坑的注册端口，也避开 macOS AirPlay 的 5000/7000。端口对渲染层透明（地址经 IPC 下发），
 * 保留固定段只是为了日志里端口可预测、方便按端口排查。
 */
export const STREAM_SERVER_PREFERRED_PORTS = [39300, 39301, 39302, 39303] as const

/**
 * 0 = 交给系统分配临时端口。固定段整段被系统保留时（win32 上 Hyper-V/WSL2/Docker 常见）唯一的兜底，
 * 也是判定「是不是进程本身没有 bind 权限」的探针：连它都失败就不是端口问题。
 */
export const STREAM_SERVER_EPHEMERAL_PORT = 0

let serverPort: number | null = null

/** 按优先级展开的候选端口；末尾一定带 0 */
export function buildPortCandidates(): number[] {
  return [...STREAM_SERVER_PREFERRED_PORTS, STREAM_SERVER_EPHEMERAL_PORT]
}

/** 实际监听端口；未就绪时抛错，避免把「以为在 39300」的地址交给播放器 */
export function getStreamServerPort(): number {
  if (serverPort === null)
    throw new Error('本地流媒体服务尚未就绪')
  return serverPort
}

export function isStreamServerReady(): boolean {
  return serverPort !== null
}

export function setStreamServerPort(port: number): void {
  serverPort = port
}

/** 停服、运行期故障或测试时复位端口状态；下一次 getLocalStreamReady() 会重新绑定 */
export function resetStreamServerState(): void {
  serverPort = null
}
