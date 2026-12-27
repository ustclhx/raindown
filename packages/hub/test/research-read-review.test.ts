import { afterAll, expect, test } from 'bun:test'
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fail, kbGetOp, kbSearchOp, ok, type Result, renderEntry } from '@raindown/core'
import { Hono } from 'hono'
import { createKbRoutes } from '../src/kb/index.ts'
import type { AuthInfo, RoleAuth } from '../src/server/auth.ts'

const root = mkdtempSync(join(tmpdir(), 'rk-read-'))
afterAll(() => rmSync(root, { recursive: true, force: true }))
const id = 'research/pine/r-abc012345678'
const workspace = 'ws/pine'
const query = '稀疏采样'
const mark = ['REVIEW', 'BLUE', '77'].join('-')
function make(withResearch: boolean) {
  const home = mkdtempSync(join(root, 'case-'))
  mkdirSync(join(home, 'brain/internal'), { recursive: true })
  for (const n of ['a', 'b'])
    writeFileSync(
      join(home, 'brain/internal', `${n}.md`),
      renderEntry({ type: 'note', title: query + n, summary: '摘要', workspace }, query),
    )
  if (withResearch) {
    mkdirSync(join(home, 'brain/research/pine'), { recursive: true })
    writeFileSync(
      join(home, 'brain', `${id}.md`),
      renderEntry(
        {
          title: query + mark,
          workspace,
          summary: mark,
          sources: [mark],
          written_by: 'user',
          written_at: '2026-10-01T00:00:00Z',
          expires_on: '2099-12-31',
        },
        mark,
      ),
    )
  }
  return home
}
const role = (external = true, workspaces = [workspace]): RoleAuth => ({
  kind: 'role',
  credential: { id: 'test', kind: 'automated', delegate: false },
  principal: {
    id: 'pine',
    name: 'pine',
    kind: 'automated',
    owner: 'user',
    workspaces,
    reads_external: external,
    claim_minutes: 30,
    can: [],
  },
})
function client(
  home: string,
  auth: AuthInfo,
  recheck?: () => Result<RoleAuth>,
  now?: () => number,
  taskValid = () => true,
) {
  const app = new Hono()
  app.use('*', async (c, next) => {
    c.set('auth', auth)
    if (auth.kind === 'user') c.set('actor', 'codex')
    if (auth.kind === 'task') c.set('taskRecheck', taskValid)
    if (auth.kind === 'role') c.set('roleRecheck', async () => (recheck ? recheck() : ok(auth)))
    await next()
  })
  app.route('/', createKbRoutes({ home, ...(now ? { now } : {}) }))
  return async (path: string, input: unknown) => {
    const response = await app.request(`/v1/kb/${path}`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify(input),
    })
    return JSON.stringify([
      response.status,
      Array.from(response.headers.entries()),
      await response.text(),
    ])
  }
}
test('相同请求在两份库的完整响应相同，标识变体、限量排序和未命中均覆盖', async () => {
  const homes = [make(true), make(false)] as const
  const remote: AuthInfo[] = [
    role(),
    role(false),
    role(true, ['ws/oak']),
    { kind: 'task', task: { actor: 'worker', workspace, task_id: 't', lease_id: 'l', attempt: 1 } },
    { kind: 'bound', token_id: 's' },
    { kind: 'user' },
  ]
  const requests: [string, unknown][] = [
    ['search', { query, limit: 1 }],
    ['search', { query: mark }],
    ['search', { query: '空白' }],
    ['query', { filters: ['type=note'] }],
  ]
  for (const variant of [
    id.toUpperCase(),
    encodeURIComponent(id),
    id.replace('/', '//'),
    id + 'x'.repeat(520),
    id.replace('pine', 'oak'),
    id.replace('r-', 'ｒ-'),
  ])
    requests.push(['get', { id: variant }])
  for (const auth of remote) {
    const a = client(homes[0], auth),
      b = client(homes[1], auth)
    const cases = [...requests]
    if (auth !== remote[0]) cases.push(['get', { id }], ['search', { query, research: true }])
    for (const [path, body] of cases) {
      const first = await a(path, body),
        second = await b(path, body)
      expect([auth.kind, path, first === second, first.startsWith('[500')]).toEqual([
        auth.kind,
        path,
        true,
        false,
      ])
    }
  }
  for (const actor of ['user', 'codex', 'workspace', 'degraded']) {
    const user = actor === 'user'
    const view = async (home: string) => {
      const ctx = {
        home,
        actor: actor === 'degraded' || actor === 'workspace' ? 'codex' : actor,
        via: user || actor === 'degraded' ? ('cli' as const) : ('mcp' as const),
        ...(actor === 'workspace' ? { binding: { workspace, task: 'w' } } : {}),
      }
      const plain = await kbSearchOp.run({ query, limit: 1 }, ctx)
      if (!plain.ok || plain.data.results.length !== 1) throw new Error('可信对照未命中')
      return JSON.stringify([
        plain,
        ...(user
          ? []
          : [await kbGetOp.run({ id }, ctx), await kbSearchOp.run({ query, research: true }, ctx)]),
      ])
    }
    expect((await view(homes[0])) === (await view(homes[1]))).toBe(true)
  }
})

