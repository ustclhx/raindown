import { afterEach, beforeEach, describe, expect, test } from 'bun:test'
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import {
  applyWakeEdit,
  editPrincipal,
  editRoleRequest,
  git,
  initRaindownHome,
  isSecretName,
  loadPrincipal,
  principalFile,
  registerKnownSecrets,
  WAKE_BODY_DEFAULT,
  WAKE_BODY_MAX_BYTES,
  WAKE_FORBIDDEN_HEADERS,
  WAKE_HEADER_NAME_MAX,
  WAKE_HEADER_VALUE_MAX,
  WAKE_HEADERS_MAX,
  type WakeConfig,
  wakeCleared,
  wakeHasKnownSecret,
  wakeSecretRefs,
  wakeSecretRules,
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
      expect(wake({ headers: { [shown]: 'v' } })[0]?.message).toContain('第 1 个请求头不能设')
    }
    expect(wake({ headers: { 'X-A': '1', 'x-a': '2' } })[0]?.message).toContain(
      '第 2 个请求头和前面的重名',
    )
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
      '只能写一处',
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
      expect(problems({ wake: { url, headers: { 'X-A': 'plain' } } })).toEqual([])
    }
    for (const url of [URL_, 'http://127.0.0.1:8787/hook', 'secret://bots/url']) {
      expect(at(url, 'secret://bots/demo')).toEqual([])
    }
  })
})

describe('放密钥的请求头只收引用（D15）', () => {
  test('按词认名字，不分大小写和写法；普通名字不算', () => {
    const secret = [
      'Authorization',
      'PROXY-AUTHORIZATION',
      'X-Api-Key',
      'x_api_key',
      'XApiKey',
      'XAPIKEY',
      'apikey',
      'X-Auth',
      'X-AuthToken',
      'X-Token2',
      'X-Hub-Signature-256',
      'Client-Secret',
      'X-Password',
      'X-Credentials',
      'X-Slacktoken',
    ]
    for (const name of secret) {
      expect([name, isSecretName(name)]).toEqual([name, true])
      expect(wake({ headers: { [name]: 'v' } })[0]?.message).toContain(
        '第 1 个请求头看名字是放密钥',
      )
      expect(wake({ headers: { [name]: 'secret://bots/demo' } })).toEqual([])
    }
    for (const name of [
      'X-Author',
      'X-Monkey',
      'X-Tokenizer',
      'X-Token-Count',
      'X-Max-Tokens',
      'X-Demo',
      'Accept-Language',
      'X-Design',
    ]) {
      expect([name, isSecretName(name)]).toEqual([name, false])
      expect(wake({ headers: { [name]: 'v' } })).toEqual([])
    }
  })

  test('名字和值的长度：文件和管理请求同一个上限', () => {
    const at = (name: number, value: number) => ({ ['x'.repeat(name)]: 'v'.repeat(value) })
    const request = (headers: unknown) =>
      editRoleRequest.safeParse({ wake_headers: headers }).success
    const fits = at(WAKE_HEADER_NAME_MAX, WAKE_HEADER_VALUE_MAX)
    expect([wake({ headers: fits }), request(fits)]).toEqual([[], true])
    for (const [headers, hint] of [
      [at(1, WAKE_HEADER_VALUE_MAX + 1), '值不能超过 4096 个字符'],
      [at(WAKE_HEADER_NAME_MAX + 1, 1), '名字不能超过 200 个字符'],
    ] as const) {
      expect(request(headers)).toBe(false)
      expect(wake({ headers })).toMatchObject([
        { path: 'wake.headers', message: expect.stringContaining(hint) },
      ])
    }
  })

  test('存不住的名字、不是文字的值：文件和管理请求都拒绝，只说第几个', () => {
    for (const [json, nth] of [
      ['{"__proto__":"v"}', 1],
      ['{"X-A":"v","__proto__":"secret://bots/a"}', 2],
      ['{"__proto__":{"X-A":"v"}}', 1],
      ['{"zzz-mark":5}', 1],
      ['{"X-A":"v","zzz-mark":null}', 2],
    ] as const) {
      const headers = JSON.parse(json)
      const found = wake({ headers })
      expect([json, found.map((p) => p.path)]).toEqual([json, ['wake.headers']])
      const r = editRoleRequest.safeParse({ wake_headers: headers })
      const issues = r.success ? [] : r.error.issues
      expect([json, issues.map((i) => i.path)]).toEqual([json, [['wake_headers']]])
      for (const m of [found[0]?.message, issues[0]?.message]) {
        expect(m).toContain(`第 ${nth} 个请求头`)
        expect(m?.includes('zzz-mark')).toBe(false)
      }
    }
    expect(wake({ body: '{"a":{"__proto__":"{{text}}"}}' }).map((p) => p.path)).toEqual([
      'wake.body',
    ])
    // 和内置方法同名的照常存得住。
    const same = { constructor: 'v', toString: 'v' }
    expect(
      principalFile.parse({ ...BASE, wake: { url: URL_, headers: same } }).wake?.headers,
    ).toEqual(same)
  })
})

