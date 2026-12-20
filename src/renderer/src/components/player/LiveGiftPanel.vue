<script setup lang="ts">
import type { LiveGift, LiveGiftCatalog, LiveGiftQuantities, LiveGiftResult } from '@common/live-gift'
import { giftOrderIssue, MAX_LIVE_GIFT_QUANTITY } from '@common/live-gift'
import MediaIcon from '@renderer/components/ui/MediaIcon.vue'
import { pocketAuthErrorMessage } from '@renderer/stores/pocket-auth'
import Tools from '@renderer/utils/tools'
import { useEventListener, useResizeObserver } from '@vueuse/core'
import { computed, nextTick, onMounted, onScopeDispose, ref, shallowRef } from 'vue'

const props = defineProps<{ liveId: string, account: string, nickname: string, canSend: boolean }>()
const emit = defineEmits<{ close: [] }>()
const stage = ref<'loading' | 'choose' | 'confirm' | 'sending' | 'error' | 'submit-error' | 'result'>('loading')
const catalog = shallowRef<LiveGiftCatalog>()
const category = ref('')
const selected = shallowRef<LiveGift>()
const limits = shallowRef<LiveGiftQuantities>()
const count = ref('1')
const error = ref('')
const result = shallowRef<LiveGiftResult>()
const failedImages = ref(new Set<string>())
const balanceFormat = new Intl.NumberFormat(undefined, { maximumSignificantDigits: 17 })
const categories = computed(() => [...new Set(catalog.value?.gifts.map(g => g.category))])
const gifts = computed(() => catalog.value?.gifts.filter(g => g.category === category.value) ?? [])
const quantity = computed(() => /^\d+$/.test(count.value) ? Number(count.value) : 0)
const issue = computed(() => {
  if (!catalog.value || !selected.value || !limits.value)
    return ''
  return giftOrderIssue(selected.value, quantity.value, limits.value, catalog.value.balance)
})
const cost = computed(() => {
  const gift = selected.value
  if (!gift || !quantity.value)
    return ''
  return gift.pocket ? `背包 × ${quantity.value}` : `${(gift.price * quantity.value).toLocaleString()} 鸡腿`
})
const sending = computed(() => stage.value === 'sending')
const hasOrder = computed(() => sending.value || stage.value === 'result' || stage.value === 'submit-error')
const cancelButton = ref<HTMLButtonElement>()
const panel = ref<HTMLElement>()
const summary = ref<HTMLElement>()
const fits = ref(false)
function measure() {
  const el = panel.value
  const box = el?.getBoundingClientRect()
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
  result.value = undefined
  catalog.value = undefined
  showCategory('')
  try {
    const data = await window.mainAPI.pocketGetLiveGifts(props.liveId)
    if (data.account !== props.account || data.liveId !== props.liveId)
      throw new Error('直播或账号已变化，请重新打开礼物面板')
    if (!data.gifts.length)
      throw new Error('本场暂无可赠送的普通礼物')
    catalog.value = data
    showCategory(data.gifts[0].category)
    stage.value = 'choose'
  }
  catch (e) {
    error.value = pocketAuthErrorMessage(e)
    stage.value = 'error'
  }
}
onMounted(load)

