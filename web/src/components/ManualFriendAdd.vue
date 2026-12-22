<script setup lang="ts">
// 好友页「手动加好友」：在当前已登录账号上直接触发，无需重新登录。默认收起。
// 支持直接导入微信群导出的 .txt；导入后先预览：解析、去重、过滤当前账号已是好友的 GID，再分批发送。
import { storeToRefs } from 'pinia'
import { computed, ref, watch } from 'vue'
import api, { getApiErrorMessage } from '@/api'
import BaseButton from '@/components/ui/BaseButton.vue'
import BaseTextarea from '@/components/ui/BaseTextarea.vue'
import { useAccountStore } from '@/stores/account'

interface ItemResult {
  ok: boolean
  input: string
  inputType: string
  method: string
  gid: number
  enterOk?: boolean
  applyKeyPrefix?: string
  applySent?: boolean
  error?: string
  errorCode?: number
  errorMessage?: string
  skipped?: boolean
  skipReason?: string
}

interface PendingItem {
  raw: string
  maskedInput: string
  gid: number
  inputType: string
  method: string
}

interface PreviewData {
  mode: string
  platform: string
  inputLines: number
  validLines: number
  invalidLines: number
  duplicatesRemoved: number
  existingFriendCount: number
  pendingCount: number
  friendListCount: number
  friendListChecked: boolean
  friendListPartial?: boolean
  pendingItems: PendingItem[]
  skippedExistingGids: number[]
  invalidItems?: Array<{ maskedInput: string, error: string }>
  error?: string
}

const props = defineProps<{ disabled?: boolean }>()

const accountStore = useAccountStore()
const { currentAccountId, currentAccount } = storeToRefs(accountStore)

const isWxAccount = computed(() => {
  const platform = String(currentAccount.value?.platform || 'qq').toLowerCase()
  return platform === 'wx' || platform === 'wechat'
})

const BATCH_SIZE = 20
const MAX_PREVIEW_LINES = 5000

const text = ref('')
const mode = ref<'auto' | 'share_link' | 'gid'>('auto')
const importedFileName = ref('')
const fileInput = ref<HTMLInputElement | null>(null)

const previewing = ref(false)
const sending = ref(false)
const stopRequested = ref(false)
const errorText = ref('')
const infoText = ref('')

// 预览结果与生成它时的输入快照；输入或账号变化后即失效，发送前会重新预览
const preview = ref<PreviewData | null>(null)
const previewKey = ref('')

const results = ref<ItemResult[]>([])
const progress = ref({ processed: 0, total: 0, ok: 0, skipped: 0, fail: 0, stopped: false, done: false })

const lineCount = computed(() => text.value.split(/\r?\n/).map(l => l.trim()).filter(Boolean).length)
const busy = computed(() => previewing.value || sending.value)

function currentKey() {
  return [String(currentAccountId.value ?? ''), mode.value, text.value].join('|')
}

const previewFresh = computed(() => !!preview.value && preview.value.friendListChecked && previewKey.value === currentKey())

watch([text, mode, currentAccountId], () => {
  if (sending.value)
    return
  if (preview.value && previewKey.value !== currentKey()) {
    preview.value = null
    previewKey.value = ''
  }
})

function methodLabel(method: string) {
  if (method === 'ReportArkClick')
    return '分享链接'
  if (method === 'ApplyFriend')
    return '按 GID 申请'
  return '未执行'
}

function detailText(r: ItemResult) {
  const parts: string[] = []
  if (r.skipped)
    parts.push('已是好友，已跳过')
  if (r.method === 'ApplyFriend' && !r.skipped) {
    if (r.enterOk === false)
      parts.push('Enter 失败')
    else if (r.enterOk)
      parts.push('Enter 成功')
    if (r.applyKeyPrefix)
      parts.push(['凭证', r.applyKeyPrefix].join(' '))
    if (r.applySent === false)
      parts.push('未发送申请')
  }
  if (!r.ok && r.error)
    parts.push(r.errorMessage || r.error)
  if (!r.ok && r.errorCode)
    parts.push(['错误码', String(r.errorCode)].join(' '))
  return parts.join('，')
}

