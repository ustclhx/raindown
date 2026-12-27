import { afterEach, expect, test } from 'bun:test'
import { readFileSync } from 'node:fs'
import { registerKnownSecrets } from '@raindown/core'
import { type EntryHub, startEntryHub } from './mcp-entry-fixtures.ts'
import { cleanRoots, principalPath } from './roles-fixtures.ts'

/**
 * 改角色时密钥填错位置（add-bot-connect D15）：不论落在哪个字段、写成名字还是值、先因别的错误被拒，
 * 整个响应里都没有它，原来的设置不变。密钥样例运行时拼出，只断言布尔值。
 */

const roots: string[] = []
let hub: EntryHub | undefined
let off = () => {}
afterEach(async () => {
  off()
  await hub?.hub.stop()
  hub = undefined
  cleanRoots(roots)
})

test('四种办法逐个字段试：响应里没有标记，角色文件不变', async () => {
  hub = await startEntryHub(roots)
  const h = hub
  // 全小写：能当请求头的名字；已登记在案。
  const known = `zz${'marker'}q7w8e9`
  // 没登记、只是像密钥。
  const loose = 'Ab1'.repeat(9)
  off = registerKnownSecrets((t) => t.replaceAll(known, '[secret:test/known]'))
  const url = { wake_url: 'https://bot.example/a', wake_no_auth: true }
  const set = await h.user('/v1/roles/aa', {
    ...url,
    wake_headers: { 'X-A': 'v' },
    wake_body: '{"t":"{{text}}"}',
  })
  expect(set.status).toBe(200)
  const file = () => readFileSync(principalPath(h.home, 'aa'), 'utf8')
  const before = file()
  const encoded = `%${known.charCodeAt(0).toString(16)}${known.slice(1)}%`
  const own = (key: string, value: unknown) =>
    JSON.parse(`{${JSON.stringify(key)}:${JSON.stringify(value)}}`)

  const cases: Record<string, unknown> = {
    // 报错回显：先因为别的原因被拒。
    header_name_bad_value: { wake_headers: { [known]: 'a\nb' } },
    header_name_number: { wake_headers: { [known]: 5 } },
    header_name_twice: { wake_headers: { [known]: 'a', [known.toUpperCase()]: 'b' } },
    header_name_secret: { wake_headers: { [`${known}-token`]: 'v' } },
    header_value_ref: { wake_headers: { 'X-A': `secret://a b ${known}` } },
    headers_text: { wake_headers: known },
    url_broken: { ...url, wake_url: `ftp://${known}` },
    url_object: { ...url, wake_url: { [known]: 1 } },
    auth_plain: { wake_url: url.wake_url, wake_auth: known },
    auth_list: { wake_url: url.wake_url, wake_auth: [known] },
    args_object: { wake_command: '/bin/poke', wake_arg: [{ [known]: known }] },
    args_newline: { wake_command: '/bin/poke', wake_arg: [`${known}\n`] },
    unknown_field: { [known]: 'v' },
    // 混合编码。
    url_encoded: { ...url, wake_url: `https://bot.example/?a=${encoded}` },
    auth_encoded: { wake_url: url.wake_url, wake_auth: `secret://${encoded}` },
    header_encoded: { wake_headers: { 'X-A': encoded } },
    body_encoded: { wake_body: JSON.stringify({ a: encoded }) },
    args_encoded: { wake_command: '/bin/poke', wake_arg: [encoded] },
    // 特殊键。
    header_proto: { wake_headers: own('__proto__', known) },
    url_proto: { ...url, wake_url: own('__proto__', known) },
    auth_proto: { wake_url: url.wake_url, wake_auth: own('__proto__', known) },
    args_proto: { wake_command: '/bin/poke', wake_arg: own('__proto__', known) },
    body_proto: { wake_body: `{"__proto__":"${known}"}` },
    // 疑似密钥的明文。
    header_auth: { wake_headers: { Authorization: `Bearer ${loose}` } },
    header_key: { wake_headers: { 'X-Api-Key': loose } },
    header_bearer: { wake_headers: { 'X-A': `Bearer ${loose}` } },
    url_token: { ...url, wake_url: `https://bot.example/?token=${loose}` },
    auth_bearer: { wake_url: url.wake_url, wake_auth: `Bearer ${loose}` },
    body_token: { wake_body: JSON.stringify({ token: loose }) },
    args_token: { wake_command: '/bin/poke', wake_arg: ['--token', loose] },
  }
  for (const [name, body] of Object.entries(cases)) {
    const r = await h.user('/v1/roles/aa', body)
    const text = JSON.stringify(r.body).toLowerCase()
    expect([
      name,
      [400, 422].includes(r.status),
      text.includes(known),
      text.includes(loose.toLowerCase()),
      file() === before,
    ]).toEqual([name, true, false, false, true])
  }
  // 顶层的 __proto__ 只是个没人认的键：什么都不改。
  await h.user('/v1/roles/aa', own('__proto__', { wake_self: true }))
  expect(file() === before).toBe(true)
  // 普通的值照常能改。
  const fine = await h.user('/v1/roles/aa', {
    wake_headers: { 'X-A': 'plain', 'X-Key': 'secret://bots/a' },
  })
  expect([fine.status, file() === before]).toEqual([200, false])
})
