import { afterEach, describe, expect, test } from 'bun:test'
import { ENDPOINTS, type EndpointDef, fail, fillPath } from '@raindown/core'
import { answersConfig } from '../../core/test/bot-progress-helpers.ts'
import { type RunningHub, runHub } from '../src/index.ts'
import {
  BODY_MARK,
  demoBot,
  type FakeBots,
  fakeBots,
  gate,
  PLAN,
  unchanged,
  V1,
  V2,
} from './bot-archive-fixtures.ts'
import {
  collectingLogger,
  E2eClock,
  httpCall,
  type LogLines,
  userTokenOf,
} from './roles-e2e-fixtures.ts'
import {
  boundRecord,
  boundSecret,
  cleanRoots,
  roleHome,
  roleRecord,
  roleSecret,
  writePrincipal,
  writeRegistry,
} from './roles-fixtures.ts'

/** 中枢接上 bot 存档之后（add-bot-archive 1.6）：定时、启动补跑、停机、各个接口和谁能用。存档用内存假件。 */

const roots: string[] = []
let hub: RunningHub | undefined
afterEach(async () => {
  await hub?.stop()
  hub = undefined
  cleanRoots(roots)
})

async function start(archive: FakeBots, clock?: E2eClock) {
  const home = await roleHome(roots, 'raindown-bots-')
  writePrincipal(home, 'helper')
  writePrincipal(home, 'outside', { name: '外部 bot', kind: 'automated', reads_external: true })
  writeRegistry(home, [
    roleRecord(1, 'helper', 'human'),
    roleRecord(2, 'outside', 'automated'),
    boundRecord(1, 'claude'),
  ])
  const logs: LogLines = []
  const started = await runHub({
    home,
    port: 0,
    ...(clock ? { clock } : {}),
    logger: collectingLogger(logs) as never,
    secrets: { watch: false },
    inbox: { watch: false, channels: [] },
    botArchive: archive,
  })
  if (!started.ok) throw new Error(started.error.code)
  hub = started.data
  const url = hub.url
  const token = userTokenOf(home)
  return {
    logs,
    url,
    token,
    user: (path: string, body?: unknown) =>
      httpCall(url, path, token, body === undefined ? {} : { body }),
  }
}
async function until(check: () => boolean) {
  const end = Date.now() + 5000
  while (!check() && Date.now() < end) await Bun.sleep(5)
  expect(check()).toBe(true)
}
const count = (a: FakeBots, call: string) => a.calls.filter((c) => c === call).length

describe('什么时候核对', () => {
  test('启动补跑不挡监听；停机等正在做的那一轮结束', async () => {
    const archive = fakeBots(demoBot())
    const g = gate()
    let finished = false
    archive.behave.set('demo-bot', async () => {
      await g.passed
      finished = true
      return unchanged('demo-bot')
    })
    const { user } = await start(archive)
    // 中枢已经起来、接口能用，补跑的那一轮还没做完。
    await until(() => count(archive, 'sync:demo-bot') === 1)
    expect((await user('/v1/health')).status).toBe(200)
    expect(finished).toBe(false)
    let stopped = false
    const stop = (hub as RunningHub).stop().then(() => {
      stopped = true
    })
    await Bun.sleep(50)
    expect(stopped).toBe(false)
    g.open()
    await stop
    expect(finished).toBe(true)
    expect(count(archive, 'sync:demo-bot')).toBe(1)
  }, 30_000)

  test('每 15 分钟一轮', async () => {
    const archive = fakeBots(demoBot())
    const clock = new E2eClock()
    await start(archive, clock)
    await until(() => count(archive, 'sync:demo-bot') === 1)
    // 启动补的那一轮收尾之后再推进时钟。
    await Bun.sleep(20)
    for (const n of [2, 3]) {
      await clock.advance(15 * 60_000)
      await until(() => count(archive, 'sync:demo-bot') === n)
      await Bun.sleep(20)
    }
  }, 30_000)
})

