import { afterEach, beforeEach, describe, expect, test } from 'bun:test'
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import {
  applyWakeEdit,
  editPrincipal,
  git,
  initRaindownHome,
  loadPrincipal,
  principalFile,
  WAKE_BODY_MAX_BYTES,
  WAKE_FORBIDDEN_HEADERS,
  WAKE_HEADERS_MAX,
  type WakeConfig,
  wakeCleared,
  wakeSecretRefs,
} from '../src/index.ts'

/**
 * 角色文件的三个新字段（add-bot-connect 1.3，D13、D15）：`max_active`、`wake.headers`、`wake.body`。
 * 像密钥的样例运行时拼出，断言只比布尔值。
 */

const BASE = { name: '示例', kind: 'automated', owner: 'user', workspaces: ['ws/demo'], can: [] }
const URL_ = 'https://bot.example/hook'
const problems = (extra: Record<string, unknown>): { path: string; message: string }[] => {
  const r = principalFile.safeParse({ ...BASE, ...extra })
  return r.success
    ? []
    : r.error.issues.map((i) => ({ path: i.path.join('.'), message: i.message }))
}
const wake = (extra: Record<string, unknown>) => problems({ wake: { url: URL_, ...extra } })
const token = () => `gh${'p'}_${'A1b2C3d4'.repeat(5)}`

describe('同时最多做几张', () => {
  test('1–20 的整数；没写时读出来也没有这一项', () => {
    for (const n of [1, 20]) expect(problems({ max_active: n })).toEqual([])
    for (const n of [0, 21, 1.5, -1, '3']) {
      expect(problems({ max_active: n }).map((p) => p.path)).toEqual(['max_active'])
    }
    const bare = principalFile.parse(BASE)
    expect('max_active' in bare).toBe(false)
  })
})

describe('通知的请求头', () => {
  test('普通值和密钥引用都可以，最多 8 个', () => {
    expect(wake({ headers: { 'X-Demo': 'a b', 'X-Key': 'secret://bots/demo' } })).toEqual([])
    const many = (n: number) =>
      Object.fromEntries(Array.from({ length: n }, (_, i) => [`X-H${i}`, 'v']))
    expect(wake({ headers: many(WAKE_HEADERS_MAX) })).toEqual([])
    expect(wake({ headers: many(WAKE_HEADERS_MAX + 1) })[0]?.message).toContain('最多 8 个')
  })

  test('由发送时决定的、重复的、写法不对的都被拒，说明不回显值', () => {
    for (const name of WAKE_FORBIDDEN_HEADERS) {
      const shown = name.toUpperCase()
      expect(wake({ headers: { [shown]: 'v' } })[0]?.message).toContain(`不能设请求头 ${name}`)
    }
    expect(wake({ headers: { 'X-A': '1', 'x-a': '2' } })[0]?.message).toContain('写了两次')
    for (const headers of [
      { 'X A': 'v' },
      { 'X-A:': 'v' },
      { 名字: 'v' },
      { 'X-A': '' },
      { 'X-A': ' v' },
      { 'X-A': 'a\r\nX-B: b' },
      { 'X-A': '中文' },
      { 'X-A': 'secret://https://bot.example/zzz' },
    ]) {
      const found = wake({ headers })
      expect([JSON.stringify(headers), found.map((p) => p.path)]).toEqual([
        JSON.stringify(headers),
        ['wake.headers'],
      ])
      expect(found[0]?.message.includes('zzz')).toBe(false)
    }
  })

  test('authorization 只能写一处；只能和地址一起写', () => {
    const auth = { authorization: 'secret://bots/a' }
    expect(wake({ headers: { Authorization: 'secret://bots/b' } })).toEqual([])
    expect(wake({ ...auth, headers: { Authorization: 'secret://bots/b' } })[0]?.message).toContain(
      '只能写一个',
    )
    const command = { command: ['/bin/true'] }
    expect(problems({ wake: { ...command, headers: { 'X-A': 'v' } } })[0]?.path).toBe(
      'wake.headers',
    )
    expect(problems({ wake: { ...command, body: '{}' } })[0]?.path).toBe('wake.body')
  })

  test('用了密钥引用：地址要 https 或本机数字地址；普通值不受限制', () => {
    const at = (url: string, value: string) =>
      problems({ wake: { url, headers: { 'X-Key': value } } }).map((p) => p.path)
    for (const url of ['http://bot.example/hook', 'http://localhost:8787/hook']) {
      expect(at(url, 'secret://bots/demo')).toEqual(['wake.headers'])
      expect(at(url, 'plain')).toEqual([])
    }
    for (const url of [URL_, 'http://127.0.0.1:8787/hook', 'secret://bots/url']) {
      expect(at(url, 'secret://bots/demo')).toEqual([])
    }
  })
})

