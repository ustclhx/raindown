import { afterEach, describe, expect, test } from 'bun:test'
import { mkdirSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { writeEntry, writeKnowledge } from '@raindown/core'
import { stringify } from 'yaml'
import { VERDICT_REJECT_MESSAGE } from '../../core/src/outcomes/measure.ts'
import { MEASURE_SOURCE_MESSAGE } from '../../core/src/outcomes/source-check.ts'
import { internalHeaderOf } from '../../core/test/helpers.ts'
import { OTHER_WS, WS } from './delivery-fixtures.ts'
import {
  approveKb,
  brainState,
  CURATOR,
  doc,
  fingerprintKb,
  type KbEnv,
  kbEnv,
  proposeKb,
  readBrain,
  review,
} from './kb-diff-fixtures.ts'
import { stepClock } from './ledger-helpers.ts'

/**
 * 决策里的度量（add-decision-outcomes 第 3 节；decision-outcomes"决策里的度量""度量只用同项目的内部数据源"，
 * knowledge-tiers"决策给度量留位置"）：只有本人写入与批准知识差异才查度量的数据源；角色提差异只过头部模式。
 */

const envs: KbEnv[] = []
afterEach(() => {
  for (const e of envs.splice(0)) e.cleanup()
})
async function setup() {
  // 步长为 0 的时钟：四份提议的返回里连时间都相同，才能逐字节比较。
  const e = await kbEnv({ clock: stepClock(undefined, 0) })
  envs.push(e)
  return e
}

const measureOf = (source: string, over: Record<string, unknown> = {}) => ({
  metric: 'fail_rate',
  source,
  baseline: 5,
  target: 2,
  observe_days: 1,
  min_samples: 100,
  ...over,
})
const decisionDoc = (source: string, over: Record<string, unknown> = {}) =>
  doc(
    internalHeaderOf('decision', {
      workspace: WS,
      decided_on: '2026-12-20',
      judge_on: '2026-12-23',
      measure: measureOf(source),
      ...over,
    }),
  )
const path = (n: string) => `internal/decisions/${n}`
const file = (n: string) => `${path(n)}.md`

/** 直接在数据目录里放一份数据源文件（不经官方入口）。 */
function putSource(e: KbEnv, id: string, content: Record<string, unknown> | string) {
  const dir = join(e.home, 'config', 'sources')
  mkdirSync(dir, { recursive: true })
  writeFileSync(join(dir, `${id}.yaml`), typeof content === 'string' ? content : stringify(content))
}
const SOURCES = {
  good: { name: '本项目站点', workspace: WS, origin: 'internal' },
  ext: { name: '外部推送', workspace: WS, origin: 'external', writers: [] },
  other: { name: '别的项目站点', workspace: OTHER_WS, origin: 'internal' },
}
function putAll(e: KbEnv) {
  putSource(e, 'good-site', SOURCES.good)
  putSource(e, 'ext-feed', SOURCES.ext)
  putSource(e, 'other-site', SOURCES.other)
  putSource(e, 'bad-file', 'name: [未闭合')
}

const issuesOf = (r: {
  error?: { code?: string; details?: unknown }
}): { field: string; code: string; message: string }[] =>
  (r.error?.details as { issues?: { field: string; code: string; message: string }[] })?.issues ??
  []

describe('本人直接写', () => {
  test('同项目内部数据源、不存在的、读不出的放行；外部与别的项目的被拒并说清哪个、为什么、怎么改；被拒时知识库不变', async () => {
    const e = await setup()
    putAll(e)
    const write = (n: string, source: string) =>
      writeKnowledge(e.home, { id: path(n), content: decisionDoc(source) }, { actor: 'user' })
    for (const [n, src] of [
      ['ok-good', 'good-site'],
      ['ok-missing', 'new-site'],
      ['ok-broken', 'bad-file'],
    ] as const) {
      const r = await write(n, src)
      expect([n, r.ok]).toEqual([n, true])
    }
    const before = await brainState(e)
    for (const [n, src, why] of [
      ['no-ext', 'ext-feed', '外部数据源'],
      ['no-other', 'other-site', '别的项目'],
    ] as const) {
      const r = await write(n, src)
      expect(r.ok).toBe(false)
      if (r.ok) continue
      const [i] = issuesOf(r)
      expect([n, r.error.code, i?.field, i?.message.startsWith(MEASURE_SOURCE_MESSAGE)]).toEqual([
        n,
        'validation_failed',
        'measure.source',
        true,
      ])
      expect([
        i?.message.includes(src),
        i?.message.includes(why),
        i?.message.includes('改成'),
        i?.message.includes('judge_on'),
      ]).toEqual([true, true, true, true])
    }
    expect(await brainState(e)).toEqual(before)
  })

  test('先写决策、后建数据源：写入成功；数据源后来成了外部的，下一次写这条决策时才被查到', async () => {
    const e = await setup()
    const r = await writeKnowledge(
      e.home,
      { id: path('later'), content: decisionDoc('new-site') },
      { actor: 'user' },
    )
    expect(r.ok).toBe(true)
    putSource(e, 'new-site', SOURCES.ext)
    // 数据源后来成了外部的：改决策里别的字才会再查。
    const again = await writeKnowledge(
      e.home,
      { id: path('later'), content: decisionDoc('new-site', { title: '换个标题' }) },
      { actor: 'user' },
    )
    expect(again.ok).toBe(false)
  })

  test('verdict 被拒（说明是 VERDICT_REJECT_MESSAGE），知识库不变；同一份去掉 verdict 就写成', async () => {
    const e = await setup()
    putAll(e)
    const before = await brainState(e)
    const bad = await writeKnowledge(
      e.home,
      { id: path('v'), content: decisionDoc('good-site', { verdict: 'met' }) },
      { actor: 'user' },
    )
    expect(!bad.ok && bad.error.message.includes(VERDICT_REJECT_MESSAGE)).toBe(true)
    expect(await brainState(e)).toEqual(before)
    const good = await writeKnowledge(
      e.home,
      { id: path('v'), content: decisionDoc('good-site') },
      { actor: 'user' },
    )
    expect(good.ok).toBe(true)
  })

  test('统一写入口（writeEntry）也查：外部数据源被拒，同项目内部数据源通过', async () => {
    const e = await setup()
    putAll(e)
    const input = (n: string, src: string) => ({
      id: path(n),
      content: decisionDoc(src),
    })
    const bad = await writeEntry(e.home, input('w-ext', 'ext-feed'), { actor: 'user' })
    const good = await writeEntry(e.home, input('w-good', 'good-site'), { actor: 'user' })
    expect([bad.ok, !bad.ok && bad.error.code, good.ok]).toEqual([false, 'validation_failed', true])
  })
})

describe('角色提差异与本人批准', () => {
  test('同一份差异遇到四种数据源状态，角色所见一致，本人批准失败也不改变角色所见', async () => {
    const replies: string[] = []
    for (const source of [SOURCES.ext, SOURCES.other, undefined, 'name: [未闭合']) {
      const e = await setup()
      if (source) putSource(e, 'same-site', source)
      const r = await proposeKb(e, CURATOR, path('same'), decisionDoc('same-site'))
      expect(r.status).toBe(201)
      expect(r.text).not.toContain('same-site')
      const id = r.body.data.suggestion.id as string
      const visible = async () => {
        const list = await e.roleCall(CURATOR, 'GET', '/v1/suggestions')
        const detail = await e.roleCall(CURATOR, 'GET', `/v1/suggestions/${id}`)
        const inbox = await e.roleCall(CURATOR, 'GET', '/v1/inbox')
        expect([list.status, detail.status, inbox.status]).toEqual([200, 200, 403])
        expect(list.text).toContain(id)
        expect(detail.text).toContain(id)
        return [r.text, list.text, detail.text, inbox.text].join('\n').replaceAll(id, '<id>')
      }
      const snapshot = await visible()
      replies.push(snapshot)
      const before = await brainState(e)
      const result = await approveKb(e, id, { fingerprint: await fingerprintKb(e, id) })
      if (source === SOURCES.ext || source === SOURCES.other) {
        expect([result.status, result.body.error?.code]).toEqual([400, 'validation_failed'])
        expect(JSON.stringify(result.body)).toContain('measure.source')
        expect(await brainState(e)).toEqual(before)
        expect(await visible()).toBe(snapshot)
      } else {
        expect(result.status).toBe(200)
        expect(readBrain(e, file('same'))).toContain('same-site')
      }
    }
    expect(new Set(replies).size).toBe(1)
  }, 15_000)

  test('本人看到只改判定日或目标值的前后差异', async () => {
    const e = await setup()
    const id = path('edit')
    const written = await writeKnowledge(
      e.home,
      { id, content: decisionDoc('same-site') },
      { actor: 'user' },
    )
    expect(written.ok).toBe(true)
    for (const [over, field, from, to] of [
      [{ judge_on: '2026-12-24' }, 'judge_on', '2026-12-23', '2026-12-24'],
      [{ measure: measureOf('same-site', { target: 3 }) }, 'target', '2', '3'],
    ] as const) {
      const r = await proposeKb(e, CURATOR, id, decisionDoc('same-site', over))
      expect(r.status).toBe(201)
      const { diff } = await review(e, r.body.data.suggestion.id)
      expect(diff).toMatch(new RegExp(`^- *${field}: ${from}$`, 'm'))
      expect(diff).toMatch(new RegExp(`^[+] *${field}: ${to}$`, 'm'))
    }
  })

  test('角色提 verdict：头部模式拒绝，说明是 VERDICT_REJECT_MESSAGE；没有建议产生', async () => {
    const e = await setup()
    const r = await proposeKb(e, CURATOR, path('pv'), decisionDoc('good-site', { verdict: 'met' }))
    expect([r.status, r.text.includes(VERDICT_REJECT_MESSAGE)]).toEqual([400, true])
  })
})
