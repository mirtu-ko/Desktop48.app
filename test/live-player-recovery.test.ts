import type { ComputedRef } from 'vue'
import { readFileSync } from 'node:fs'
import { parse } from '@vue/compiler-sfc'
import { useIntervalFn } from '@vueuse/core'
import ts from 'typescript'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { computed, effectScope, nextTick, ref, watch } from 'vue'
import { useStreamRetry } from '../src/renderer/src/composables/use-stream-retry'
import {
  getStreamRetryDelay,
  isEndedLiveDetail,
  isLiveEndedMessage,
  isLiveRemovedMessage,
  isRetryableStreamError,
  isRiskCooldownError,
} from '../src/renderer/src/utils/live-stream'

// 使用组件中的真实恢复函数和 watcher，在 Node 中替换播放器与 IPC，保留 Vue 响应式和定时器。
const source = readFileSync(new URL('../src/renderer/src/components/player/LivePlayer.vue', import.meta.url), 'utf8')
const { descriptor } = parse(source)
const script = ts.createSourceFile('LivePlayer.ts', descriptor.scriptSetup!.content, ts.ScriptTarget.Latest, true, ts.ScriptKind.TS)
const bindings = new Set([
  'retry',
  'retryCountdownNow',
  'retryCountdown',
  'riskRetryAt',
  'riskRetrySeconds',
  'STALL_TIMEOUT_MS',
  'stallRecovering',
  'stallRetries',
  'stallTimer',
])
const functions = new Set([
  'scheduleSessionRetry',
  'markLoadFailed',
  'clearLoadFailure',
  'shortCircuitIfOffline',
  'stopStallTimer',
  'armStallWatchdog',
  'retryAfterStall',
  'recoverStream',
  'rebuildMedia',
  'mountPlayer',
])
const recoveryCode = script.statements.filter((statement) => {
  if (ts.isFunctionDeclaration(statement))
    return !!statement.name && functions.has(statement.name.text)
  if (ts.isVariableStatement(statement)) {
    return statement.declarationList.declarations.some(declaration =>
      ts.isIdentifier(declaration.name) && bindings.has(declaration.name.text))
  }
  return ts.isExpressionStatement(statement)
    && ts.isCallExpression(statement.expression)
    && statement.expression.expression.getText(script) === 'watch'
    && statement.expression.arguments[0]?.getText(script) === 'riskRetryAt'
}).map(statement => statement.getText(script)).join('\n')

interface RecoveryControls {
  retry: ReturnType<typeof useStreamRetry>
  riskRetrySeconds: ComputedRef<number | null>
  armStallWatchdog: () => void
  recoverStream: () => Promise<void>
  retryAfterStall: () => Promise<void>
  rebuildMedia: () => void
  stopStallTimer: () => void
}

// eslint-disable-next-line no-new-func
const createControls = new Function('dependencies', `
  const {
    computed, ref, watch, useIntervalFn, useStreamRetry,
    getStreamRetryDelay, isEndedLiveDetail, isLiveEndedMessage, isLiveRemovedMessage,
    isRetryableStreamError, isRiskCooldownError,
    mediaLoading, loadFailureKind, player, fetchLiveDetail, resolveStream,
  } = dependencies;
  const isManuallyUnmounted = ref(false);
  const liveEnded = ref(false);
  const loadFailed = computed(() => loadFailureKind.value !== null);
  const isOnline = ref(true);
  const realName = ref('测试主播');
  const chatroomId = ref('');
  const localPlaybackUrl = ref('');
  const props = { source: 'bilibili' };
  const trackEvent = () => {};
  const debugLog = () => {};
  const releaseSleepBlocker = () => {};
  const finishLiveEnded = () => { liveEnded.value = true; };
  const closeUnavailableLive = () => { isManuallyUnmounted.value = true; };
  const ElMessage = { error: () => {} };
  const handleRetryExhausted = () => markLoadFailed('stream');
  const session = {
    fetchLiveDetail,
    applyLiveDetail: () => {},
    refreshChatroomId: () => {},
    stopStreamNow: () => {},
    restartLiveStream: async () => {
      rebuildMedia();
      await resolveStream();
      localPlaybackUrl.value += '/next';
      return true;
    },
  };
  watch(localPlaybackUrl, mountPlayer);
  ${ts.transpile(recoveryCode, { target: ts.ScriptTarget.ES2022 })}
  return {
    retry, riskRetrySeconds, armStallWatchdog, recoverStream,
    retryAfterStall, rebuildMedia, stopStallTimer,
  };
`) as (dependencies: Record<string, unknown>) => RecoveryControls

const scopes: ReturnType<typeof effectScope>[] = []
const riskError = new Error('B 站接口触发风控，约 60 秒后重试')

function setup() {
  const scope = effectScope()
  scopes.push(scope)
  const mediaLoading = ref(true)
  const loadFailureKind = ref<string | null>(null)
  const fetchLiveDetail = vi.fn(async () => ({ playStreamPath: '', review: false }))
  const resolveStream = vi.fn(async () => {})
  const player = {
    setupPlayer: vi.fn(() => true),
    destroyPlayer: vi.fn(),
    resetMediaElement: vi.fn(),
  }
  const controls = scope.run(() => createControls({
    computed,
    ref,
    watch,
    useIntervalFn,
    useStreamRetry,
    getStreamRetryDelay,
    isEndedLiveDetail,
    isLiveEndedMessage,
    isLiveRemovedMessage,
    isRetryableStreamError,
    isRiskCooldownError,
    mediaLoading,
    loadFailureKind,
    player,
    fetchLiveDetail,
    resolveStream,
  }))!
  return { ...controls, scope, mediaLoading, loadFailureKind, fetchLiveDetail, resolveStream, player }
}