let selection = 0
async function select(gift: LiveGift) {
  const request = ++selection
  selected.value = gift
  count.value = '1'
  limits.value = undefined
  error.value = ''
  try {
    const data = await window.mainAPI.pocketGetLiveGiftQuantities(gift.id)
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
  if (!props.canSend || !catalog.value || !limits.value || issue.value)
    return
  if (catalog.value.verificationIssue) {
    error.value = catalog.value.verificationIssue
    stage.value = 'error'
    return
  }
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
    result.value = await window.mainAPI.pocketSendLiveGift({
      account: room.account,
      liveId: room.liveId,
      memberId: room.memberId,
      giftId: gift.id,
      name: gift.name,
      price: gift.price,
      pocket: gift.pocket,
      quantity: quantity.value,
    })
    stage.value = 'result'
  }
  catch (e) {
    error.value = pocketAuthErrorMessage(e)
    stage.value = 'submit-error'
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
    :class="{ 'is-confirm': stage === 'confirm' || sending }"
    role="dialog"
    aria-label="直播送礼"
    @dblclick.stop
  >
    <header>
      <MediaIcon name="gift" />
      <strong>{{ stage === 'confirm' ? '确认赠送' : '送礼物' }}</strong>
      <span v-if="catalog && stage === 'choose'" class="recipient" :title="catalog.memberName">给 {{ catalog.memberName }}</span>
      <button class="player-capsule__btn close" aria-label="关闭礼物面板" :disabled="sending" @click="emit('close')">
        <MediaIcon name="close" />
      </button>
    </header>

    <div v-if="stage === 'loading' || stage === 'error' || stage === 'submit-error'" class="state" role="status">
      <span>{{ stage === 'loading' ? '正在加载礼物…' : error }}</span>
      <button v-if="stage !== 'loading' && canSend" class="secondary" @click="load">
        重新加载
      </button>
    </div>

    <template v-else-if="catalog && stage === 'choose'">
      <nav aria-label="礼物分类">
        <button v-for="name in categories" :key="name" :aria-pressed="name === category" @click="showCategory(name)">
          {{ name }}
        </button>
      </nav>
      <div :key="category" class="grid">
        <button
          v-for="gift in gifts"
          :key="gift.id"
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
          <span>{{ gift.name }}</span>
          <small>{{ gift.restriction || (gift.pocket ? `库存 ${gift.stock}` : `${gift.price} 鸡腿`) }}</small>
        </button>
      </div>
      <div class="quantities">
        <span v-if="!selected" class="hint">选择礼物后可设置数量</span>
        <template v-else-if="limits">
          <span>数量</span>
          <div class="presets">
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
              :title="`自定义数量，最多 ${MAX_LIVE_GIFT_QUANTITY} 个`"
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
      <div v-if="issue" class="warning" role="alert">
        {{ issue }}
      </div>
      <footer>
        <span>余额 <b>{{ balanceFormat.format(catalog.balance) }}</b> 鸡腿</span>
        <button class="primary" :disabled="!limits || !!issue" @click="beginConfirm">
          {{ limits && !issue ? `赠送 · ${cost}` : '赠送' }}
        </button>
      </footer>
    </template>

    <div v-else-if="catalog && selected" ref="summary" class="state" aria-live="polite">
      <template v-if="stage === 'result'">
        <template v-if="result?.status === 'sent'">
          <MediaIcon name="check" class="done" />
          <strong>已向 {{ catalog.memberName }} 赠送 {{ selected.name }} × {{ quantity }}</strong>
        </template>
        <template v-else>
          <strong>赠送结果未知</strong>
          <span>{{ selected.pocket ? '请核对背包库存后再试。' : '请核对鸡腿余额后再试。' }}</span>
        </template>
        <span v-if="!selected.pocket || result?.status === 'sent'">
          {{ result?.balance == null ? '余额暂未同步' : `余额 ${balanceFormat.format(result.balance)} 鸡腿` }}
        </span>
        <button class="secondary" @click="emit('close')">
          {{ result?.status === 'sent' ? '完成' : '关闭' }}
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
        <small>未成年人禁止消费，请理性赠送</small>
        <div class="actions">
          <button ref="cancelButton" class="secondary" :disabled="sending" @click="dismiss">
            返回
          </button>
          <button class="primary" :disabled="sending || !ready || !fits || !canSend" @click="confirmSend">
            {{ sending ? '正在赠送…' : fits ? '确认赠送' : '请放大窗口' }}
          </button>
        </div>
      </template>
    </div>
  </section>
</template>

<style scoped lang="scss">
@use '../../assets/css/fluid' as *;

.gift-panel {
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
  background: rgba(22, 22, 35, 0.97);
  color: #fff;
  font-size: var(--fp-font);
  line-height: 1.4;
  border-radius: fp(14px, 18px);
  box-shadow:
    inset 0 0 0 1px var(--player-glass-ring),
    0 8px 32px #0004;
  user-select: none;
  cursor: default;
  -webkit-app-region: no-drag;
}

button,
input {
  border: 0;
  font: inherit;
  color: inherit;
  background: transparent;
  padding: 0;
  border-radius: 8px;
}

button {
  cursor: pointer;
  flex-shrink: 0;

  &:disabled {
    cursor: default;
    opacity: 0.48;
  }

  &:enabled:hover {
    background: var(--player-glass-hover);
  }

  &[aria-pressed='true'] {
    background: rgba(var(--brand-rgb), 0.3);
    box-shadow: inset 0 0 0 1px var(--brand-primary-light);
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
    color: var(--brand-secondary);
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
.item span {
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}

.recipient,
.hint,
small {
  color: #c2c1d1;
  font-size: var(--fp-font-sm);
}

.close {
  margin-left: auto;
  font-size: var(--fp-icon);
  border-radius: 50%;
}

nav,
.presets {
  overflow-x: auto;
  flex-shrink: 1;
  min-width: 0;
  scrollbar-width: thin;

  button {
    padding: 4px 10px;
    background: #ffffff0c;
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
  background: #ffffff08;
  padding: 6px 2px;

  img,
  .media-icon {
    width: fp(36px, 48px);
    height: fp(36px, 48px);
    object-fit: contain;
    color: var(--brand-primary-light);
  }

  span {
    max-width: 100%;
  }
}

.item small,
b {
  color: #ffd37e;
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
    color: #c2c1d1;
  }

  input {
    width: 4em;
    flex: none;
    color: white;
    padding: 4px 0;
    text-align: center;
    background: #ffffff12;
    box-shadow: inset 0 0 0 1px var(--player-glass-ring);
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
  color: #ffb7bd;
  text-align: left;
  padding-inline: 4px;
}

footer {
  border-top: 1px solid var(--player-glass-ring);
  padding: var(--fp-inset) 3px 2px;
  justify-content: space-between;
  flex-wrap: wrap;
}

.primary,
.secondary {
  font-weight: 600;
  border-radius: var(--radius-pill);
  padding: 7px 14px;
  background: #ffffff15;
}

.primary {
  background: var(--brand-primary);

  &:enabled:hover {
    background: var(--brand-primary-dark);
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

  .done {
    font-size: 24px;
    color: #78e5b3;
  }
}

.actions {
  gap: 10px;
  margin-top: 6px;
}

/* 矮窗确认页临时覆盖底栏，保留双方、礼物、总价、消费提示和操作。 */
@media (height < 420px) {
  .gift-panel.is-confirm {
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
</style>
