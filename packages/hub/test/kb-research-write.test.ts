import { afterAll, beforeAll, describe, expect, test } from 'bun:test'
import { execFileSync } from 'node:child_process'
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { acquireWriteLock, localDate, ok, raindownPaths } from '@raindown/core'
import { stringify } from 'yaml'
import { createHubApp } from '../src/app.ts'
import { createKbResearchRoutes } from '../src/kb/research.ts'
import { type DataHub, dataHome, ROLE_TOKENS, slowPost, startDataHub } from './data-fixtures.ts'
import { cleanRoots, commitPrincipals, roleHome, writePrincipal } from './roles-fixtures.ts'

/**
 * 写外部调研的接口 `POST /v1/kb/research`（add-reviewed-knowledge 7.2；research-isolation"写外部调研"，
 * role-visibility"外部调研写入接口的格子"的正例与范围用例）。八种调用方的格子见 role-visibility-guard。
 *
 * 角色（data-fixtures 的凭据，这里改写角色文件）：
 * - `fr`：能读外部内容、开了"写外部调研"、只能进 ws/demo；
 * - `aa`：不能读外部内容、没开这项能力。
 *
 * 断言只比较状态码、错误码、标识、计数与布尔值，不打印正文。
 */

const WS = 'ws/demo'
const roots: string[] = []
afterAll(() => cleanRoots(roots))

const input = (over: Record<string, unknown> = {}) => ({
  workspace: WS,
  title: '竞品定价 RK7-TITLE',
  summary: '三家公开价格 RK7-SUMMARY',
  body: '正文 RK7-BODY\n',
  sources: ['https://example.com/RK7-SOURCE'],
  ...over,
})
const MARKS = ['RK7-TITLE', 'RK7-SUMMARY', 'RK7-BODY', 'RK7-SOURCE']

const brain = (home: string) => raindownPaths(home).brain
const git = (home: string, args: string[]) =>
  execFileSync('git', ['-C', brain(home), ...args], { encoding: 'utf8' })
const commits = (home: string) => Number(git(home, ['rev-list', '--count', 'HEAD']).trim())

/** fr 的角色文件：能读外部内容、开了写外部调研（可覆盖字段）。 */
function writeFr(home: string, over: Record<string, unknown> = {}) {
  writePrincipal(home, 'fr', {
    kind: 'automated',
    can: ['kb_research'],
    reads_external: true,
    workspaces: [WS],
    ...over,
  })
}

async function researchHome(): Promise<string> {
  const home = await dataHome(roots)
  writeFr(home)
  commitPrincipals(home)
  return home
}

const post = (h: DataHub, token: string | null, body: unknown) =>
  h.call('/v1/kb/research', token, { method: 'POST', body })

