/**
 * 渲染层事件总线：全局单例，只承载少量「跨组件广播」事件。
 *
 * 不用 mitt：它的泛型要求 `Events` 带 `[key: string]: unknown` 兜底才能编译，
 * 而带了兜底事件名写错就不报错——等于放弃类型检查（见 test/event-bus.test.ts）。
 *
 * 约定：
 * - 新增事件在下方的 `Events` 登记（含用途与收发两端）；
 * - 无参数事件声明为 `void`，发射时不传第二参；
 * - 订阅方卸载时 `off`（或用返回的取消函数），避免 KeepAlive 页面重复订阅；
 * - 回调异常向上冒泡，总线不静默吞错，无法保证不出错的订阅方自行 catch。
 */

export interface Events {
  /** 浮窗放流失败（流不存在/直播下架），参数为 liveId；Lives 页摘掉该条并同步移除共享直播状态中的同场直播（不整页重拉） */
  'live-unavailable': string
  /**
   * 请求刷新直播列表（发射点：App.vue 双击底部 Dock 的直播项）。
   * 订阅方：pages/Lives.vue —— 刷新当前可见列表（直播 / 回放），与双击左上角 tab 同效
   */
  'lives-refresh': void
  /**
   * 成员数据库已更新（发射点：services/apis.ts 的 syncInfo 落库之后）。
   * 订阅方：stores/member-tree.ts —— 作废成员树缓存并重拉，让 keep-alive 常驻的页面
   * （如回放页的成员筛选器）也能选到新增成员
   */
  'members-updated': void
}

type EventName = keyof Events

/** 事件回调：void 事件对应 `(payload: void) => void`，零参箭头函数可直接传入 */
type Handler<K extends EventName> = (payload: Events[K]) => void

/** 无参数事件发射时不允许再传第二参 */
type EmitArgs<K extends EventName> = Events[K] extends void ? [] : [payload: Events[K]]

/** 事件名 → 订阅者集合。用 Map 而不是对象字面量，避免 'constructor' 这类原型链键名 */
const handlers = new Map<EventName, Set<Handler<EventName>>>()

/** 订阅事件；返回取消订阅函数（等价于再调一次 off） */
function on<K extends EventName>(event: K, handler: Handler<K>): () => void {
  let set = handlers.get(event)
  if (!set) {
    set = new Set()
    handlers.set(event, set)
  }
  set.add(handler as Handler<EventName>)
  return () => off(event, handler)
}

/** 取消订阅：只移除这一份回调，其他订阅者不受影响 */
function off<K extends EventName>(event: K, handler: Handler<K>): void {
  const set = handlers.get(event)
  if (!set)
    return
  set.delete(handler as Handler<EventName>)
  // 没人订阅就删掉整条记录，长时间运行的窗口不会攒空集合
  if (set.size === 0)
    handlers.delete(event)
}

/**
 * 发射事件。
 *
 * 遍历订阅者快照：回调里 `off` 自己或新订阅都不会打乱本次分发
 * （Set 遍历中被修改会让后面的订阅者被跳过或重复收到）。
 */
function emit<K extends EventName>(event: K, ...args: EmitArgs<K>): void {
  const set = handlers.get(event)
  if (!set)
    return
  for (const handler of [...set])
    (handler as (...params: EmitArgs<K>) => void)(...args)
}

const eventBus = { emit, on, off }

export default eventBus