describe('接口', () => {
  test('本人：登记、列出、查看、修改、核对、历史、差异、取出、移除', async () => {
    const archive = fakeBots()
    const { user, logs } = await start(archive)
    const root = '/tmp/raindown-demo/demo-bot'
    const added = await user('/v1/bots', { id: 'demo-bot', name: '示例 bot', root })
    expect([added.status, added.body.data]).toEqual([
      201,
      { bot: demoBot(), earlier: null, progress: null },
    ])
    expect((await user('/v1/bots', { id: 'demo-bot', name: 'x', root })).status).toBe(409)
    const change = { exclude: ['AGENTS.md'], append_only: ['MEMORY.md'] }
    const edited = await user('/v1/bots/demo-bot', change)
    expect(edited.body.data.bot).toEqual(demoBot('demo-bot', change))
    // 清单：试读不登记；改登记时带上就写进去。
    const lists = [
      { title: '日程', command: ['/usr/bin/true'], items: '', fields: { 名字: 'name' } },
    ]
    const tried = await user('/v1/bots/lists/try', { lists })
    expect([tried.status, tried.body.data]).toEqual([
      200,
      { lists: [{ title: '日程', items: [{ 名字: '早上好' }] }] },
    ])
    expect(archive.bots.get('demo-bot')?.lists).toEqual([])
    const none = await user('/v1/bots/lists/try', { lists: [] })
    expect([none.status, archive.calls.filter((c) => c === 'try-lists').length]).toEqual([400, 1])
    expect((await user('/v1/bots/demo-bot', { lists })).body.data.bot.lists).toEqual(lists)
    const seen = [
      await user('/v1/bots'),
      await user('/v1/bots/demo-bot'),
      await user('/v1/bots/demo-bot/sync', {}),
      await user('/v1/bots/demo-bot/versions?limit=1'),
      await user('/v1/bots/demo-bot/export', { to: '/tmp/raindown-out' }),
    ]
    expect(seen.map((r) => r.status)).toEqual([200, 200, 200, 200, 200])
    expect(seen[1]?.body.data.files[0].path).toBe('记忆/每日 笔记.md')
    expect(seen[3]?.body.data).toMatchObject({ versions: [{ commit: V2 }], more: true })
    // 只有看差异时有正文。
    for (const r of seen) expect(r.text.includes(BODY_MARK)).toBe(false)
    const diff = await user('/v1/bots/demo-bot/versions/latest')
    expect(diff.text.includes(BODY_MARK)).toBe(true)
    expect((await user(`/v1/bots/demo-bot/versions/${'0'.repeat(40)}`)).status).toBe(404)
    const relative = await user('/v1/bots/demo-bot/export', { to: 'out' })
    expect([relative.status, relative.body.error.code]).toEqual([400, 'export_target_invalid'])
    expect(archive.calls.filter((c) => c.startsWith('export:'))).toEqual([
      'export:/tmp/raindown-out',
    ])
    expect((await user('/v1/bots/demo-bot/remove', {})).body.data).toEqual({ id: 'demo-bot' })
    expect((await user('/v1/bots/demo-bot/sync', {})).status).toBe(404)
    expect(logs.join('\n').includes(BODY_MARK)).toBe(false)
  }, 30_000)

  test('平台签收：没登记的 bot、写错的请求都指出来；登记里自带确认标记的不收', async () => {
    const archive = fakeBots(demoBot())
    const { user } = await start(archive)
    // 试读看的是数据目录里的登记文件，这里没有；真的登记见 bot-check-answers.test.ts。
    const path = '/v1/bots/demo-bot/check-answers'
    const digest = 'a'.repeat(64)
    for (const body of [{}, { task: 't-1', item: 'i-1' }]) {
      const r = await user(path, body)
      expect([body, r.status, r.body.error.code]).toEqual([body, 404, 'bot_not_found'])
    }
    for (const body of [
      { item: 'i-1' },
      { confirm: '改过' },
      { sign: true },
      { confirm: digest },
      { confirm: digest, task: 't-1' },
    ]) {
      const r = await user(path, body)
      expect([body, r.status, r.body.error.code]).toEqual([body, 400, 'invalid_arguments'])
    }
    // 正向对照：同一份登记不带确认标记就能写。
    const answers = answersConfig({ command: (...args) => ['/bin/demo', ...args] })
    const progress = (more: object) => ({
      platform: '示例平台',
      open: ['/bin/demo', 'open'],
      recent: ['/bin/demo', 'recent'],
      items: '',
      fields: { id: 'id', title: 'title', status: 'status', updated_at: 'at' },
      status: { open: 'doing' },
      answers: { ...answers, ...more },
    })
    const confirmed = { digest, at: '2026-12-20T08:00:00.000Z' }
    const before = archive.calls.length
    for (const [to, body] of [
      ['/v1/bots', { id: 'demo-two', name: '示例' }],
      ['/v1/bots/demo-bot', {}],
    ] as const) {
      const r = await user(to, { ...body, progress: progress({ confirmed }) })
      expect([to, r.status, r.body.error.code]).toEqual([to, 400, 'invalid_arguments'])
    }
    expect(archive.calls.length).toBe(before)
    const written = await user('/v1/bots/demo-bot', { progress: progress({}) })
    expect(written.body.data.bot.progress.answers).toEqual(answers)
  }, 30_000)

  test('核对出错时内部原文不进响应；请求体不合法时不回显填的值', async () => {
    const archive = fakeBots(demoBot())
    const { user, logs } = await start(archive)
    archive.behave.set('demo-bot', () => {
      throw new Error(BODY_MARK)
    })
    const failed = await user('/v1/bots/demo-bot/sync', {})
    expect([failed.status, failed.body.error.code]).toEqual([500, 'internal_error'])
    expect(failed.text.includes(BODY_MARK)).toBe(false)
    archive.behave.set('demo-bot', () =>
      fail('failure', 'write_failed', BODY_MARK, { stderr: BODY_MARK }),
    )
    archive.diff = async () => {
      throw new Error(BODY_MARK)
    }
    for (const r of [
      await user('/v1/bots/demo-bot/sync', {}),
      await user('/v1/bots/demo-bot/versions/latest'),
      await user(`/v1/bots/${encodeURIComponent(BODY_MARK)}/sync`, {}),
    ]) {
      expect(r.status).toBeGreaterThanOrEqual(400)
      expect(r.text.includes(BODY_MARK)).toBe(false)
    }
    expect(logs.join('\n').includes(BODY_MARK)).toBe(false)
    const bad = await user('/v1/bots', { id: 'x', name: [BODY_MARK], root: '/tmp/x' })
    expect([bad.status, bad.text.includes(BODY_MARK)]).toEqual([400, false])
  }, 30_000)

  test('恢复：看能带回什么、看全一个文件、写；四种没做成的说清楚，只带出选过的文件名和原件文件夹', async () => {
    const archive = fakeBots(demoBot())
    const { user, logs } = await start(archive)
    const plan = await user(`/v1/bots/demo-bot/versions/${V1}/restore`)
    expect([plan.status, plan.body.data]).toEqual([200, PLAN])
    const one = await user(`/v1/bots/demo-bot/versions/${V1}/restore?path=long.md`)
    expect(one.body.data.files.map((f: { path: string }) => f.path)).toEqual(['long.md'])
    expect((await user(`/v1/bots/demo-bot/versions/${'0'.repeat(40)}/restore`)).status).toBe(404)
    expect((await user(`/v1/bots/demo-bot/versions/${V1}/restore?x=1`)).status).toBe(400)

    const body = {
      commit: V1,
      base: 'base-1',
      files: [{ path: 'MEMORY.md', lines: [3] }, { path: 'skills/run.sh' }],
    }
    const done = await user('/v1/bots/demo-bot/restore', body)
    expect([done.status, done.body.data.files]).toEqual([200, ['MEMORY.md', 'skills/run.sh']])
    expect(archive.restores).toEqual([body])
    for (const wrong of [
      { ...body, files: [] },
      { ...body, base: undefined },
      { ...body, files: [{ path: 'MEMORY.md', lines: [0] }] },
      { ...body, extra: BODY_MARK },
    ]) {
      const r = await user('/v1/bots/demo-bot/restore', wrong)
      expect([r.status, r.text.includes(BODY_MARK)]).toEqual([400, false])
    }
    expect(archive.restores).toHaveLength(1)

    const failing = async (code: string, details?: unknown, message = BODY_MARK) => {
      archive.restored = fail('failure', code, message, details)
      const r = await user('/v1/bots/demo-bot/restore', body)
      expect([code, r.text.includes(BODY_MARK)]).toEqual([code, false])
      return { status: r.status, ...r.body.error }
    }
    expect(await failing('bot_changed', { x: BODY_MARK })).toMatchObject({
      status: 409,
      message: expect.stringContaining('一个文件都没有换'),
    })
    expect(await failing('bot_restore_blocked', { x: BODY_MARK }, '没有选文件')).toMatchObject({
      status: 422,
      message: '没有选文件',
    })
    const undone = await failing('bot_restore_failed', { left: [BODY_MARK] })
    expect([undone.status, undone.details]).toEqual([500, undefined])
    expect(undone.message).toContain('已经换回原来的样子')
    const originals = '/tmp/raindown-demo/demo-bot/.raindown-restore-1'
    const partial = await failing('bot_restore_partial', {
      left: ['MEMORY.md', BODY_MARK],
      originals,
      stderr: BODY_MARK,
    })
    expect(partial.details).toEqual({ left: ['MEMORY.md'], originals })
    expect(partial.message).toContain(originals)
    // 文件夹不是恢复自己建的那种名字、细节对不上：不带出来。
    for (const details of [{ left: [], originals: `/tmp/${BODY_MARK}` }, undefined]) {
      expect((await failing('bot_restore_partial', details)).code).toBe('internal_error')
    }
    // 恢复前先存一版没成：说清一个都没换。
    expect((await failing('unstable')).message).toMatch(/一个文件都没有换。检查时文件一直在变/)
    archive.restorePlan = async () => fail('failure', 'unreadable', BODY_MARK)
    const unread = await user(`/v1/bots/demo-bot/versions/${V1}/restore`)
    expect([unread.status, unread.text.includes(BODY_MARK)]).toEqual([409, false])
    expect(unread.body.error.message).toContain('现在比不出能恢复什么')
    expect(logs.join('\n').includes(BODY_MARK)).toBe(false)
  }, 30_000)

  test('角色、外部 bot、助手（降级与绑定凭据）、无凭据访问每个接口都被拒绝，存档一次都没被调用', async () => {
    const archive = fakeBots(demoBot())
    const { url, token } = await start(archive)
    await until(() => count(archive, 'sync:demo-bot') === 1)
    archive.calls.length = 0
    const callers = [
      { token: roleSecret(1), status: 403 },
      { token: roleSecret(2), status: 403 },
      { token, headers: { 'X-Raindown-Actor': 'claude' }, status: 403 },
      { token: boundSecret(1), status: 403 },
      { token: null, status: 401 },
    ]
    const endpoints = Object.entries(ENDPOINTS as Record<string, EndpointDef>).filter(([, d]) =>
      d.path.startsWith('/v1/bots'),
    )
    expect(endpoints).toHaveLength(13)
    for (const [name, def] of endpoints) {
      expect([name, def.role, def.userOnly]).toEqual([name, 'deny', true])
      const path = fillPath(def.path, { id: 'demo-bot', commit: 'latest' })
      for (const c of callers) {
        const r = await httpCall(url, path, c.token, {
          method: def.method,
          ...(def.method === 'POST' ? { body: {} } : {}),
          ...(c.headers ? { headers: c.headers } : {}),
        })
        expect([name, r.status]).toEqual([name, c.status])
        expect(r.text.includes('示例 bot')).toBe(false)
      }
    }
    expect(archive.calls).toEqual([])
  }, 30_000)
})