describe('经真实中枢写外部调研', () => {
  let h: DataHub
  beforeAll(async () => {
    h = await startDataHub(await researchHome())
  }, 60_000)
  afterAll(async () => {
    await h?.stop()
  })

  test('直接写成功且标未核实：回执只有编号、项目、到期日；多一次提交、说明与 log.md 只含标识；不进账本', async () => {
    const before = { commits: commits(h.home), seq: await h.seq() }
    const r = await post(h, ROLE_TOKENS.fr, input())
    expect(r.status).toBe(200)
    const data = r.body.data as { id: string; workspace: string; expires_on: string }
    // 到期日按中枢时钟：中枢那天加 90 天。
    const today = new Date(`${localDate(new Date(h.clock.now()))}T00:00:00Z`)
    today.setUTCDate(today.getUTCDate() + 90)
    expect([
      Object.keys(data).sort(),
      /^research\/demo\/r-[0-9a-f]{12}$/.test(data.id),
      data.workspace,
      data.expires_on,
      r.text.includes('sha'),
    ]).toEqual([
      ['expires_on', 'id', 'workspace'],
      true,
      WS,
      today.toISOString().slice(0, 10),
      false,
    ])
    expect([commits(h.home) - before.commits, (await h.seq()) - before.seq]).toEqual([1, 0])
    const message = git(h.home, ['log', '-1', '--format=%B'])
    const log = readFileSync(join(brain(h.home), 'log.md'), 'utf8')
    const lastLine = log.trimEnd().split('\n').at(-1) ?? ''
    expect([
      message.includes(data.id),
      MARKS.some((m) => message.includes(m) || log.includes(m)),
      lastLine.includes('research') && lastLine.includes(data.id),
    ]).toEqual([true, false, true])
    // 文件里的写入者是认证出的角色。
    const file = readFileSync(join(brain(h.home), `${data.id}.md`), 'utf8')
    expect(file.includes('written_by: role:fr')).toBe(true)
    // 有资格的身份读它带 unverified: true（正向对照：标记在被包住的 data 里）。
    const got = await h.call('/v1/kb/get', ROLE_TOKENS.fr, {
      method: 'POST',
      body: { id: data.id },
    })
    expect([got.status, got.body.data?.unverified, got.body.data?.tier]).toEqual([
      200,
      true,
      'research',
    ])
    // 本人经同一个接口写：写入者是 user。
    const mine = await h.user('/v1/kb/research', input({ title: '本人调研' }))
    expect(mine.status).toBe(200)
    const own = readFileSync(join(brain(h.home), `${mine.body.data.id}.md`), 'utf8')
    expect(own.includes('written_by: user')).toBe(true)
  })

  test('写到范围外与项目不存在同一回复（422 unknown_workspace），不写；只差项目名', async () => {
    const before = commits(h.home)
    const out = await post(h, ROLE_TOKENS.fr, input({ workspace: 'ws/demo-other' }))
    const none = await post(h, ROLE_TOKENS.fr, input({ workspace: 'ws/nope' }))
    expect([out.status, out.body.error?.code, none.status]).toEqual([422, 'unknown_workspace', 422])
    expect(out.text.replaceAll('ws/demo-other', 'X') === none.text.replaceAll('ws/nope', 'X')).toBe(
      true,
    )
    expect(commits(h.home)).toBe(before)
  })

  test('没开能力的角色 403 forbidden；请求里带身份、路径或中枢填写的字段按格式错误拒绝，不回显值；都不写', async () => {
    const before = commits(h.home)
    const aa = await post(h, ROLE_TOKENS.aa, input())
    expect([aa.status, aa.body.error?.code]).toEqual([403, 'forbidden'])
    const extras: Record<string, unknown>[] = [
      { written_by: 'user' },
      { written_at: '2026-01-01T00:00:00+08:00' },
      { expires_on: '2099-01-01' },
      { id: 'research/demo/r-0123456789ab' },
      { path: 'research/demo/r-0123456789ab.md' },
      { actor: 'user' },
    ]
    const got = []
    for (const extra of extras) {
      const r = await post(h, ROLE_TOKENS.fr, input(extra))
      const value = String(Object.values(extra)[0])
      got.push([r.status, r.body.error?.code, r.text.includes(value)])
    }
    expect(got).toEqual(extras.map(() => [400, 'invalid_arguments', false]))
    expect(commits(h.home)).toBe(before)
  })

  test('字段格式错误、文件过大和请求体过大分别提示，不按中枢故障处理', async () => {
    const before = commits(h.home)
    for (const [over, status, code] of [
      [{ title: '字'.repeat(201) }, 400, 'validation_failed'],
      [{ body: '字'.repeat(12000) }, 400, 'validation_failed'],
      [{ body: '字'.repeat(45000) }, 413, 'body_too_large'],
    ] as const) {
      const r = await post(h, ROLE_TOKENS.fr, input(over))
      expect([r.status, r.body.error?.code, MARKS.some((m) => r.text.includes(m))]).toEqual([
        status,
        code,
        false,
      ])
    }
    expect(commits(h.home)).toBe(before)
  })

  test('疑似密钥拒绝（422 secret_detected），错误里没有原文，不写', async () => {
    const before = commits(h.home)
    // 像密钥的样例运行时拼出。
    const fake = ['gh', 'p_', 'A1b2C3d4E5f6G7h8I9j0K1l2M3n4O5p6Q7r8'].join('')
    const r = await post(h, ROLE_TOKENS.fr, input({ body: `令牌 ${fake}\n` }))
    expect([r.status, r.body.error?.code, r.text.includes(fake)]).toEqual([
      422,
      'secret_detected',
      false,
    ])
    expect(commits(h.home)).toBe(before)
  })

  test('读完请求体之后重核：途中撤掉能力 403、移出项目 422、撤销凭据 401，都不写；不改时照常写成功', async () => {
    const body = JSON.stringify(input())
    const cases: [string, () => Promise<void>, [number, string | undefined]][] = [
      ['不改', async () => {}, [200, undefined]],
      ['撤掉能力', async () => writeFr(h.home, { can: [] }), [403, 'forbidden']],
      [
        '移出项目',
        async () => writeFr(h.home, { workspaces: ['ws/demo-other'] }),
        [422, 'unknown_workspace'],
      ],
    ]
    for (const [name, between, want] of cases) {
      writeFr(h.home)
      const before = commits(h.home)
      const r = await slowPost(h.hub.url, '/v1/kb/research', ROLE_TOKENS.fr, body, between)
      expect([name, r.status, r.body.error?.code]).toEqual([name, ...want])
      expect([name, commits(h.home) - before]).toEqual([name, want[0] === 200 ? 1 : 0])
    }
    writeFr(h.home)
    // 撤销凭据：途中本人撤掉 fr 的凭据。
    const before = commits(h.home)
    const r = await slowPost(h.hub.url, '/v1/kb/research', ROLE_TOKENS.fr, body, async () => {
      const revoked = await h.user('/v1/role-credentials/tok_000000000002/revoke', {})
      if (revoked.status !== 200) throw new Error(`撤销失败 ${revoked.status}`)
    })
    expect([r.status, r.body.error?.code, commits(h.home) - before]).toEqual([
      401,
      'unauthorized',
      0,
    ])
  }, 30_000)
})

