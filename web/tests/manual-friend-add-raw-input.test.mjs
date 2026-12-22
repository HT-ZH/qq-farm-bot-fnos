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
