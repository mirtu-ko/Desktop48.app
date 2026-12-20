<script setup lang="ts">
import type { GiftPendingReview, LiveGift, LiveGiftCatalog, LiveGiftQuantities, LiveGiftResult, RoomGiftCatalog, RoomGiftResult } from '@common/live-gift'
import { giftOrderIssue, MAX_LIVE_GIFT_QUANTITY, MAX_ROOM_GIFT_QUANTITY } from '@common/live-gift'
import MediaIcon from '@renderer/components/ui/MediaIcon.vue'
import { pocketAuthErrorMessage } from '@renderer/stores/pocket-auth'
import Tools from '@renderer/utils/tools'
import { useEventListener, useResizeObserver } from '@vueuse/core'
import { computed, nextTick, onMounted, onScopeDispose, ref, shallowRef } from 'vue'

/**
 * 直播与房间共用同一套礼物面板。直播传 liveId；房间传 kind="room" 与 channelId。
 * 两种业务的目录、送礼接口和数量策略不同，但展示、确认、待核对解除流程一致。
 */
const props = defineProps<{
  kind?: 'live' | 'room'
  liveId?: string
  channelId?: string
  account: string
  nickname: string
  canSend: boolean
}>()
const emit = defineEmits<{ close: [] }>()
const stage = ref<'loading' | 'choose' | 'confirm' | 'sending' | 'error' | 'submit-error' | 'result' | 'review'>('loading')
const catalog = shallowRef<LiveGiftCatalog | RoomGiftCatalog>()
const category = ref('')
const selected = shallowRef<LiveGift>()
const limits = shallowRef<LiveGiftQuantities>()
const count = ref('1')
const error = ref('')
const result = shallowRef<LiveGiftResult | RoomGiftResult>()
const pendingReview = shallowRef<GiftPendingReview>()
const clearingReview = ref(false)
const consumeReminder = ref('')
const consumeRemember = ref(false)
const giftBalance = ref<number>()
const balanceLoaded = ref(false)
const failedImages = ref(new Set<string>())
const balanceFormat = new Intl.NumberFormat(undefined, { maximumSignificantDigits: 17 })
const categories = computed(() => [...new Set(catalog.value?.gifts.map(g => g.category))])
const gifts = computed(() => catalog.value?.gifts.filter(g => g.category === category.value) ?? [])
const isRoom = computed(() => props.kind === 'room')
const targetId = computed(() => isRoom.value ? props.channelId ?? '' : props.liveId ?? '')
const maxQuantity = computed(() => isRoom.value ? MAX_ROOM_GIFT_QUANTITY : MAX_LIVE_GIFT_QUANTITY)
const quantity = computed(() => /^\d+$/.test(count.value) ? Number(count.value) : 0)
const balancePending = computed(() => !balanceLoaded.value && !!selected.value && !selected.value.pocket)
const issue = computed(() => {
  if (!catalog.value || !selected.value || !limits.value)
    return ''
  return giftOrderIssue(selected.value, quantity.value, limits.value, giftBalance.value, {
    balancePending: balancePending.value,
    maxQuantity: maxQuantity.value,
  })
})
const cost = computed(() => {
  const gift = selected.value
  if (!gift || !quantity.value)
    return ''
  return gift.pocket ? `背包 × ${quantity.value}` : `${(gift.price * quantity.value).toLocaleString()} 鸡腿`
})
const sending = computed(() => stage.value === 'sending')
const hasOrder = computed(() => sending.value || stage.value === 'result' || stage.value === 'submit-error')
const cancelButton = ref<HTMLButtonElement | null>(null)
const panel = ref<HTMLElement | null>(null)
const summary = ref<HTMLElement | null>(null)
const fits = ref(false)
function measure() {
  const el = panel.value
  const box = el?.getBoundingClientRect()
  // 矮窗不靠裁切隐藏确认操作：面板有任一滚动溢出或越出视口，就暂不允许提交。
  fits.value = !!el && !!box && box.height > 0 && box.top >= 0 && box.bottom <= window.innerHeight
    && box.left >= 0 && box.right <= window.innerWidth
    && el.scrollHeight <= el.clientHeight && el.scrollWidth <= el.clientWidth
}
useResizeObserver([panel, summary], measure)
useEventListener(window, 'resize', measure)
const ready = ref(false)
let readyTimer: ReturnType<typeof setTimeout> | undefined
onScopeDispose(() => clearTimeout(readyTimer))
defineExpose({ sending, hasOrder })

