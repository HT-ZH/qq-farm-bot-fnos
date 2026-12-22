<script setup lang="ts">
// 好友页「手动加好友」：在当前已登录账号上直接触发，无需重新登录。默认收起。
import { storeToRefs } from 'pinia'
import { computed, ref } from 'vue'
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
}

const props = defineProps<{ disabled?: boolean }>()

const accountStore = useAccountStore()
const { currentAccountId, currentAccount } = storeToRefs(accountStore)

const isWxAccount = computed(() => {
  const platform = String(currentAccount.value?.platform || 'qq').toLowerCase()
  return platform === 'wx' || platform === 'wechat'
})

const text = ref('')
const mode = ref<'auto' | 'share_link' | 'gid'>('auto')
const pending = ref(false)
const errorText = ref('')
const summary = ref<{ total: number, okCount: number, failCount: number, duplicatesRemoved?: number, results: ItemResult[] } | null>(null)

const lineCount = computed(() => text.value.split(/\r?\n/).map(l => l.trim()).filter(Boolean).length)

function methodLabel(method: string) {
  if (method === 'ReportArkClick')
    return '分享链接'
  if (method === 'ApplyFriend')
    return '按 GID 申请'
  return '未执行'
}

function detailText(r: ItemResult) {
  const parts: string[] = []
  if (r.method === 'ApplyFriend') {
    if (r.enterOk === false)
      parts.push('Enter 失败')
    else if (r.enterOk)
      parts.push('Enter 成功')
    if (r.applyKeyPrefix)
      parts.push(`凭证 ${r.applyKeyPrefix}`)
    if (r.applySent === false)
      parts.push('未发送申请')
  }
  if (!r.ok && r.error)
    parts.push(r.errorMessage || r.error)
  if (!r.ok && r.errorCode)
    parts.push(`错误码 ${r.errorCode}`)
  return parts.join('，')
}

async function submit() {
  errorText.value = ''
  summary.value = null
  if (!currentAccountId.value) {
    errorText.value = '请先选择账号'
    return
  }
  if (lineCount.value === 0) {
    errorText.value = '请粘贴至少一行 GID 或分享链接'
    return
  }
  if (lineCount.value > 50) {
    errorText.value = `一次最多 50 行（当前 ${lineCount.value} 行）`
    return
  }
  pending.value = true
  try {
    // 多条之间每条间隔 2 秒，最多 50 条，放宽超时
    const res = await api.post('/api/friends/manual-add', { text: text.value, mode: mode.value }, {
      headers: { 'x-account-id': String(currentAccountId.value) },
      timeout: 260000,
      skipErrorToast: true,
    } as any)
    const payload = res.data || {}
    if (payload.data)
      summary.value = payload.data
    if (payload.ok === false)
      errorText.value = getApiErrorMessage(payload, '加好友失败')
  }
  catch (error: any) {
    const data = error?.response?.data
    if (data?.data && Array.isArray(data.data.results))
      summary.value = data.data
    errorText.value = getApiErrorMessage(error, '加好友失败')
  }
  finally {
    pending.value = false
  }
}
</script>

<template>
  <details class="manual-friend-add">
    <summary>手动加好友（分享链接 / GID）</summary>
    <p class="manual-friend-add__hint">
      在当前已登录账号上直接发送好友申请，不需要重新登录。每行一条：微信分享参数
      <code>?uid=…&amp;openid=…</code> 或纯数字 GID。一次最多 50 行，多条之间间隔 2 秒。
      <template v-if="!isWxAccount">
        当前是 QQ 账号，分享链接会自动改用其中的 uid 按 GID 申请。
      </template>
    </p>
    <BaseTextarea
      v-model="text"
      :rows="4"
      placeholder="?uid=1234567890&amp;openid=xxxx&amp;share_source=1&amp;doc_id=10&#10;1234567890"
      :disabled="pending || props.disabled"
      class="manual-friend-add__input"
    />
    <div class="manual-friend-add__row">
      <label class="manual-friend-add__mode">
        方式
        <select v-model="mode" :disabled="pending || props.disabled">
          <option value="auto">自动识别</option>
          <option value="share_link">分享链接 (ReportArkClick)</option>
          <option value="gid">按 GID 申请 (ApplyFriend)</option>
        </select>
      </label>
      <BaseButton
        variant="primary"
        size="sm"
        :loading="pending"
        :disabled="pending || props.disabled || !currentAccountId"
        @click="submit"
      >
        发送好友申请{{ lineCount > 1 ? `（${lineCount} 行）` : '' }}
      </BaseButton>
    </div>
    <p v-if="errorText" class="manual-friend-add__result is-error">
      {{ errorText }}
    </p>
    <div v-if="summary" class="manual-friend-add__summary">
      <p class="manual-friend-add__result">
        共 {{ summary.total }} 条，成功 {{ summary.okCount }}，失败 {{ summary.failCount }}<template v-if="summary.duplicatesRemoved">
          ，去重 {{ summary.duplicatesRemoved }}
        </template>
      </p>
      <ul class="manual-friend-add__list">
        <li v-for="(r, idx) in summary.results" :key="idx" :class="r.ok ? 'is-ok' : 'is-error'">
          <span class="manual-friend-add__gid">{{ r.gid || r.input }}</span>
          <span class="manual-friend-add__method">{{ methodLabel(r.method) }}</span>
          <span>{{ r.ok ? '成功' : '失败' }}</span>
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

.manual-friend-add__input {
  margin-top: 4px;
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

.manual-friend-add__list {
  margin: 4px 0 0;
  padding: 0;
  list-style: none;
  font-size: 12px;
  line-height: 1.6;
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

:global(.dark) .is-ok {
  color: #4ade80;
}

:global(.dark) .is-error {
  color: #f87171;
}
</style>