function resultState(r: ItemResult) {
  if (r.skipped)
    return '跳过'
  return r.ok ? '成功' : '失败'
}

function accountHeaders() {
  return { headers: { 'x-account-id': String(currentAccountId.value) }, skipErrorToast: true } as any
}

function openFilePicker() {
  fileInput.value?.click()
}

async function onFileChange(event: Event) {
  const input = event.target as HTMLInputElement
  const file = input.files && input.files[0]
  input.value = ''
  if (!file)
    return
  errorText.value = ''
  infoText.value = ''
  try {
    const content = await file.text()
    text.value = content.replace(/^\uFEFF/, '')
    importedFileName.value = file.name
    results.value = []
    progress.value = { processed: 0, total: 0, ok: 0, skipped: 0, fail: 0, stopped: false, done: false }
    if (lineCount.value === 0) {
      errorText.value = '文件里没有可导入的内容'
      return
    }
    if (lineCount.value > MAX_PREVIEW_LINES) {
      errorText.value = ['一次最多导入', MAX_PREVIEW_LINES, '行（当前', lineCount.value, '行）'].join(' ')
      return
    }
    infoText.value = ['已导入', file.name, '（', lineCount.value, ' 行）'].join(' ')
    await runPreview()
  }
  catch {
    errorText.value = '读取文件失败'
  }
}

/** 调预览接口：解析、去重、过滤已是好友。返回是否成功拿到可信的待发送列表。 */
async function runPreview(): Promise<boolean> {
  errorText.value = ''
  if (!currentAccountId.value) {
    errorText.value = '请先选择账号'
    return false
  }
  if (lineCount.value === 0) {
    errorText.value = '请粘贴或导入至少一行 GID 或分享链接'
    return false
  }
  if (lineCount.value > MAX_PREVIEW_LINES) {
    errorText.value = ['一次最多导入', MAX_PREVIEW_LINES, '行（当前', lineCount.value, '行）'].join(' ')
    return false
  }
  const key = currentKey()
  previewing.value = true
  try {
    const res = await api.post('/api/friends/manual-add/preview', { text: text.value, mode: mode.value }, {
      ...accountHeaders(),
      timeout: 70000,
    })
    const payload = res.data || {}
    const data: PreviewData | undefined = payload.data
    if (payload.ok === false || !data || !data.friendListChecked) {
      preview.value = data || null
      previewKey.value = ''
      errorText.value = getApiErrorMessage(payload, '检测已有好友失败，未发送')
      return false
    }
    preview.value = data
    previewKey.value = key
    return true
  }
  catch (error: any) {
    const data = error?.response?.data?.data
    preview.value = data || null
    previewKey.value = ''
    errorText.value = getApiErrorMessage(error, '检测已有好友失败，未发送')
    return false
  }
  finally {
    previewing.value = false
  }
}

function stopSending() {
  stopRequested.value = true
}

