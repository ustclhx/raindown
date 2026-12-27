import { describe, expect, test } from 'bun:test'
import {
  principalWake,
  type WakeConfig,
  type WakeRecentRecord,
  wakeAddressProblem,
  wakeNotificationBody,
  wakeRequestBody,
  wakeTestHint,
} from '../src/index.ts'

/** 填正文样板、写通知地址有没有问题（add-bot-connect D15、D16，tasks 5.1）。 */

const withBody = (body?: string): WakeConfig => ({
  url: 'https://bot.example/hook',
  ...(body === undefined ? {} : { body }),
  pickup_minutes: 15,
})
const TEXT = 'Raindown 有事要你处理，请调用 task_claim。'

describe('正文样板', () => {
  test('没写样板：恰好三个字段，和以前逐字节相同', () => {
    expect(wakeRequestBody(withBody(), 'aa', 'n1')).toBe(
      '{"type":"raindown.wake","version":1,"role":"aa"}',
    )
    expect(wakeRequestBody(withBody(), 'aa', 'n1')).toBe(wakeNotificationBody('aa'))
  })

  test('只填字符串值；转义写法的占位也填；其余原样，包括排版、转义和放不进浮点数的数字', () => {
    const body =
      '{ "a": "{{role}}/{{id}}", "b": ["\\u007b{text}}", "引号\\"{{role}}"], "c": 12345678901234567890, "d": "\\u00e9", "type": 1.0 }'
    expect(wakeRequestBody(withBody(body), 'aa', 'n1')).toBe(
      `{ "a": "aa/n1", "b": ["${TEXT}", "引号\\"aa"], "c": 12345678901234567890, "d": "\\u00e9", "type": 1.0 }`,
    )
  })

  test('填进去的内容改不了结构', () => {
    const filled = wakeRequestBody(withBody('{"a":"{{id}}"}'), 'aa', '","b":"x\n$&')
    expect(JSON.parse(filled)).toEqual({ a: '","b":"x\n$&' })
  })
})

test('保存时：同一层有重名字段就拒绝，换个写法转义的也算；不同层、不同项里同名的照收', () => {
  const ok = (body: string) => principalWake.safeParse(withBody(body)).success
  for (const body of [
    '{"a":"{{unknown}}","a":42}',
    '{"a":1,"\\u0061":2}',
    '{"x":[{"b":1,"b":2}]}',
    '{"x":{"y":1},"x":{"y":1}}',
  ]) {
    expect([body, ok(body)]).toEqual([body, false])
  }
  for (const body of [
    '{"a":{"a":"a"},"b":["a","a"]}',
    '[{"a":1},{"a":":{"}]',
    '{"a":"a:","b":"a"}',
  ]) {
    expect([body, ok(body)]).toEqual([body, true])
  }
})

describe('通知地址有没有问题', () => {
  const record = (result: string | null, method: 'url' | 'command' = 'url'): WakeRecentRecord => ({
    started_at: '2026-12-21T02:00:00.000Z',
    duration_ms: result === null ? null : 1,
    method,
    result,
    trigger: 'auto',
    triggers: [],
    more_triggers: 0,
  })
  test('按最近一次有结果的写；会补发的、分不清的、成功的都不写', () => {
    const of = (...results: (string | null)[]) => wakeAddressProblem(results.map((r) => record(r)))
    expect(of('http_404')).toBe('通知地址有问题：对方回 404')
    expect(of('ok', 'http_401', 'skipped', null)).toBe('通知地址有问题：对方回 401')
    expect(of('redirect_refused')).toBe('通知地址有问题：对方要求跳转到别处，没有跟过去')
    expect(of('secret_missing')).toBe('通知地址有问题：存的网址或密钥用不了，没有发出')
    for (const fine of ['ok', 'http_429', 'http_503', 'http_500', 'timeout', 'unreachable']) {
      expect(of('http_404', fine)).toBeNull()
    }
    expect(wakeAddressProblem([])).toBeNull()
    expect(wakeAddressProblem([record('exit_1', 'command')])).toBeNull()
  })

  test('请求头的密钥取不到时，试一次的说明指的是请求头', () => {
    const hint = (reason: 'missing' | 'invalid') =>
      wakeTestHint('url', 'secret_missing', { secret_ref: 'headers', secret_reason: reason })
    expect(hint('missing')).toContain('请求头引用的密钥取不到')
    expect(hint('invalid')).toContain('请求头引用的密钥值含换行')
  })
})