beforeEach(() => {
  vi.useFakeTimers()
  vi.spyOn(console, 'error').mockImplementation(() => {})
})

afterEach(() => {
  for (const scope of scopes.splice(0))
    scope.stop()
  vi.clearAllTimers()
  vi.useRealTimers()
  vi.restoreAllMocks()
})

describe('livePlayer 起播看门狗与风控恢复', () => {
  it('旧起播计时器不会中断冷却，冷却完成后恢复并为新播放器重新计时', async () => {
    const state = setup()
    state.resolveStream.mockRejectedValueOnce(riskError)
    state.armStallWatchdog()
    state.retry.schedule()
    await vi.advanceTimersByTimeAsync(2000)
    expect(state.riskRetrySeconds.value).toBe(60)

    await vi.advanceTimersByTimeAsync(15_000)
    expect(state.riskRetrySeconds.value).toBe(45)
    expect(state.loadFailureKind.value).toBeNull()
    expect(state.resolveStream).toHaveBeenCalledTimes(1)

    await vi.advanceTimersByTimeAsync(45_000)
    expect(state.riskRetrySeconds.value).toBeNull()
    expect(state.resolveStream).toHaveBeenCalledTimes(2)
    expect(state.player.setupPlayer).toHaveBeenCalledTimes(1)
    await vi.advanceTimersByTimeAsync(14_999)
    expect(state.resolveStream).toHaveBeenCalledTimes(2)
    await vi.advanceTimersByTimeAsync(1)
    expect(state.resolveStream).toHaveBeenCalledTimes(3)
  })

  it('进入冷却会暂停旧看门狗，等待期间重复武装也不会触发恢复', async () => {
    const state = setup()
    state.armStallWatchdog()
    state.retry.schedule(riskError)
    await nextTick()
    state.armStallWatchdog()
    await vi.advanceTimersByTimeAsync(59_999)
    expect(state.resolveStream).not.toHaveBeenCalled()
    expect(state.loadFailureKind.value).toBeNull()
    await vi.advanceTimersByTimeAsync(1)
    expect(state.resolveStream).toHaveBeenCalledTimes(1)
  })

  it('起播看门狗主动恢复遇到风控时进入冷却重试', async () => {
    const state = setup()
    state.resolveStream.mockRejectedValueOnce(riskError)
    state.armStallWatchdog()
    await vi.advanceTimersByTimeAsync(15_000)
    expect(state.riskRetrySeconds.value).toBe(60)
    expect(state.loadFailureKind.value).toBeNull()
    await vi.advanceTimersByTimeAsync(60_000)
    expect(state.resolveStream).toHaveBeenCalledTimes(2)
    expect(state.player.setupPlayer).toHaveBeenCalledTimes(1)
  })

  it('手动重试遇到风控时等待冷却，挂载新播放器后只有一个起播计时器', async () => {
    const state = setup()
    state.resolveStream.mockRejectedValueOnce(riskError)
    await state.retryAfterStall()
    await nextTick()
    expect(state.riskRetrySeconds.value).toBe(60)
    expect(state.loadFailureKind.value).toBeNull()
    await vi.advanceTimersByTimeAsync(60_000)
    expect(state.resolveStream).toHaveBeenCalledTimes(2)
    expect(vi.getTimerCount()).toBe(1)
  })

  it('详情请求尚未完成时旧起播计时器已停止', async () => {
    const state = setup()
    let finishDetail!: (detail: { playStreamPath: string, review: boolean }) => void
    state.fetchLiveDetail.mockImplementationOnce(() => new Promise((resolve) => {
      finishDetail = resolve
    }))
    state.armStallWatchdog()
    const recovering = state.recoverStream()
    await vi.advanceTimersByTimeAsync(15_000)
    expect(state.fetchLiveDetail).toHaveBeenCalledTimes(1)
    expect(state.loadFailureKind.value).toBeNull()
    finishDetail({ playStreamPath: '', review: false })
    await recovering
    expect(state.resolveStream).toHaveBeenCalledTimes(1)
  })

  it('普通静默起播卡顿仍只自动恢复一次，再次超时进入失败卡', async () => {
    const state = setup()
    state.armStallWatchdog()
    await vi.advanceTimersByTimeAsync(15_000)
    expect(state.resolveStream).toHaveBeenCalledTimes(1)
    await vi.advanceTimersByTimeAsync(15_000)
    expect(state.resolveStream).toHaveBeenCalledTimes(1)
    expect(state.loadFailureKind.value).toBe('stream')
  })

  it('播放器销毁时撤销起播看门狗，组件作用域结束时清理倒计时', async () => {
    const state = setup()
    state.armStallWatchdog()
    state.rebuildMedia()
    await vi.advanceTimersByTimeAsync(15_000)
    expect(state.fetchLiveDetail).not.toHaveBeenCalled()
    state.retry.schedule(riskError)
    await nextTick()
    expect(vi.getTimerCount()).toBe(2)
    state.stopStallTimer()
    state.retry.clearTimer()
    state.scope.stop()
    expect(vi.getTimerCount()).toBe(0)
  })
})