describe('密钥从哪个字段、换什么写法进来都认得（D15）', () => {
  const at = (extra: Partial<Extract<WakeConfig, { url: string }>>): WakeConfig => ({
    url: URL_,
    pickup_minutes: 7,
    ...extra,
  })
  const run = (...command: string[]): WakeConfig => ({ command, pickup_minutes: 7 })
  const long = () => 'Ab1'.repeat(9)

  test('已登记的值：地址、鉴权引用、请求头、正文、命令参数，原样和混合编码都查', () => {
    const known = `zz${'marker'}q7w8e9`
    const off = registerKnownSecrets((t) => t.replaceAll(known, '[secret:test/known]'))
    try {
      const hex = (c: string) => `%${c.charCodeAt(0).toString(16)}`
      const first = `${hex(known[0] as string)}${known.slice(1)}`
      const forms = [
        known,
        first,
        // 另有一个单独的 %、一个半截的多字节片段，都不能让整段漏过。
        `${first}%`,
        `%zz${first}`,
        `%E4%BD${first}%FF`,
        [...known].map(hex).join(''),
        `%25${first.slice(1)}`,
      ]
      forms.forEach((v, i) => {
        const cases = {
          url: at({ url: `https://bot.example/hook?a=${v}` }),
          authorization: at({ authorization: `secret://${v}` }),
          header_value: at({ headers: { 'X-A': `a ${v}` } }),
          header_name: at({ headers: { [v]: 'v' } }),
          body: at({ body: JSON.stringify({ a: [`b ${v}`] }) }),
          body_name: at({ body: JSON.stringify({ [v]: 1 }) }),
          command: run('/bin/poke', `--x=${v}`),
        }
        for (const [where, w] of Object.entries(cases)) {
          expect([where, i, wakeHasKnownSecret(w)]).toEqual([where, i, true])
        }
      })
      expect(wakeHasKnownSecret(at({ headers: { 'X-A': '100%' }, body: '"50%"' }))).toBe(false)
    } finally {
      off()
    }
  })

  test('没登记的：Bearer、Basic、赋值和带前缀的，每个字段都查', () => {
    const basic = `Basic ${btoa(`demo:${long()}`)}`
    const rules = {
      url_param: at({ url: `https://bot.example/hook?access_token=${long()}` }),
      url_encoded: at({ url: `https://bot.example/${encodeURIComponent(`token=${long()}`)}` }),
      authorization: at({ authorization: `secret://${token()}` }),
      bearer_header: at({ headers: { 'X-A': `Bearer ${long()}` } }),
      basic_header: at({ headers: { 'X-A': basic } }),
      assign_header: at({ headers: { 'X-A': `password=${long()}` } }),
      encoded_header: at({ headers: { 'X-A': token().replace('_', '%5F') } }),
      name: at({ headers: { [token()]: 'v' } }),
      body_field: at({ body: JSON.stringify({ api_key: long() }) }),
      body_bearer: at({ body: JSON.stringify({ a: `Bearer ${long()}` }) }),
      command_joined: run('/bin/poke', `--token=${long()}`),
      url_second: at({ url: `https://bot.example/hook?tokenizer=sentencepiece&token=${long()}` }),
      header_second: at({ headers: { 'X-A': `tokenizer=sentencepiece&api_key=${long()}` } }),
      header_ampersand: at({ headers: { 'X-A': `password=a&${long()}` } }),
      client_secret: at({ headers: { 'X-A': `client_secret: ${long()}` } }),
      env_name: run('/usr/bin/env', `DB_PASSWORD=${long()}`, '/bin/poke'),
      joined_name: run('/bin/poke', `mytoken=${long()}`),
      command_named: run('/bin/poke', '--access_token', long()),
      command_client: run('/bin/poke', '--client-secret', long()),
      command_split: run('/bin/poke', '--token', long()),
      command_bearer: run('/bin/poke', '-H', `Authorization: Bearer ${long()}`),
    }
    for (const [where, w] of Object.entries(rules)) {
      expect([where, wakeSecretRules(w).length > 0]).toEqual([where, true])
    }
  })

  /** 名字里带 token、其实不是密钥的五种写法。 */
  const plain: Record<string, WakeConfig> = {
    url: at({ url: 'https://bot.example/hook?tokenizer=sentencepiece' }),
    url_params: at({ url: 'https://bot.example/hook?token_count=1&lang=zh-Hans-CN' }),
    command: run('/bin/poke', '--tokenizer=sentencepiece'),
    header: at({ headers: { 'X-Demo': 'tokenizer=sentencepiece' } }),
    body: at({ body: '{"tokenizer":"sentencepiece"}' }),
  }
  test.each(Object.entries(plain))('名字像但不是密钥的放行：%s', (_where, w) => {
    expect(wakeSecretRules(w)).toEqual([])
  })

  test('数量放行；网址参数的值只到下一个参数为止', () => {
    for (const w of [
      at({ url: 'https://bot.example/hook?token=1&lang=zh-Hans-CN' }),
      at({ url: 'https://bot.example/hook?max_tokens=100000000&token_limit=100000000' }),
      at({ body: '{"max_tokens":100000000,"tokenCount":"100000000"}' }),
      run('/bin/poke', '--token_limit', '100000000', '--maxTokens=100000000'),
      run('/bin/poke', '--token_file', '/etc/demo/token'),
    ]) {
      expect(wakeSecretRules(w)).toEqual([])
    }
  })

  test('引用、占位和普通内容不误报', () => {
    for (const w of [
      at({ url: 'secret://bots/token/demo', authorization: 'secret://bots/secret-token' }),
      at({ url: 'https://bot.example/hook?channel=weekly-report&key=path-part-4c1d' }),
      at({
        headers: { 'X-Api-Key': 'secret://bots/demo-bot/wake-key', 'X-Tokenizer': 'cl100k_base' },
      }),
      at({ body: '{"token":"{{role}}","text":"{{text}}","id":"{{id}}"}' }),
      run('/bin/poke', 'secret://bots/only-aa', '--token-file', '/etc/demo/token'),
    ]) {
      expect(wakeSecretRules(w)).toEqual([])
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
    // 正文和默认样子逐字相同就接着用，多一个空格就算改过；请求头照样清掉。
    expect(edit({ ...old, body: WAKE_BODY_DEFAULT }, next)).toEqual({
      after: { url: 'https://new.example/', body: WAKE_BODY_DEFAULT, pickup_minutes: 7 },
      cleared: { headers: ['X-A'], body: false },
    })
    expect(edit({ ...old, body: `${WAKE_BODY_DEFAULT} ` }, next)).toMatchObject({
      cleared: { body: true },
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

  test.each([
    { url: 'https://bot.example/hook?tokenizer=sentencepiece' },
    { url: 'https://bot.example/hook?token_count=1&lang=zh-Hans-CN' },
    { command: ['/bin/poke', '--tokenizer=sentencepiece'] },
    { url: URL_, headers: { 'X-Demo': 'tokenizer=sentencepiece' } },
    { url: URL_, body: '{"tokenizer":"sentencepiece"}' },
  ])('旧文件带着名字像密钥的普通参数：只改名能保存 %#', async (wake) => {
    writeFileSync(file(), JSON.stringify({ ...BASE, wake: { ...wake, pickup_minutes: 7 } }))
    expect((await edit({ name: '新名' })).ok).toBe(true)
    const loaded = await loadPrincipal(home, 'demo-bot')
    expect(loaded.ok && [loaded.data.name, loaded.data.wake]).toEqual([
      '新名',
      { ...wake, pickup_minutes: 7 } as WakeConfig,
    ])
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
      { headers: { 'X-A': secret } },
      { headers: { 'X-A': `Bearer ${secret.slice(4)}` } },
      { headers: { Authorization: `Bearer ${secret.slice(4)}` } },
      { headers: { [secret]: 'a\nb' } },
      { url: `https://bot.example/?token=${secret.slice(4)}` },
      { body: JSON.stringify({ k: secret }) },
      { body: `{"k":"${escaped}"}` },
    ]) {
      const r = await edit({ wake: { url: URL_, pickup_minutes: 7, ...extra } as WakeConfig })
      expect(!r.ok && r.error.code).toBe('invalid_role')
      expect(JSON.stringify(r).includes(secret.slice(4))).toBe(false)
      expect([text(), await commits()]).toEqual(before)
    }
  })
})