function dismiss() {
  if (sending.value)
    return
  if (consumeReminder.value) {
    consumeReminder.value = ''
    consumeRemember.value = false
    stage.value = 'confirm'
    return
  }
  if (stage.value === 'confirm')
    stage.value = 'choose'
  else
    emit('close')
}
useEventListener(window, 'keydown', (event) => {
  if (event.key === 'Escape')
    dismiss()
})

function showCategory(name: string) {
  category.value = name
  selected.value = undefined
  limits.value = undefined
  error.value = ''
}

async function load() {
  stage.value = 'loading'
  ready.value = false
  clearTimeout(readyTimer)
  result.value = undefined
  pendingReview.value = undefined
  consumeReminder.value = ''
  consumeRemember.value = false
  giftBalance.value = undefined
  balanceLoaded.value = false
  catalog.value = undefined
  showCategory('')
  const account = props.account
  const kind = isRoom.value ? 'room' : 'live'
  const target = targetId.value
  const stale = () => account !== props.account || target !== targetId.value || kind !== (isRoom.value ? 'room' : 'live')
  try {
    // 先读本地待核对记录：不依赖网络或钱包接口，也不会因后端不可用而丢失阻断提示。
    const review = await window.mainAPI.pocketGetLiveGiftReview(account)
    if (stale())
      return
    if (review) {
      pendingReview.value = review
      stage.value = 'review'
      return
    }
    let data: LiveGiftCatalog | RoomGiftCatalog
    if (kind === 'room') {
      const roomData = await window.mainAPI.pocketGetRoomGifts(target)
      if (stale())
        return
      if (roomData.account !== account || roomData.channelId !== target)
        throw new Error('房间或账号已变化，请重新打开礼物面板')
      data = roomData
    }
    else {
      const liveData = await window.mainAPI.pocketGetLiveGifts(target)
      if (stale())
        return
      if (liveData.account !== account || liveData.liveId !== target)
        throw new Error('直播或账号已变化，请重新打开礼物面板')
      data = liveData
    }
    if (!data.gifts.length)
      throw new Error(kind === 'room' ? '当前房间暂无可赠送的普通礼物' : '本场暂无可赠送的普通礼物')
    catalog.value = data
    showCategory(data.gifts[0].category)
    stage.value = 'choose'
    // 钱包查询不参与目录加载：慢或失败都不挡浏览，也不挡不依赖余额的背包礼物。
    void refreshBalance(account, target, data)
  }
  catch (e) {
    error.value = pocketAuthErrorMessage(e)
    stage.value = 'error'
  }
}
onMounted(load)

async function refreshBalance(account: string, target: string, snapshot: LiveGiftCatalog | RoomGiftCatalog) {
  let value: number | undefined
  try {
    value = await window.mainAPI.pocketGetLiveGiftBalance(account)
  }
  catch {
    // 普通钱包故障返回 undefined；登录过期由全局登录态处理。这里只落地“余额暂不可用”。
  }
  if (account !== props.account || target !== targetId.value || catalog.value !== snapshot)
    return
  giftBalance.value = value
  balanceLoaded.value = true
}

function retryBalance() {
  if (!catalog.value || !balanceLoaded.value)
    return
  balanceLoaded.value = false
  giftBalance.value = undefined
  void refreshBalance(props.account, targetId.value, catalog.value)
}

let selection = 0
async function select(gift: LiveGift) {
  const request = ++selection
  selected.value = gift
  count.value = '1'
  limits.value = undefined
  error.value = ''
  try {
    const data = isRoom.value
      ? await window.mainAPI.pocketGetRoomGiftQuantities(gift.id)
      : await window.mainAPI.pocketGetLiveGiftQuantities(gift.id)
    if (request !== selection || selected.value !== gift)
      return
    limits.value = data
    count.value = String(data.choices[0] ?? 1)
  }
  catch (e) {
    if (request === selection && selected.value === gift)
      error.value = pocketAuthErrorMessage(e)
  }
}

function beginConfirm() {
  if (!props.canSend || !catalog.value || !limits.value || issue.value || balancePending.value)
    return
  if (catalog.value.verificationIssue) {
    error.value = catalog.value.verificationIssue
    stage.value = 'error'
    return
  }
  consumeReminder.value = ''
  consumeRemember.value = false
  stage.value = 'confirm'
  ready.value = false
  clearTimeout(readyTimer)
  readyTimer = setTimeout(() => {
    ready.value = true
  }, 400)
  void nextTick(() => {
    panel.value?.scrollTo(0, 0)
    measure()
    cancelButton.value?.focus({ preventScroll: true })
  })
}

