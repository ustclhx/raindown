import { afterAll, beforeAll, describe, expect, test } from 'bun:test'
import { readFileSync, renameSync } from 'node:fs'
import { join } from 'node:path'
import { ENTRY_AUTH_FALLBACK, ENTRY_AUTH_TEXT } from '../src/mcp-entry/index.ts'
import { MCP_ACCEPT } from './guard-cells.ts'
import { type CallerName, GUARD_ROLE, type GuardHub, startGuardHub } from './guard-harness.ts'
import { cleanRoots, principalPath } from './roles-fixtures.ts'

/**
 * 网络入口上认证层错误的说明是固定文字（add-bot-access D4）：认证只有一套裁决，有些说明按身份拼出来；
 * 从 `/v1/mcp` 出去时按码换成 `mcp-entry/text.ts` 的固定文字。这里
 * ① 静态核对：`server/auth.ts` 回的每个码、`app.ts` 兜底的 404 与 500 都在表里（以后加码没配说明时失败）；
 * ② 逐个触发：每个码在入口上实际回一次，说明等于固定文字，正文不含请求里的身份、凭据、路径，请求体一个字节都没读。
 */

const SRC = join(import.meta.dir, '..', 'src')

/** 一段源码里认证层会回的错误码：`errorResponse(c, '码', …)` 与 `fail('种类', '码', …)`。 */
export function authCodes(source: string): string[] {
  const found = new Set<string>()
  for (const m of source.matchAll(/errorResponse\(\s*c,\s*'([a-z_]+)'/g)) found.add(m[1] as string)
  for (const m of source.matchAll(/\bfail\(\s*'[a-z]+',\s*'([a-z_]+)'/g)) found.add(m[1] as string)
  return [...found].sort()
}

/** 判定：没配固定说明的码（空数组表示通过）。 */
export function missingTexts(codes: readonly string[], table: Readonly<Record<string, string>>) {
  return codes
    .filter((code) => !Object.hasOwn(table, code))
    .map(
      (code) => `认证层会回 ${code}，网络入口没有它的固定说明：在 hub/src/mcp-entry/text.ts 加一句`,
    )
}

describe('认证错误码都有固定说明（静态）', () => {
  test('server/auth.ts 的每个码、app.ts 兜底的 not_found 与 internal_error 都在表里', () => {
    const auth = authCodes(readFileSync(join(SRC, 'server', 'auth.ts'), 'utf8'))
    // 读对了文件：已知的几个码都扫得到（防止空跑通过）。
    for (const known of ['unauthorized', 'actor_mismatch', 'role_unavailable', 'scope_denied'])
      expect(auth).toContain(known)
    const app = readFileSync(join(SRC, 'app.ts'), 'utf8')
    const fallback = [
      ...app.matchAll(/app\.(?:notFound|onError)\([^)]*\)\s*=>\s*errorResponse\(c, '([a-z_]+)'/g),
    ].map((m) => m[1] as string)
    expect(fallback.sort()).toEqual(['internal_error', 'not_found'])
    expect(missingTexts([...auth, ...fallback], ENTRY_AUTH_TEXT)).toEqual([])
    // 说明本身不带占位或拼接痕迹，且互不相同。
    const texts = Object.values(ENTRY_AUTH_TEXT)
    expect(texts.every((t) => t.length > 0 && !/[{}$`]/.test(t))).toBe(true)
    expect(new Set(texts).size).toBe(texts.length)
  })

  test('反向：认证层新加一个码而表里没有，判定失败并写明怎么改', () => {
    // 模拟一处按身份拼说明的新拒绝（反引号与占位用字符拼出来，避免看着像模板字符串）。
    const source = `return errorResponse(c, 'brand_new_code', ${'`'}身份 ${'$'}{actor} 不行${'`'})`
    expect(missingTexts(authCodes(source), ENTRY_AUTH_TEXT)).toEqual([
      '认证层会回 brand_new_code，网络入口没有它的固定说明：在 hub/src/mcp-entry/text.ts 加一句',
    ])
  })
})

describe('认证错误码逐个在入口上触发（真实中枢）', () => {
  const roots: string[] = []
  let h: GuardHub
  beforeAll(async () => {
    h = await startGuardHub(roots)
  }, 60_000)
  afterAll(async () => {
    await h?.hub.stop()
    cleanRoots(roots)
  })

  const rand = Math.random().toString(36).slice(2, 10)
  const LIST = { jsonrpc: '2.0', id: 'auth-text-1', method: 'tools/list' }

  interface Case {
    caller: CallerName
    token?: string
    method?: string
    headers?: Record<string, string>
    /** 请求里出现的、响应里不许出现的内容（身份、凭据、路径）。 */
    echo: string[]
  }
  /** 发一次，返回"状态 码 / 说明是否等于固定文字 / 是否回显 / 请求体是否被读"。 */
  async function run(o: Case): Promise<string> {
    const token = o.token ?? h.tokens[o.caller]
    const before = h.mcpTraces().length
    const res = await fetch(`${h.hub.url}/v1/mcp`, {
      method: o.method ?? 'POST',
      headers: {
        ...(token ? { Authorization: `Bearer ${token}` } : {}),
        'Content-Type': 'application/json',
        ...MCP_ACCEPT,
        ...o.headers,
      },
      ...((o.method ?? 'POST') === 'POST' || o.method === 'PUT'
        ? { body: JSON.stringify(LIST) }
        : {}),
    })
    const text = await res.text()
    let doc: { error?: { code?: unknown; message?: unknown; details?: unknown } } = {}
    try {
      doc = JSON.parse(text)
    } catch {
      doc = {}
    }
    const code = String(doc.error?.code)
    const fixed = doc.error?.message === (ENTRY_AUTH_TEXT[code] ?? ENTRY_AUTH_FALLBACK)
    const echoes = [...o.echo, ...(token ? [token] : []), '/v1/mcp'].some((s) => text.includes(s))
    const trace = h.mcpTraces().slice(before)[0]
    return [
      `${res.status} ${code}`,
      `固定 ${fixed}`,
      `回显 ${echoes}`,
      `details ${doc.error?.details !== undefined}`,
      `读体 ${trace?.body_used === true}`,
    ].join('，')
  }
  const refused = (status: number, code: string) =>
    `${status} ${code}，固定 true，回显 false，details false，读体 false`

  test('每个认证层的码：说明等于固定文字、不回显请求内容、请求体没读', async () => {
    const ghost = `ghost-${rand}`
    const other = `other-${rand}`
    const got: Record<string, string> = {
      不带令牌: await run({ caller: 'none', echo: [] }),
      不认识的令牌: await run({ caller: 'none', token: `nope-${rand}`, echo: [] }),
      身份头格式不合法: await run({
        caller: 'role',
        headers: { 'X-Raindown-Actor': `bad actor ${rand}` },
        echo: [`bad actor ${rand}`, rand],
      }),
      两个身份头不一致: await run({
        caller: 'user',
        headers: { 'X-Raindown-Actor': ghost, 'X-Flow-Actor': other },
        echo: [ghost, other],
      }),
      角色凭据声明别的身份: await run({
        caller: 'role',
        headers: { 'X-Raindown-Actor': ghost },
        echo: [ghost, `role:${GUARD_ROLE}`],
      }),
      绑定令牌声明别的身份: await run({
        caller: 'bound',
        headers: { 'X-Raindown-Actor': ghost },
        echo: [ghost, 'codex'],
      }),
      唤醒令牌声明别的身份: await run({
        caller: 'wake',
        headers: { 'X-Raindown-Actor': ghost },
        echo: [ghost, 'supervisor'],
      }),
      派工令牌声明别的身份: await run({
        caller: 'task',
        headers: { 'X-Raindown-Actor': ghost },
        echo: [ghost],
      }),
      使用者声明保留身份: await run({
        caller: 'user',
        headers: { 'X-Raindown-Actor': 'supervisor' },
        echo: ['supervisor'],
      }),
      角色凭据带别的预期角色: await run({
        caller: 'role',
        headers: { 'X-Raindown-Expect-Role': other },
        echo: [other],
      }),
      非角色凭据带预期角色: await run({
        caller: 'user',
        headers: { 'X-Raindown-Expect-Role': other },
        echo: [other],
      }),
      派工令牌: await run({ caller: 'task', echo: [] }),
      角色用别的方法: await run({ caller: 'role', method: 'PUT', echo: ['PUT'] }),
      节点令牌: await run({ caller: 'node', echo: ['node:'] }),
      使用者用别的方法: await run({ caller: 'user', method: 'PUT', echo: ['PUT'] }),
    }
    expect(got).toEqual({
      不带令牌: refused(401, 'unauthorized'),
      不认识的令牌: refused(401, 'unauthorized'),
      身份头格式不合法: refused(400, 'invalid_arguments'),
      两个身份头不一致: refused(400, 'invalid_arguments'),
      角色凭据声明别的身份: refused(403, 'actor_mismatch'),
      绑定令牌声明别的身份: refused(403, 'actor_mismatch'),
      唤醒令牌声明别的身份: refused(403, 'actor_mismatch'),
      派工令牌声明别的身份: refused(403, 'actor_mismatch'),
      使用者声明保留身份: refused(403, 'reserved_actor'),
      角色凭据带别的预期角色: refused(403, 'role_mismatch'),
      非角色凭据带预期角色: refused(403, 'role_mismatch'),
      派工令牌: refused(403, 'forbidden'),
      角色用别的方法: refused(403, 'forbidden'),
      节点令牌: refused(403, 'scope_denied'),
      使用者用别的方法: refused(404, 'not_found'),
    })
    // 正向对照：同样的请求不带这些错，角色拿到清单。
    expect(await run({ caller: 'role', echo: [] })).toBe(
      '200 undefined，固定 false，回显 false，details false，读体 true',
    )
  })

  test('角色文件不在：role_unavailable 固定说明；放回后恢复', async () => {
    const file = principalPath(h.home, GUARD_ROLE)
    renameSync(file, `${file}.away`)
    try {
      expect(await run({ caller: 'role', echo: [`role:${GUARD_ROLE}`] })).toBe(
        refused(403, 'role_unavailable'),
      )
    } finally {
      renameSync(`${file}.away`, file)
    }
    expect((await run({ caller: 'role', echo: [] })).startsWith('200')).toBe(true)
  })

  test('别的接口不受影响：同一个身份不符在 /v1/tasks 上仍是原来那句（带身份）', async () => {
    const ghost = `ghost-${rand}`
    const res = await fetch(`${h.hub.url}/v1/tasks`, {
      headers: { Authorization: `Bearer ${h.tokens.role}`, 'X-Raindown-Actor': ghost },
    })
    const doc = (await res.json()) as { error: { code: string; message: string } }
    expect([res.status, doc.error.code, doc.error.message.includes(ghost)]).toEqual([
      403,
      'actor_mismatch',
      true,
    ])
  })
})