async function startSend() {
  errorText.value = ''
  infoText.value = ''
  if (!currentAccountId.value) {
    errorText.value = '请先选择账号'
    return
  }
  // 发送前必须先过滤已有好友：没有最新预览就先自动预览
  if (!previewFresh.value) {
    const ok = await runPreview()
    if (!ok)
      return
  }
  const data = preview.value
  if (!data || !data.friendListChecked) {
    errorText.value = '未能确认当前账号好友列表，已停止发送'
    return
  }
  const items = data.pendingItems.slice()
  results.value = []
  progress.value = { processed: 0, total: items.length, ok: 0, skipped: 0, fail: 0, stopped: false, done: false }
  if (items.length === 0) {
    progress.value.done = true
    infoText.value = '没有需要发送的条目（已是好友或无效的都已过滤）'
    return
  }

  sending.value = true
  stopRequested.value = false
  const accountId = String(currentAccountId.value)
  try {
    for (let i = 0; i < items.length; i += BATCH_SIZE) {
      if (stopRequested.value) {
        progress.value.stopped = true
        break
      }
      const chunk = items.slice(i, i + BATCH_SIZE)
      try {
        const res = await api.post('/api/friends/manual-add', { lines: chunk.map(it => it.raw), mode: mode.value }, {
          headers: { 'x-account-id': accountId },
          timeout: 260000,
          skipErrorToast: true,
        } as any)
        const payload = res.data || {}
        const batch = payload.data
        if (batch && Array.isArray(batch.results) && batch.results.length > 0) {
          appendBatch(batch.results)
        }
        else {
          markChunkFailed(chunk, getApiErrorMessage(payload, '加好友失败'))
        }
        if (batch?.friendListChecked === false) {
          // 后端无法核对好友列表，整批未发送：停止后续批次
          errorText.value = batch.error || payload.error || '未能确认当前账号好友列表，已停止发送'
          progress.value.stopped = true
          break
        }
      }
      catch (error: any) {
        const batch = error?.response?.data?.data
        if (batch && Array.isArray(batch.results) && batch.results.length > 0) {
          appendBatch(batch.results)
        }
        else {
          markChunkFailed(chunk, getApiErrorMessage(error, '加好友失败'))
        }
        if (batch?.friendListChecked === false) {
          errorText.value = batch.error || getApiErrorMessage(error, '未能确认当前账号好友列表，已停止发送')
          progress.value.stopped = true
          break
        }
      }
    }
  }
  finally {
    sending.value = false
    progress.value.done = true
    // 发送后好友关系可能变化，下次发送前重新预览
    previewKey.value = ''
  }
}

function appendBatch(batchResults: ItemResult[]) {
  results.value = results.value.concat(batchResults)
  for (const r of batchResults) {
    progress.value.processed++
    if (r.skipped)
      progress.value.skipped++
    else if (r.ok)
      progress.value.ok++
    else
      progress.value.fail++
  }
}

function markChunkFailed(chunk: PendingItem[], message: string) {
  appendBatch(chunk.map(it => ({
    ok: false,
    input: it.maskedInput,
    inputType: it.inputType,
    method: it.method,
    gid: it.gid,
    error: message,
  })))
}
</script>