async function submitSend(room: LiveGiftCatalog | RoomGiftCatalog, gift: LiveGift) {
  if (isRoom.value) {
    const target = room as RoomGiftCatalog
    result.value = await window.mainAPI.pocketSendRoomGift({
      account: target.account,
      channelId: target.channelId,
      memberId: target.memberId,
      giftId: gift.id,
      name: gift.name,
      price: gift.price,
      pocket: gift.pocket,
      quantity: quantity.value,
    })
  }
  else {
    result.value = await window.mainAPI.pocketSendLiveGift({
      account: room.account,
      liveId: (room as LiveGiftCatalog).liveId,
      memberId: room.memberId,
      giftId: gift.id,
      name: gift.name,
      price: gift.price,
      pocket: gift.pocket,
      quantity: quantity.value,
    })
  }
  consumeReminder.value = ''
  consumeRemember.value = false
  pendingReview.value = result.value.status === 'uncertain' ? result.value.pendingReview : undefined
  stage.value = 'result'
}

async function confirmSend(event: MouseEvent) {
  measure()
  if (!fits.value || !ready.value || !props.canSend || event.detail > 1)
    return
  const gift = selected.value
  const room = catalog.value
  if (stage.value !== 'confirm' || !room || !gift || !limits.value || issue.value)
    return
  stage.value = 'sending'
  try {
    const reminder = await window.mainAPI.pocketCheckGiftConsumeReminder(room.account)
    if (reminder) {
      consumeReminder.value = reminder
      consumeRemember.value = false
      stage.value = 'confirm'
      return
    }
    await submitSend(room, gift)
  }
  catch (e) {
    consumeReminder.value = ''
    consumeRemember.value = false
    error.value = pocketAuthErrorMessage(e)
    stage.value = 'submit-error'
  }
}

function cancelConsumeReminder() {
  if (sending.value)
    return
  consumeReminder.value = ''
  consumeRemember.value = false
  stage.value = 'confirm'
}

async function acceptConsumeReminder() {
  const gift = selected.value
  const room = catalog.value
  measure()
  if (!fits.value || !ready.value || !props.canSend || !consumeReminder.value || sending.value || !room || !gift)
    return
  stage.value = 'sending'
  try {
    if (consumeRemember.value)
      await window.mainAPI.pocketRememberGiftConsumeReminder(room.account)
    await submitSend(room, gift)
  }
  catch (e) {
    consumeReminder.value = ''
    consumeRemember.value = false
    error.value = pocketAuthErrorMessage(e)
    stage.value = 'submit-error'
  }
}

async function confirmReviewed() {
  const review = pendingReview.value
  if (!review || clearingReview.value)
    return
  clearingReview.value = true
  try {
    await window.mainAPI.pocketClearLiveGiftReview(props.account, review.id)
    await load()
  }
  catch (e) {
    error.value = pocketAuthErrorMessage(e)
    stage.value = 'error'
  }
  finally {
    clearingReview.value = false
  }
}

function imageUrl(path: string) {
  return Tools.sourceUrl(/^(?:https?:\/\/|\/)/i.test(path) ? path : `/${path}`)
}
</script>