describe('上限', () => {
  test('项目里已有 500 条未过期的外部调研：再写 409 research_full，没有新提交；过期的不算', async () => {
    const home = await researchHome()
    const dir = join(brain(home), 'research', 'demo')
    mkdirSync(dir, { recursive: true })
    const header = (expires_on: string) =>
      `---\n${stringify({
        title: '背景',
        summary: '背景',
        workspace: WS,
        sources: ['https://example.com/background'],
        written_by: 'user',
        written_at: '2026-12-01T10:00:00+08:00',
        expires_on,
      })}---\n背景\n`
    // 499 条未过期、1 条过期。
    for (let i = 0; i < 499; i++)
      writeFileSync(join(dir, `r-${i.toString(16).padStart(12, '0')}.md`), header('2099-01-01'))
    writeFileSync(join(dir, 'r-ffffffffffff.md'), header('2000-01-01'))
    git(home, ['add', '-A'])
    git(home, ['-c', 'user.name=t', '-c', 'user.email=t@example.invalid', 'commit', '-qm', '背景'])
    const h = await startDataHub(home)
    try {
      const first = await post(h, ROLE_TOKENS.fr, input())
      expect(first.status).toBe(200)
      const before = commits(home)
      const full = await post(h, ROLE_TOKENS.fr, input())
      expect([full.status, full.body.error?.code, commits(home)]).toEqual([
        409,
        'research_full',
        before,
      ])
    } finally {
      await h.stop()
    }
  }, 120_000)
})

describe('中枢时钟、写锁与停机（路由直接挂在中枢应用上）', () => {
  const USER = 'user-research-fixture'
  async function appOf(now: () => number, stopping: () => boolean) {
    const home = await roleHome(roots, 'raindown-research-route-')
    const app = createHubApp({
      token: USER,
      principals: async () => ok(undefined as never),
      mount: [{ path: '/', app: createKbResearchRoutes({ home, now, stopping }) }],
    })
    const send = async () => {
      const res = await app.request('/v1/kb/research', {
        method: 'POST',
        headers: { Authorization: `Bearer ${USER}`, 'Content-Type': 'application/json' },
        body: JSON.stringify(input()),
      })
      return {
        status: res.status,
        body: (await res.json()) as { data?: Record<string, string>; error?: { code: string } },
      }
    }
    return { home, send }
  }

  test('到期日与写入时间按中枢时钟，不按本机时间', async () => {
    const at = Date.parse('2031-03-01T12:00:00')
    const { home, send } = await appOf(
      () => at,
      () => false,
    )
    const r = await send()
    expect([r.status, r.body.data?.expires_on]).toEqual([200, '2031-05-30'])
    const file = readFileSync(join(brain(home), `${r.body.data?.id}.md`), 'utf8')
    expect(file.includes('written_at: 2031-03-01T12:00:00')).toBe(true)
  })

  test('与批准知识差异同一把写锁：锁被占着时不写；等锁期间中枢开始停止，拿到锁后 503 hub_busy、不写；不停就写成功', async () => {
    for (const stopDuringWait of [true, false]) {
      let stopping = false
      const { home, send } = await appOf(Date.now, () => stopping)
      const before = commits(home)
      const lock = await acquireWriteLock(home)
      if (!lock.ok) throw new Error(lock.error.code)
      const pending = send()
      let settled = false
      void pending.then(() => {
        settled = true
      })
      // 只用来说明"锁被占着时请求没完成"，不是等完成点。
      await Bun.sleep(300)
      expect([stopDuringWait, settled, commits(home)]).toEqual([stopDuringWait, false, before])
      if (stopDuringWait) stopping = true
      await lock.data.release()
      const r = await pending
      expect([stopDuringWait, r.status, r.body.error?.code, commits(home) - before]).toEqual(
        stopDuringWait ? [true, 503, 'hub_busy', 0] : [false, 200, undefined, 1],
      )
    }
  })
})