<template>
  <details class="manual-friend-add">
    <summary>手动加好友（导入 .txt / 分享链接 / GID）</summary>
    <p class="manual-friend-add__hint">
      在当前已登录账号上直接发送好友申请，不需要重新登录。可直接导入微信群导出的 .txt，或每行粘贴一条：微信分享参数
      <code>?uid=…&amp;openid=…</code> 或纯数字 GID。导入后会先自动去重，并过滤当前账号已是好友的 GID；发送时每批 {{ BATCH_SIZE }} 条，多条之间间隔 2 秒。
      <template v-if="!isWxAccount">
        当前是 QQ 账号，分享链接会自动改用其中的 uid 按 GID 申请。
      </template>
    </p>
    <div class="manual-friend-add__input-row">
      <BaseTextarea
        v-model="text"
        :rows="4"
        placeholder="?uid=1234567890&amp;openid=xxxx&amp;share_source=1&amp;doc_id=10&#10;1234567890"
        :disabled="busy || props.disabled"
        class="manual-friend-add__input"
      />
      <div class="manual-friend-add__import">
        <input
          ref="fileInput"
          type="file"
          accept=".txt,.log,.csv,text/plain"
          class="manual-friend-add__file"
          :disabled="busy || props.disabled"
          @change="onFileChange"
        >
        <BaseButton
          variant="secondary"
          size="sm"
          :disabled="busy || props.disabled"
          @click="openFilePicker"
        >
          导入 .txt 文件
        </BaseButton>
        <span v-if="importedFileName" class="manual-friend-add__filename" :title="importedFileName">{{ importedFileName }}</span>
      </div>
    </div>
    <div class="manual-friend-add__row">
      <label class="manual-friend-add__mode">
        方式
        <select v-model="mode" :disabled="busy || props.disabled">
          <option value="auto">自动识别</option>
          <option value="share_link">分享链接 (ReportArkClick)</option>
          <option value="gid">按 GID 申请 (ApplyFriend)</option>
        </select>
      </label>
      <BaseButton
        variant="secondary"
        size="sm"
        :loading="previewing"
        :disabled="busy || props.disabled || !currentAccountId || lineCount === 0"
        @click="runPreview"
      >
        检测并过滤已有好友{{ lineCount > 0 ? '（' + lineCount + ' 行）' : '' }}
      </BaseButton>
      <BaseButton
        variant="primary"
        size="sm"
        :loading="sending"
        :disabled="busy || props.disabled || !currentAccountId || lineCount === 0 || (previewFresh && preview!.pendingItems.length === 0)"
        @click="startSend"
      >
        开始发送{{ previewFresh ? '（' + preview!.pendingItems.length + ' 条）' : '' }}
      </BaseButton>
      <BaseButton
        v-if="sending"
        variant="danger"
        size="sm"
        :disabled="stopRequested"
        @click="stopSending"
      >
        {{ stopRequested ? '正在停止…' : '停止' }}
      </BaseButton>
    </div>
    <p v-if="infoText" class="manual-friend-add__result">
      {{ infoText }}
    </p>
    <p v-if="errorText" class="manual-friend-add__result is-error">
      {{ errorText }}
    </p>
    <div v-if="preview" class="manual-friend-add__summary">
      <p class="manual-friend-add__bar" :class="{ 'is-stale': !previewFresh && preview.friendListChecked }">
        共 {{ preview.inputLines }} 行 · 去重 {{ preview.duplicatesRemoved }} 条 · 已是好友已过滤 {{ preview.existingFriendCount }} 条 · 待发送 {{ preview.pendingCount }} 条<template v-if="preview.invalidLines">
          · 无效 {{ preview.invalidLines }} 条
        </template>
        <template v-if="preview.friendListChecked">
          （当前好友 {{ preview.friendListCount }} 位）
        </template>
        <template v-if="!previewFresh && preview.friendListChecked">
          · 内容已变更，发送前会重新检测
        </template>
      </p>
      <p v-if="!preview.friendListChecked" class="manual-friend-add__result is-error">
        未能核对当前账号好友列表<template v-if="preview.error">：{{ preview.error }}</template>，为避免重复申请不会发送。
      </p>
      <details v-if="preview.friendListChecked && preview.pendingItems.length" class="manual-friend-add__pending">
        <summary>查看待发送列表（{{ preview.pendingItems.length }}）</summary>
        <ul class="manual-friend-add__list">
          <li v-for="(it, idx) in preview.pendingItems" :key="idx">
            <span class="manual-friend-add__gid">{{ it.gid }}</span>
            <span class="manual-friend-add__method">{{ methodLabel(it.method) }}</span>
            <span class="manual-friend-add__detail">{{ it.maskedInput }}</span>
          </li>
        </ul>
      </details>
      <details v-if="preview.invalidItems && preview.invalidItems.length" class="manual-friend-add__pending">
        <summary>查看无效行（{{ preview.invalidLines }}）</summary>
        <ul class="manual-friend-add__list">
          <li v-for="(it, idx) in preview.invalidItems" :key="idx" class="is-error">
            <span class="manual-friend-add__gid">{{ it.maskedInput }}</span>
            <span class="manual-friend-add__detail">{{ it.error }}</span>
          </li>
        </ul>
      </details>
    </div>
    <div v-if="progress.total > 0 || results.length" class="manual-friend-add__summary">
      <p class="manual-friend-add__result">
        已处理 {{ progress.processed }} / {{ progress.total }}，成功 {{ progress.ok }}，跳过 {{ progress.skipped }}，失败 {{ progress.fail }}<template v-if="sending">
          ，发送中…
        </template><template v-else-if="progress.stopped">
          ，已停止
        </template><template v-else-if="progress.done">
          ，已完成
        </template>
      </p>
      <ul class="manual-friend-add__list">
        <li v-for="(r, idx) in results" :key="idx" :class="r.skipped ? 'is-skip' : (r.ok ? 'is-ok' : 'is-error')">
          <span class="manual-friend-add__gid">{{ r.gid || r.input }}</span>
          <span class="manual-friend-add__method">{{ methodLabel(r.method) }}</span>
          <span>{{ resultState(r) }}</span>
          <span v-if="detailText(r)" class="manual-friend-add__detail">{{ detailText(r) }}</span>
        </li>
      </ul>
    </div>
  </details>