<template>
  <section
    ref="panel"
    class="gift-panel"
    :class="{ 'gift-panel--room': isRoom, 'is-confirm': !isRoom && (stage === 'confirm' || sending) }"
    role="dialog"
    :aria-label="isRoom ? '房间送礼' : '直播送礼'"
    @dblclick.stop
  >
    <header>
      <MediaIcon name="gift" />
      <strong>{{ stage === 'confirm' || stage === 'sending' ? '确认赠送' : stage === 'review' ? '待核对' : '送礼物' }}</strong>
      <span v-if="catalog && stage === 'choose'" class="recipient ellipsis" :title="catalog.memberName">给 {{ catalog.memberName }}</span>
      <button
        type="button"
        class="close detail-close"
        aria-label="关闭礼物面板"
        :disabled="sending"
        @click="emit('close')"
      >
        <MediaIcon name="close" :size="14" />
      </button>
    </header>

    <div v-if="stage === 'loading' || stage === 'error' || stage === 'submit-error'" class="state" role="status">
      <span>{{ stage === 'loading' ? '正在加载礼物…' : error }}</span>
      <button v-if="stage !== 'loading' && canSend" class="secondary" @click="load">
        重新加载
      </button>
    </div>

    <div v-else-if="stage === 'review' && pendingReview" class="state state--review" role="alert">
      <MediaIcon name="gift" />
      <strong>上一笔赠送结果待确认</strong>
      <span>{{ pendingReview.giftName }} × {{ pendingReview.quantity }} · 给 {{ pendingReview.memberName }}</span>
      <small>
        请先在口袋48 App 核对送礼记录和余额。结果未确认前，本账号暂时不能继续送礼；确认记录后再手动解除限制。
      </small>
      <div class="actions">
        <button class="primary" :disabled="clearingReview" @click="confirmReviewed">
          {{ clearingReview ? '正在解除…' : '我已核对，解除限制' }}
        </button>
      </div>
    </div>

    <template v-else-if="catalog && stage === 'choose'">
      <nav aria-label="礼物分类" class="no-scrollbar">
        <button v-for="name in categories" :key="name" :aria-pressed="name === category" @click="showCategory(name)">
          {{ name }}
        </button>
      </nav>
      <div :key="category" class="grid">
        <button
          v-for="gift in gifts"
          :key="`${gift.id}:${gift.pocket ? 1 : 0}`"
          class="item"
          :aria-pressed="selected === gift"
          :disabled="!!gift.restriction"
          :title="gift.restriction || gift.name"
          @click="select(gift)"
        >
          <img
            v-if="gift.image && !failedImages.has(gift.image)"
            :src="imageUrl(gift.image)"
            loading="lazy"
            alt=""
            referrerpolicy="no-referrer"
            @error="failedImages.add(gift.image)"
          >
          <MediaIcon v-else name="gift" />
          <span class="ellipsis">{{ gift.name }}</span>
          <small class="ellipsis">{{ gift.restriction || (gift.pocket ? `库存 ${gift.stock}` : `${gift.price} 鸡腿`) }}</small>
        </button>
      </div>
      <div class="quantities">
        <span v-if="!selected" class="hint">选择礼物后可设置数量</span>
        <template v-else-if="limits">
          <span>数量</span>
          <div class="presets no-scrollbar">
            <button v-for="n in limits.choices" :key="n" :aria-pressed="quantity === n" @click="count = String(n)">
              {{ n }}
            </button>
          </div>
          <label v-if="limits.custom">
            <span>自定</span>
            <input
              v-model="count"
              inputmode="numeric"
              maxlength="3"
              aria-label="自定义礼物数量"
              :title="`自定义数量，最多 ${maxQuantity} 个`"
              placeholder="自定"
              @focus="($event.target as HTMLInputElement).select()"
            >
          </label>
        </template>
        <button v-else-if="error" class="warning" @click="select(selected)">
          {{ error }} · 重试
        </button>
        <span v-else>正在获取可选数量…</span>
      </div>
      <footer>
        <div class="footer-info">
          <span v-if="giftBalance !== undefined" class="balance">余额 <b>{{ balanceFormat.format(giftBalance) }}</b> 鸡腿</span>
          <button v-else-if="balanceLoaded" type="button" class="balance-retry" @click="retryBalance">
            余额 <b>暂不可用 · 重试</b>
          </button>
          <span v-else class="balance">余额 <b>查询中…</b></span>
          <span v-if="issue" class="footer-issue ellipsis" role="alert" :title="issue">{{ issue }}</span>
        </div>
        <button class="primary" :disabled="!limits || !!issue || balancePending" @click="beginConfirm">
          {{ limits && !issue && !balancePending ? `赠送 · ${cost}` : '赠送' }}
        </button>
      </footer>
    </template>

    <div v-else-if="catalog && selected" ref="summary" class="state" aria-live="polite">
      <template v-if="stage === 'result'">
        <template v-if="result?.status === 'sent'">
          <MediaIcon name="check" class="done" />
          <strong>已向 {{ catalog.memberName }} 赠送 {{ selected.name }} × {{ quantity }}</strong>
          <span>{{ result.balance == null ? '余额暂未同步' : `余额 ${balanceFormat.format(result.balance)} 鸡腿` }}</span>
        </template>
        <template v-else>
          <strong>赠送结果待确认</strong>
          <span>请先在口袋48 App 核对余额和送礼记录，避免重复扣费。</span>
          <small v-if="pendingReview">
            {{ pendingReview.giftName }} × {{ pendingReview.quantity }} · 给 {{ pendingReview.memberName }}
          </small>
        </template>
        <div v-if="result?.status === 'uncertain' && pendingReview" class="actions">
          <button class="primary" :disabled="clearingReview" @click="confirmReviewed">
            {{ clearingReview ? '正在解除…' : '我已核对，解除限制' }}
          </button>
          <button class="secondary" :disabled="clearingReview" @click="emit('close')">
            稍后核对
          </button>
        </div>
        <button v-else class="secondary" @click="emit('close')">
          完成
        </button>
      </template>
      <template v-else>
        <img
          v-if="selected.image && !failedImages.has(selected.image)"
          :src="imageUrl(selected.image)"
          class="preview"
          alt=""
          referrerpolicy="no-referrer"
          @error="failedImages.add(selected.image)"
        >
        <strong>{{ nickname }} → {{ catalog.memberName }}</strong>
        <span>{{ selected.name }} × {{ quantity }}</span>
        <b>{{ selected.pocket ? '使用' : '共消耗' }} {{ cost }}</b>
        <template v-if="consumeReminder">
          <p class="consume-reminder" role="alert">
            {{ consumeReminder }}
          </p>
          <label class="consume-remember">
            <input v-model="consumeRemember" type="checkbox" :disabled="sending">
            <span>今日不再提醒</span>
          </label>
          <div class="actions">
            <button ref="cancelButton" class="secondary" :disabled="sending" @click="cancelConsumeReminder">
              取消
            </button>
            <button class="primary" :disabled="sending || !ready || !fits || !canSend" @click="acceptConsumeReminder">
              {{ sending ? '正在赠送…' : !fits ? '请放大窗口' : '已知晓并赠送' }}
            </button>
          </div>
        </template>
        <template v-else>
          <small>未成年人禁止消费，请理性赠送</small>
          <div class="actions">
            <button ref="cancelButton" class="secondary" :disabled="sending" @click="dismiss">
              返回
            </button>
            <button class="primary" :disabled="sending || !ready || !fits || !canSend" @click="confirmSend">
              {{ sending ? '正在赠送…' : !fits ? '请放大窗口' : '确认赠送' }}
            </button>
          </div>
        </template>
      </template>
    </div>
  </section>