test('复核撤销、角色删除、权限变化及重读期间再次变化时，拒绝旧结果', async () => {
  const home = make(true)
  const denied = fail('failure', 'unauthorized', '未授权')
  const missing = fail('failure', 'role_unavailable', '角色不可用')
  const reduced = ok(role(false))
  const cases: [Result<RoleAuth>[], string][] = [
    [[denied], 'unauthorized'],
    [[missing, missing], 'role_unavailable'],
    [[reduced, reduced, denied], 'unauthorized'],
    [[reduced, reduced, ok(role())], 'role_unavailable'],
    [[reduced, reduced, reduced], ''],
  ]
  for (const [path, input] of [
    ['get', { id }],
    ['search', { query, research: true }],
  ] as const) {
    expect((await client(home, role())(path, input)).includes(mark)).toBe(true)
    for (const [steps, code] of cases) {
      let i = 0
      const response = await client(home, role(), () => steps[i++] ?? denied)(path, input)
      const expected = code
        ? response.includes(code)
        : response === (await client(home, role(false))(path, input))
      expect([i, expected, response.includes(mark)]).toEqual([steps.length, true, false])
    }
  }
})

test('普通的检索、读取、字段查询：读的过程中撤了项目，返回里没有原来项目的内容', async () => {
  const home = make(false)
  const moved = ok(role(false, ['ws/oak']))
  const requests: [string, unknown][] = [
    ['search', { query: 'zzzz' }],
    ['search', { query }],
    ['search', {}],
    ['get', { id: 'internal/a' }],
    ['query', { filters: ['type=note'] }],
  ]
  const task: AuthInfo = {
    kind: 'task',
    task: { actor: 'worker', workspace, task_id: 't', lease_id: 'l', attempt: 1 },
  }
  for (const [path, input] of requests) {
    // 对照：权限没变时读得到。
    const before = await client(home, role(false))(path, input)
    expect([path, before.includes('internal/a')]).toEqual([path, true])
    const after = await client(home, role(false), () => moved)(path, input)
    expect(after).toBe(await client(home, role(false, ['ws/oak']))(path, input))
    expect(after.includes(`${query}a`)).toBe(false)
    // 派工凭证失效：拒绝，不给已经读到的。
    expect((await client(home, task)(path, input)).includes('internal/a')).toBe(true)
    const ended = await client(home, task, undefined, undefined, () => false)(path, input)
    expect([ended.startsWith('[401'), ended.includes('internal/a')]).toEqual([true, false])
  }
}, 30_000)

test('重读按当前文件，跨零点按中枢时钟，到期当天可搜，次日可按编号读', async () => {
  const home = make(true)
  let now = new Date(2099, 11, 31, 23, 59, 59).getTime()
  const read = client(home, role(), undefined, () => now)
  expect((await read('search', { query, research: true })).includes(mark)).toBe(true)
  now += 1000
  expect((await read('search', { query, research: true })).includes(mark)).toBe(false)
  expect((await read('get', { id })).replaceAll('\\', '').includes('"expired":true')).toBe(true)
  let checks = 0
  const remove = client(home, role(), () => {
    if (!checks++) rmSync(join(home, 'brain', `${id}.md`))
    return ok(role(true, [workspace, 'ws/oak']))
  })
  const result = await remove('get', { id })
  expect([checks, result.includes('not_found'), result.includes(mark)]).toEqual([3, true, false])
})

test('角色会话中枢请求中断不读本机同编号的调研', async () => {
  const home = make(true)
  let calls = 0
  const ctx = {
    home,
    actor: 'role:pine',
    via: 'mcp' as const,
    binding: {
      kind: 'role' as const,
      role: 'pine',
      channel: {
        kind: 'network' as const,
        bearer: 'fixture',
        fetch: async () => {
          calls++
          throw new Error('中枢停止')
        },
      },
    },
  }
  for (const result of [
    await kbGetOp.run({ id }, ctx),
    await kbSearchOp.run({ query, research: true }, ctx),
  ])
    expect(!result.ok && !JSON.stringify(result).includes(mark)).toBe(true)
  expect(calls).toBe(2)
})