</template>

<style scoped>
.manual-friend-add {
  border: 1px dashed var(--ui-border, #d1d5db);
  border-radius: 12px;
  background: var(--ui-card, #fff);
  padding: 8px 12px;
  font-size: 13px;
}

:global(.dark) .manual-friend-add {
  background: #1f2937;
  border-color: #374151;
}

.manual-friend-add summary {
  cursor: pointer;
  color: var(--ui-text-secondary, #6b7280);
  user-select: none;
}

.manual-friend-add__hint {
  margin: 8px 0;
  color: var(--ui-text-secondary, #6b7280);
  font-size: 12px;
  line-height: 1.5;
}

.manual-friend-add__input-row {
  display: flex;
  flex-wrap: wrap;
  align-items: flex-start;
  gap: 8px;
  margin-top: 4px;
}

.manual-friend-add__input {
  flex: 1 1 320px;
  min-width: 0;
}

.manual-friend-add__import {
  display: flex;
  flex-direction: column;
  align-items: flex-start;
  gap: 4px;
  max-width: 200px;
}

.manual-friend-add__file {
  display: none;
}

.manual-friend-add__filename {
  max-width: 200px;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
  font-size: 12px;
  color: var(--ui-text-secondary, #6b7280);
}

.manual-friend-add__row {
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  gap: 8px;
  margin-top: 8px;
}

.manual-friend-add__mode {
  display: inline-flex;
  align-items: center;
  gap: 6px;
  font-size: 12px;
  color: var(--ui-text-secondary, #6b7280);
}

.manual-friend-add__mode select {
  border: 1px solid var(--ui-border, #d1d5db);
  border-radius: 8px;
  background: transparent;
  color: inherit;
  padding: 4px 8px;
  font-size: 12px;
}

.manual-friend-add__result {
  margin: 8px 0 0;
  font-size: 12px;
}

.manual-friend-add__bar {
  margin: 8px 0 0;
  padding: 6px 10px;
  border-radius: 8px;
  background: var(--ui-bg-muted, #f3f4f6);
  font-size: 12px;
  line-height: 1.6;
}

:global(.dark) .manual-friend-add__bar {
  background: #111827;
}

.manual-friend-add__bar.is-stale {
  opacity: 0.7;
}

.manual-friend-add__pending {
  margin-top: 4px;
}

.manual-friend-add__pending summary {
  font-size: 12px;
}

.manual-friend-add__list {
  margin: 4px 0 0;
  padding: 0;
  list-style: none;
  font-size: 12px;
  line-height: 1.6;
  max-height: 320px;
  overflow: auto;
}

.manual-friend-add__list li {
  display: flex;
  flex-wrap: wrap;
  gap: 8px;
  word-break: break-all;
}

.manual-friend-add__method,
.manual-friend-add__detail {
  color: var(--ui-text-secondary, #6b7280);
}

.is-ok {
  color: #15803d;
}

.is-error {
  color: #b91c1c;
}

.is-skip {
  color: #92400e;
}

:global(.dark) .is-ok {
  color: #4ade80;
}

:global(.dark) .is-error {
  color: #f87171;
}

:global(.dark) .is-skip {
  color: #fbbf24;
}
</style>