</template>

<style scoped lang="scss">
@use '../../assets/css/fluid' as *;

.gift-panel {
  /* 直播窗默认深色玻璃主题；房间模式由 .gift-panel--room 整体换肤，避免依赖浮窗祖先的 token。 */
  --gift-surface: rgba(22, 22, 35, 0.97);
  --gift-ink: #fff;
  --gift-muted: #c2c1d1;
  --gift-ring: var(--player-glass-ring);
  --gift-shadow: inset 0 0 0 1px var(--gift-ring), 0 8px 32px #0004;
  --gift-button-bg: #ffffff0c;
  --gift-button-hover: var(--player-glass-hover);
  --gift-item-bg: #ffffff08;
  --gift-header-icon: var(--brand-secondary);
  --gift-icon: var(--brand-primary-light);
  --gift-price: #ffd37e;
  --gift-selected-bg: rgba(var(--brand-rgb), 0.3);
  --gift-selected-ring: var(--brand-primary-light);
  --gift-input-bg: #ffffff12;
  --gift-warning: #ffb7bd;
  --gift-primary: var(--brand-primary);
  --gift-primary-hover: var(--brand-primary-dark);
  --gift-secondary-bg: #ffffff15;
  --gift-done: #78e5b3;
  --gift-review-icon: var(--brand-secondary);

  position: absolute;
  z-index: 36;
  bottom: calc(var(--fp-control-gap) + var(--dm-compose-clearance));
  left: 50%;
  transform: translateX(-50%);
  width: min(calc(100% - 2 * var(--fp-inset)), #{fp(320px, 410px)});
  max-height: calc(100% - var(--fp-control-gap) - var(--dm-compose-clearance) - var(--fp-inset));
  box-sizing: border-box;
  display: flex;
  flex-direction: column;
  gap: fp(8px, 12px);
  padding: var(--fp-inset);
  overflow-y: auto;
  background: var(--gift-surface);
  color: var(--gift-ink);
  font-size: var(--fp-font);
  line-height: 1.4;
  border-radius: fp(14px, 18px);
  box-shadow: var(--gift-shadow);
  user-select: none;
  cursor: default;
  -webkit-app-region: no-drag;
}

button:where(:not(.detail-close)),
input {
  border: 0;
  font: inherit;
  color: inherit;
  background: transparent;
  padding: 0;
  border-radius: var(--radius-sm);
}

button {
  cursor: pointer;
  flex-shrink: 0;

  &:disabled {
    cursor: default;
    opacity: 0.48;
  }

  &:where(:not(.detail-close)):enabled:hover {
    background: var(--gift-button-hover);
  }

  &[aria-pressed='true'] {
    background: var(--gift-selected-bg);
    box-shadow: inset 0 0 0 1px var(--gift-selected-ring);
  }
}

header,
footer,
nav,
.quantities,
.presets,
.actions {
  display: flex;
  align-items: center;
  gap: var(--fp-gap);
  flex-shrink: 0;
}

header {
  padding-left: 4px;
  font-size: calc(var(--fp-font) + 1px);

  > .media-icon {
    font-size: var(--fp-icon);
    color: var(--gift-header-icon);
  }
}

strong,
b {
  font-weight: 600;
}

header strong,
.quantities span {
  flex: none;
}

.recipient,
.hint,
small {
  color: var(--gift-muted);
  font-size: var(--fp-font-sm);
}

.recipient,
.item > span,
.item > small {
  max-width: 100%;
}

.close {
  position: static;
  top: auto;
  right: auto;
  z-index: auto;
  margin-left: auto;
}

nav,
.presets {
  overflow-x: auto;
  flex-shrink: 1;
  min-width: 0;

  button {
    padding: 4px 10px;
    background: var(--gift-button-bg);
  }
}

nav {
  flex: none;
}

.grid {
  display: grid;
  grid-template-columns: repeat(4, minmax(0, 1fr));
  gap: var(--fp-gap);
  --gift-height: calc(#{fp(36px, 48px)} + 16px + 1.4 * (var(--fp-font) + var(--fp-font-sm)));
  max-height: calc(2 * var(--gift-height) + var(--fp-gap) + 1px);
  min-height: min(80px, 28vh);
  overflow-y: auto;
  overscroll-behavior: contain;
}

.item {
  display: flex;
  flex-direction: column;
  align-items: center;
  gap: 2px;
  background: var(--gift-item-bg);
  padding: 6px 2px;

  img,
  .media-icon {
    width: fp(36px, 48px);
    height: fp(36px, 48px);
    object-fit: contain;
    color: var(--gift-icon);
  }
}

.item small,
b {
  color: var(--gift-price);
  font-variant-numeric: tabular-nums;
}

.quantities {
  padding-inline: 3px;
  min-height: calc(1.4em + 8px);

  label {
    display: flex;
    align-items: center;
    gap: var(--fp-gap);
    margin-left: auto;
    flex: none;
    color: var(--gift-muted);
  }

  input {
    width: 4em;
    flex: none;
    color: var(--gift-ink);
    padding: 4px 0;
    text-align: center;
    background: var(--gift-input-bg);
    box-shadow: inset 0 0 0 1px var(--gift-ring);
  }
}

@media (height < 320px) {
  .grid {
    max-height: calc(var(--gift-height) + 1px);
  }
}

@media (width < 320px) {
  .presets button {
    padding-inline: 6px;
  }

  .quantities label span {
    display: none;
  }

  .quantities input {
    width: 3em;
  }

  footer .primary {
    padding-inline: 9px;
  }
}

.warning {
  color: var(--gift-warning);
  text-align: left;
  padding-inline: 4px;
}

footer {
  border-top: 1px solid var(--gift-ring);
  padding: var(--fp-inset) 3px 2px;
  justify-content: space-between;
}

.footer-info {
  display: flex;
  align-items: center;
  gap: var(--fp-gap);
  flex: 1 1 0;
  min-width: 0;
}

.balance,
.balance-retry {
  flex: none;
}

.balance-retry {
  padding: 2px 6px;
  margin-left: -6px;
}

.footer-issue {
  min-width: 0;
  color: var(--gift-warning);
  font-size: var(--fp-font-sm);
}

.primary,
.secondary {
  font-weight: 600;
  border-radius: var(--radius-pill);
  padding: 7px 14px;
  background: var(--gift-secondary-bg);
}

.primary {
  color: #fff;
  background: var(--gift-primary);

  &:enabled:hover {
    background: var(--gift-primary-hover);
  }
}

.preview {
  width: fp(48px, 62px);
  aspect-ratio: 1;
  object-fit: contain;
}

.state {
  display: flex;
  flex-direction: column;
  flex: none;
  align-items: center;
  gap: 9px;
  padding: 8px 6px 12px;
  text-align: center;
  overflow-wrap: anywhere;

  strong,
  b {
    font-size: calc(var(--fp-font) + 2px);
  }

  small {
    max-width: 30em;
    line-height: 1.5;
  }

  .actions {
    flex-wrap: wrap;
    justify-content: center;
  }

  .done {
    font-size: 24px;
    color: var(--gift-done);
  }
}

.state--review > .media-icon {
  font-size: 24px;
  color: var(--gift-review-icon);
}

.actions {
  gap: 10px;
  margin-top: 6px;
}

.consume-reminder {
  width: 100%;
  box-sizing: border-box;
  margin: 0;
  padding: 7px 10px;
  border-radius: var(--radius-sm);
  background: color-mix(in srgb, var(--gift-warning) 14%, transparent);
  color: var(--gift-warning);
  font-weight: 600;
  line-height: 1.5;
  text-align: left;
}

.consume-remember {
  display: inline-flex;
  align-items: center;
  gap: 6px;
  font-size: var(--fp-font-sm);
  color: var(--gift-muted);
  cursor: pointer;

  input {
    width: 14px;
    height: 14px;
    accent-color: var(--gift-primary);
    cursor: pointer;

    &:disabled {
      cursor: default;
    }
  }
}

/* ===== 房间主题：浅色卡面 + 礼物金黄强调色 =====
 * 房间页是主窗口的浅色 Element Plus 界面，不能沿用播放窗压在视频上的深色玻璃。
 * 尺寸 token 直接声明在根节点上：即使不经过浮窗 / 房间浮层祖先也能独立算出完整样式。 */
.gift-panel--room {
  --fp-step: 1;
  --fp-icon: 20px;
  --fp-font: var(--el-font-size-base);
  --fp-font-sm: var(--el-font-size-small);
  --fp-gap: 7px;
  --fp-control-gap: 12px;
  --fp-inset: 14px;

  --gift-surface: var(--el-bg-color-overlay, var(--el-bg-color));
  --gift-ink: var(--el-text-color-primary);
  --gift-muted: var(--el-text-color-secondary);
  --gift-ring: var(--el-border-color-light);
  --gift-button-bg: var(--el-fill-color-light);
  --gift-button-hover: color-mix(in srgb, var(--color-gifts) 10%, var(--el-fill-color-light));
  --gift-item-bg: transparent;
  --gift-header-icon: color-mix(in srgb, var(--color-gifts) 52%, var(--ink-deep));
  --gift-icon: color-mix(in srgb, var(--color-gifts) 52%, var(--ink-deep));
  --gift-price: color-mix(in srgb, var(--el-color-warning) 52%, var(--ink-deep));
  --gift-selected-bg: color-mix(in srgb, var(--color-gifts) 14%, transparent);
  --gift-selected-ring: color-mix(in srgb, var(--color-gifts) 55%, transparent);
  --gift-input-bg: var(--el-fill-color-light);
  --gift-warning: var(--el-color-danger-dark-2);
  --gift-primary: color-mix(in srgb, var(--color-gifts) 52%, var(--ink-deep));
  --gift-secondary-bg: var(--el-fill-color);
  --gift-done: var(--el-color-success-dark-2);
  --gift-review-icon: color-mix(in srgb, var(--color-gifts) 52%, var(--ink-deep));
  --detail-close-bg: color-mix(in srgb, var(--el-text-color-primary) 8%, transparent);
  --detail-close-ink: var(--el-text-color-secondary);
  --gift-shadow:
    0 0 0 1px var(--el-border-color-lighter), 0 18px 44px -16px color-mix(in srgb, var(--color-gifts) 26%, transparent),
    var(--shadow-lg);

  /* 从房间输入条左下角的礼物入口上方展开：左缘与输入条内距对齐，不再居中悬浮。 */
  left: var(--chat-pad-x, 16px);
  right: auto;
  width: min(560px, calc(100% - 2 * var(--chat-pad-x, 16px)));
  gap: 10px;
  padding: 14px 16px;
  transform: none;
  transform-origin: left bottom;
  border-radius: var(--radius-lg);
  animation: room-gift-in 0.16s ease-out;

  header {
    padding: 0 0 10px;
    border-bottom: 1px solid var(--el-border-color-extra-light);
  }

  nav,
  .presets {
    button {
      padding: 4px 12px;
      border-radius: var(--radius-pill);
      font-size: var(--el-font-size-extra-small);

      &[aria-pressed='true'] {
        color: var(--gift-header-icon);
        font-weight: 600;
      }
    }
  }

  .grid {
    --gift-grid-gap: 8px;
    --gift-height: calc(48px + 24px + 1.4 * (var(--fp-font) + var(--fp-font-sm)));

    grid-template-columns: repeat(auto-fill, minmax(92px, 1fr));
    grid-auto-rows: var(--gift-height);
    align-content: start;
    gap: var(--gift-grid-gap);
    /* 固定三行视口：分类礼物只有一行或超过三行时面板高度都不变；
     * 始终保留滚动条槽位，避免分类间滚动条出现 / 消失时列宽甚至列数发生变化。 */
    height: calc(3 * var(--gift-height) + 2 * var(--gift-grid-gap));
    max-height: none;
    min-height: 0;
    overflow-y: auto;
    padding-right: 2px;
    scrollbar-gutter: stable;
  }

  /* 白底上输入框 / 可选卡片靠填充与描边分层，聚焦态跟礼物金黄 */
  .item {
    box-sizing: border-box;
    justify-content: flex-start;
    width: 100%;
    height: 100%;
    min-width: 0;
    padding: 9px 6px;
    gap: 3px;
    overflow: hidden;
    border-radius: var(--radius-sm);
    box-shadow: inset 0 0 0 1px var(--el-border-color-extra-light);
    transition:
      background-color 0.15s ease,
      box-shadow 0.15s ease;

    &:enabled:hover {
      box-shadow: inset 0 0 0 1px color-mix(in srgb, var(--color-gifts) 40%, transparent);
    }

    &[aria-pressed='true'] {
      box-shadow:
        inset 0 0 0 1.5px var(--gift-selected-ring),
        0 4px 12px -6px color-mix(in srgb, var(--color-gifts) 45%, transparent);
    }

    /* 图片尺寸不依赖 --fp-step 推导，并显式夹在按钮内容盒内，长图/大图不会撑出卡片。 */
    img,
    .media-icon {
      display: block;
      flex: none;
      width: 48px;
      height: 48px;
      max-width: 100%;
      max-height: 48px;
      object-fit: contain;
    }

    span {
      font-size: var(--el-font-size-small);
      font-weight: 500;
    }
  }

  .quantities {
    padding: 6px 10px;
    border-radius: var(--radius-sm);
    background: var(--el-fill-color-lighter);
  }

  .quantities input {
    background: var(--el-bg-color);
    box-shadow: inset 0 0 0 1px var(--el-border-color);
    transition:
      box-shadow 0.15s ease,
      background-color 0.15s ease;

    &::placeholder {
      color: var(--el-text-color-placeholder);
    }

    &:focus {
      outline: none;
      box-shadow:
        inset 0 0 0 1px color-mix(in srgb, var(--color-gifts) 66%, var(--ink-deep)),
        0 0 0 2px color-mix(in srgb, var(--color-gifts) 18%, transparent);
    }
  }

  .consume-reminder {
    color: var(--el-color-warning-dark-2);
    background: color-mix(in srgb, var(--el-color-warning) 12%, transparent);
  }

  .footer-issue {
    padding: 2px 8px;
    border-radius: var(--radius-pill);
    background: var(--el-color-danger-light-9);
  }

  .balance-retry {
    padding: 3px 10px;
    margin-left: -4px;
    border-radius: var(--radius-pill);
  }

  .state {
    padding: 14px 10px 12px;

    .preview {
      width: 58px;
      padding: 8px;
      border-radius: var(--radius-md);
      background: var(--el-fill-color-light);
    }

    b {
      padding: 3px 12px;
      border-radius: var(--radius-pill);
      background: color-mix(in srgb, var(--el-color-warning) 12%, transparent);
    }
  }

  /* 全局 :focus-visible 以 !important 隐藏了默认轮廓，但送礼/确认是关键操作，键盘聚焦必须有可见反馈 */
  button:focus-visible {
    outline: 2px solid color-mix(in srgb, var(--color-gifts) 66%, var(--ink-deep)) !important;
    outline-offset: 2px;
  }

  footer {
    padding-top: 10px;
    border-top-color: var(--el-border-color-extra-light);
  }

  .primary {
    background: var(--gradient-brand);
    box-shadow: var(--shadow-glow);

    &:enabled:hover {
      background: var(--gradient-brand-hover);
    }
  }
}

/* 矮窗确认页临时覆盖底栏，保留双方、礼物、总价、消费提示和操作；房间面板不使用这套紧凑覆盖。 */
@media (height < 420px) {
  .gift-panel.is-confirm:not(.gift-panel--room) {
    bottom: 4px;
    max-height: calc(100% - 8px);
    padding: 4px;
    font-size: 11px;
    line-height: 1.25;

    header,
    .preview {
      display: none;
    }

    .state {
      gap: 3px;
      padding: 0;
    }

    .state strong,
    .state b {
      font-size: 12px;
    }

    .actions {
      margin: 0;
    }

    .actions button {
      padding: 5px 12px;
    }
  }
}

@keyframes room-gift-in {
  from {
    opacity: 0;
    transform: translateY(8px) scale(0.97);
  }

  to {
    opacity: 1;
    transform: translateY(0) scale(1);
  }
}

@media (prefers-reduced-motion: reduce) {
  .gift-panel--room {
    animation: none;
  }
}
</style>
