import { expect, test } from 'bun:test'
import { WAKE_RESULT_CODES, wakeResultCode, wakeResultPhrase, wakeTestHint } from '../src/index.ts'

// 网页上叫醒结果一律写成短语（add-bot-access 第 6 节文案定稿第 11 条）：每种结果码的写法逐条列出，
// 新增结果码时这里必须补一条，否则下面"覆盖全部固定写法"会失败。
const SHAPES: [string, string][] = [
  ['ok', '成功'],
  ['redirect_refused', '对方要求跳转到别处，没有跟过去'],
  ['timeout', '等回应超时'],
  ['unreachable', '连不上这个地址'],
  ['secret_missing', '存的网址或密钥用不了，没有发出'],
  ['spawn_failed', '程序启动不了'],
  ['skipped', '已无需通知，没有发出'],
  ['http_401', '对方拒绝访问 401'],
  ['http_403', '对方拒绝访问 403'],
  ['http_404', '对方返回 404'],
  ['http_500', '对方返回错误 500'],
  ['http_503', '对方返回错误 503'],
  ['exit_1', '命令出错结束（退出码 1）'],
  ['exit_127', '命令出错结束（退出码 127）'],
  ['signal_SIGTERM', '命令被中止'],
  ['signal_SIGKILL', '命令被中止'],
]

test('每种叫醒结果都有给人看的写法', () => {
  for (const [code, phrase] of SHAPES) {
    expect(wakeResultCode.safeParse(code).success).toBe(true)
    expect([code, wakeResultPhrase(code)]).toEqual([code, phrase])
  }
})

test('覆盖全部固定写法的结果码，且短语里不带英文结果码', () => {
  const listed = new Set(SHAPES.map(([code]) => code))
  for (const code of WAKE_RESULT_CODES) expect([code, listed.has(code)]).toEqual([code, true])
  for (const [, phrase] of SHAPES) expect(phrase).not.toMatch(/[a-z_]{4,}/)
})

test('网址存在密钥库里时，失败的提示让人去重新存网址；明文地址的提示不变', () => {
  for (const code of ['http_401', 'http_404', 'http_410', 'redirect_refused']) {
    expect(wakeTestHint('url', code, { url_stored: true })).toContain('raindown secrets set')
    expect(wakeTestHint('url', code)).not.toContain('raindown secrets set')
  }
  expect(wakeTestHint('url', 'unreachable', { url_stored: true })).toContain('密钥库里存的网址')
})
