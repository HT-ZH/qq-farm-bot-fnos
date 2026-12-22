import assert from 'node:assert/strict'
import { readFile } from 'node:fs/promises'
// eslint-disable-next-line test/no-import-node-test -- This project uses the Node.js test runner.
import test from 'node:test'

const source = await readFile(new URL('../src/components/ManualFriendAdd.vue', import.meta.url), 'utf8')

test('手动加好友：失败条目与无效行展示原始输入 rawInput', () => {
  assert.match(source, /rawInput\?: string/)
  assert.match(source, /enterInfo\?: string/)
  assert.match(source, /v-if="isFailed\(r\) && r\.rawInput"[^>]*>\{\{ r\.rawInput \}\}/)
  const invalidRaw = source.match(/v-if="it\.rawInput"[^>]*>\{\{ it\.rawInput \}\}<\/code>/g) || []
  assert.equal(invalidRaw.length, 2, '预览与后台任务的无效行都应展示原始行')
  assert.match(source, /\.manual-friend-add__raw\s*\{[^}]*user-select:\s*all/)
  assert.match(source, /:global\(\.dark\) \.manual-friend-add__raw/)
})

test('手动加好友：提供复制失败原始信息与填回输入框按钮', () => {
  assert.match(source, /v-if="showFailedActions"/)
  assert.match(source, /复制失败原始信息/)
  assert.match(source, /失败项填回输入框/)
  assert.match(source, /@click="copyFailedRawInputs"/)
  assert.match(source, /@click="fillFailedRawInputs"/)
  assert.match(source, /lines\.join\('\\n'\)/)
  assert.match(source, /text\.value = lines\.join\('\\n'\)/)
})

test('手动加好友：所有样式都在 <style> 块内（导出说明样式不再落在 </style> 之后）', () => {
  const close = source.indexOf('</style>')
  assert.ok(close > 0)
  assert.equal(source.slice(close + '</style>'.length).trim(), '')
  assert.match(source, /\.manual-friend-add__export-guide\s*\{/)
  assert.ok(source.indexOf('.manual-friend-add__export-guide') < close)
})

test('手动加好友：任务结果区顶部提供「清空日志」按钮，仅在有已结束任务且未在清空中时可点击', () => {
  const summaryStart = source.indexOf('<div v-if="hasJob && job" class="manual-friend-add__summary">')
  assert.ok(summaryStart > 0)
  const toolbar = source.indexOf('manual-friend-add__job-toolbar', summaryStart)
  const bar = source.indexOf('后台任务：共', summaryStart)
  assert.ok(toolbar > summaryStart && toolbar < bar, '「清空日志」应位于任务结果区域顶部')
  const block = source.slice(toolbar, bar)
  assert.match(block, /清空日志/)
  assert.match(block, /:disabled="!hasJob \|\| jobRunning \|\| clearingJob \|\| props\.disabled \|\| !currentAccountId"/)
  assert.match(block, /@click="clearJobLog"/)
  const fn = source.slice(source.indexOf('async function clearJobLog()'), source.indexOf('async function stopSending()'))
  assert.match(fn, /api\.post\('\/api\/friends\/manual-add\/clear-job', \{\}, accountHeaders\(\)\)/)
  assert.match(fn, /!hasJob\.value \|\| jobRunning\.value/)
  assert.match(fn, /job\.value = null/)
  assert.match(fn, /failedCopied\.value = false/)
  assert.match(source, /function accountHeaders\(\) \{\s*return \{ headers: \{ 'x-account-id'/)
})

test('手动加好友：「清空之前的申请记录」常驻显示，无记录时禁用，保留二次确认', () => {
  const start = source.indexOf('manual-friend-add__history')
  const end = source.indexOf('infoText', start)
  const block = source.slice(start, end)
  assert.doesNotMatch(block, /v-if="appliedRecordCount > 0/)
  assert.match(block, /:disabled="appliedRecordCount === 0 \|\| clearing/)
  assert.match(block, /clearConfirming \? '确认清空之前的申请记录？' : '清空之前的申请记录'/)
  assert.match(block, /@click="clearAppliedHistory"/)
  assert.doesNotMatch(source, />\s*清空记录\s*</)
  const fn = source.slice(source.indexOf('async function clearAppliedHistory()'), source.indexOf('async function clearJobLog()'))
  assert.match(fn, /if \(!clearConfirming\.value\) \{/)
  assert.match(fn, /setTimeout\(\(\) => \{\s*clearConfirming\.value = false\s*\}, 5000\)/)
  assert.match(fn, /api\.post\('\/api\/friends\/manual-add\/clear-applied', \{\}, accountHeaders\(\)\)/)
})