describe('通知的正文样板', () => {
  test('JSON、占位只在字符串值里、不超过 4096 字节', () => {
    const fine = [
      '{"text":"{{text}}","who":["{{role}}",{"n":"编号 {{id}}"}],"n":1}',
      '"{{text}}"',
      JSON.stringify({ a: 'x'.repeat(WAKE_BODY_MAX_BYTES - 8) }),
    ]
    for (const body of fine) expect(wake({ body })).toEqual([])
    const cases: [string, string][] = [
      ['', '合法的 JSON'],
      ['{"text":{{text}}}', '合法的 JSON'],
      ['{"text":"{{task}}"}', '能填的只有'],
      ['{"text":"{{ text }}"}', '能填的只有'],
      ['{"{{role}}":"a"}', '字段名里不能写占位'],
      [JSON.stringify({ a: 'x'.repeat(WAKE_BODY_MAX_BYTES - 7) }), '4096'],
      // 按字节算：汉字各三字节。
      [JSON.stringify({ a: '汉'.repeat(1400) }), '4096'],
    ]
    for (const [body, hint] of cases) {
      const found = wake({ body })
      expect(found.map((p) => p.path)).toEqual(['wake.body'])
      expect(found[0]?.message).toContain(hint)
    }
  })
})

describe('改叫醒方式（applyWakeEdit、wakeCleared）', () => {
  const old: WakeConfig = {
    url: URL_,
    authorization: 'secret://bots/a',
    headers: { 'X-A': 'secret://bots/h' },
    body: '{"t":"{{text}}"}',
    pickup_minutes: 7,
  }
  const edit = (before: WakeConfig | undefined, input: Parameters<typeof applyWakeEdit>[1]) => {
    const r = applyWakeEdit(before, input)
    if (!r.ok) return r.error.code
    const after = r.data === null ? undefined : (r.data ?? before)
    return { after, cleared: wakeCleared(before, after, input) }
  }

  test('只给请求头或正文：保留地址、鉴权和时长，只换那一项；空的表示清除', () => {
    expect(edit(old, { wake_headers: { 'X-B': 'b' } })).toEqual({
      after: { ...old, headers: { 'X-B': 'b' } },
      cleared: null,
    })
    expect(edit(old, { wake_body: '{}' })).toEqual({ after: { ...old, body: '{}' }, cleared: null })
    const { headers: _h, ...noHeaders } = old
    const { body: _b, ...noBody } = old
    expect(edit(old, { wake_headers: {} })).toEqual({ after: noHeaders, cleared: null })
    expect(edit(old, { wake_body: '' })).toEqual({ after: noBody, cleared: null })
    expect(edit(old, { pickup_minutes: 9 })).toEqual({
      after: { ...old, pickup_minutes: 9 },
      cleared: null,
    })
  })

  test('给新地址：旧的不带过去，清掉了什么说得出来；同时给了新的就用新的', () => {
    const next = { wake_url: 'https://new.example/', wake_no_auth: true }
    expect(edit(old, next)).toEqual({
      after: { url: 'https://new.example/', pickup_minutes: 7 },
      cleared: { headers: ['X-A'], body: true },
    })
    expect(edit(old, { ...next, wake_headers: { 'X-B': 'b' } })).toEqual({
      after: { url: 'https://new.example/', headers: { 'X-B': 'b' }, pickup_minutes: 7 },
      cleared: { headers: [], body: true },
    })
    expect(edit(old, { ...next, wake_headers: {}, wake_body: '' })).toMatchObject({ cleared: null })
    expect(edit(old, { wake_self: true })).toEqual({
      after: undefined,
      cleared: { headers: ['X-A'], body: true },
    })
    expect(edit(old, { wake_command: '/bin/true' })).toMatchObject({
      cleared: { headers: ['X-A'], body: true },
    })
    expect(edit(undefined, next)).toMatchObject({ cleared: null })
  })

  test('没有地址可配、或和命令混用的被拒', () => {
    const command: WakeConfig = { command: ['/bin/true'], pickup_minutes: 7 }
    const headers = { 'X-A': 'v' }
    expect(edit(undefined, { wake_headers: headers })).toBe('wake_not_configured')
    for (const [before, input] of [
      [command, { wake_body: '{}' }],
      [old, { wake_command: '/bin/true', wake_headers: headers }],
      [old, { wake_self: true, wake_body: '{}' }],
    ] as const) {
      expect(edit(before, input)).toBe('invalid_arguments')
    }
  })

  test('请求头里的密钥引用也列进"用到的密钥"', () => {
    expect(wakeSecretRefs(old).map((r) => [r.field, r.path])).toEqual([
      ['authorization', 'bots/a'],
      ['headers', 'bots/h'],
    ])
  })
})

describe('读写文件', () => {
  let root: string
  let home: string
  const file = () => join(home, 'config', 'principals', 'demo-bot.yaml')
  const commits = async () =>
    (await git(join(home, 'config'), ['rev-list', '--count', 'HEAD'])).stdout.trim()
  const text = () => readFileSync(file(), 'utf8')
  const edit = (input: Parameters<typeof editPrincipal>[2]) =>
    editPrincipal(home, 'demo-bot', input, () => null)

  beforeEach(async () => {
    root = mkdtempSync(join(tmpdir(), 'raindown-connect-'))
    home = join(root, 'home')
    const init = await initRaindownHome(home)
    if (!init.ok) throw new Error(init.error.message)
    const workspaces = join(home, 'config', 'workspaces')
    mkdirSync(workspaces, { recursive: true })
    mkdirSync(join(home, 'config', 'principals'), { recursive: true })
    writeFileSync(
      join(workspaces, 'demo.yaml'),
      'id: demo\nkind: product\nname: demo\ndescription: 测试\nrepos: []\n',
    )
  })
  afterEach(() => rmSync(root, { recursive: true, force: true }))

  test('旧角色文件：改名再改回来逐字节相同，不补写新字段', async () => {
    const old =
      '# 角色：能领任务的身份。改这个文件立即生效。\nname: 示例\nkind: automated\nowner: user\nworkspaces:\n  - ws/demo\ncan: []\nclaim_minutes: 120\nwake:\n  url: https://bot.example/hook\n  authorization: secret://bots/hook\n  pickup_minutes: 7\n'
    writeFileSync(file(), old)
    expect((await edit({ name: '乙' })).ok).toBe(true)
    expect(text()).toBe(old.replace('示例', '乙'))
    expect((await edit({ name: '示例' })).ok).toBe(true)
    expect(text()).toBe(old)
    expect(/max_active|headers|body/.test(text())).toBe(false)
    const loaded = await loadPrincipal(home, 'demo-bot')
    expect(loaded.ok && 'max_active' in loaded.data).toBe(false)
  })

  test('写了的三个字段：改别的字段时原样保留', async () => {
    const set: WakeConfig = {
      url: URL_,
      headers: { 'X-Key': 'secret://bots/demo', 'X-Demo': 'a: "b"' },
      body: '{"text":"{{text}}\\n","id":"{{id}}"}',
      pickup_minutes: 7,
    }
    writeFileSync(
      file(),
      'name: 示例\nkind: automated\nowner: user\nworkspaces: [ws/demo]\ncan: []\n',
    )
    expect((await edit({ max_active: 3, wake: set })).ok).toBe(true)
    for (const step of [{ name: '新名' }, { claim_minutes: 30 }, { can: ['task_create'] }]) {
      expect((await edit(step)).ok).toBe(true)
      const loaded = await loadPrincipal(home, 'demo-bot')
      expect(loaded.ok && [loaded.data.max_active, loaded.data.wake]).toEqual([3, set])
    }
  })

  test('请求头或正文里像有密钥：不写文件、不提交、说明里没有这段内容', async () => {
    writeFileSync(
      file(),
      'name: 示例\nkind: automated\nowner: user\nworkspaces: [ws/demo]\ncan: []\n',
    )
    const secret = token()
    const before = [text(), await commits()]
    // 正文里换个写法（JSON 转义）也认得出。
    const escaped = `\\u${secret.charCodeAt(0).toString(16).padStart(4, '0')}${secret.slice(1)}`
    for (const extra of [
      { headers: { 'X-Key': secret } },
      { body: JSON.stringify({ k: secret }) },
      { body: `{"k":"${escaped}"}` },
    ]) {
      const r = await edit({ wake: { url: URL_, pickup_minutes: 7, ...extra } })
      expect(!r.ok && r.error.code).toBe('invalid_role')
      expect(JSON.stringify(r).includes(secret.slice(4))).toBe(false)
      expect([text(), await commits()]).toEqual(before)
    }
  })
})
