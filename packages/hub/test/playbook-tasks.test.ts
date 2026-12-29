import { afterEach, describe, expect, test } from 'bun:test'
import { mkdirSync, rmSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { git, raindownPaths, type TaskKnowledge } from '@raindown/core'
import { stringify } from 'yaml'
import { playbookRoom, talkRoom } from '../src/ledger/brief-room.ts'
import { entryInFile } from './entry-file.ts'
import {
  AA,
  BB,
  type Bench,
  BOOK,
  bookText,
  commitAll,
  ENTRY,
  FAR,
  NEAR,
  noteText,
  playbookHub,
  RISK,
  save,
  TERMS,
} from './playbook-fixtures.ts'
import { cleanRoots, writePrincipal } from './roles-fixtures.ts'
import { type Json, WS } from './wake-hub-fixtures.ts'

/** 按做法页建任务、固定的版本、带任务编号读固定的页（add-playbook-pages P2、P3、P4），在真实中枢里。 */

const roots: string[] = []
const benches: Bench[] = []
afterEach(async () => {
  for (const b of benches.splice(0)) await b.h.stop()
  cleanRoots(roots)
})
async function start() {
  const b = await playbookHub(roots)
  benches.push(b)
  return b
}
const knowledgeOf = async (b: Bench, id: string): Promise<Json> =>
  (await b.h.events()).find((e) => e.type === 'task.created' && e.task_id === id)?.payload.knowledge
const failed = (r: { status: number; body: Json }) => [r.status, r.body.error?.code]

/** 除请求的标识外逐字节相同才算一样。 */
const same = (r: { status: number; body: Json }, id: string) => [
  r.status,
  JSON.stringify(r.body).replaceAll(id, 'X'),
]

describe('按做法页建任务', () => {
  test('四种写法：只写约定、只写做法、都不写照用 general；都写返回 400，不建', async () => {
    const b = await start()
    const made = async (body: Record<string, unknown>) => {
      const { contract, deliverable } = b.must(await b.create(body)).task
      return [contract.playbook ?? null, contract.deliverable, deliverable.name]
    }
    expect(await made({})).toEqual(['weekly-report', 'weekly-report', 'weekly-report'])
    expect(await made({ playbook: undefined, deliverable: 'general' })).toEqual([
      null,
      'general',
      'general',
    ])
    expect(await made({ playbook: undefined })).toEqual([null, 'general', 'general'])
    const seq = (await b.h.events()).length
    const both = await b.create({ deliverable: 'general' })
    expect(failed(both)).toEqual([400, 'invalid_arguments'])
    expect(both.body.error.message).toContain('只写一样')
    expect((await b.h.events()).length).toBe(seq)
  }, 60_000)

  test('做法、必读页、指定的技能是同一页不行；没有“怎么跑”的、不存在的不行；手改提交了坏的写明哪一处，在跑的照常', async () => {
    const b = await start()
    await save(b.home, 'skills/hello', '---\nname: hello\ndescription: 打招呼\n---\n你好\n')
    const task = await b.open()
    const { claim_id } = await b.claim(AA, task)
    for (const [body, says] of [
      [{ skills: ['weekly-report'] }, '不用再指定'],
      [{ playbook: 'hello' }, '没有“怎么跑”'],
      [{ playbook: 'nope' }, 'nope'],
    ] as const) {
      const r = await b.create(body)
      expect([...failed(r), r.body.error.message.includes(says)]).toEqual([
        400,
        'invalid_arguments',
        true,
      ])
    }
    writeFileSync(
      join(raindownPaths(b.home).brain, `${BOOK}/SKILL.md`),
      bookText().replace('required: true', 'requierd: true'),
    )
    await commitAll(b.home)
    const broken = await b.create()
    expect(failed(broken)).toEqual([400, 'invalid_arguments'])
    expect(broken.body.error.message).toContain('requierd')
    expect((await b.read(AA, BOOK)).status).toBe(200)
    await b.readAll(AA, task)
    expect((await b.submit(AA, task, claim_id)).body.data?.submission.status).toBe('done')
  }, 60_000)

  test('总入口不能自己挑做法：带 playbook 被拒，不建任务', async () => {
    const b = await start()
    writeFileSync(
      join(raindownPaths(b.home).config, 'deliverables', 'weekly-report.yaml'),
      stringify({
        title: '周报',
        fields: [{ name: 'report', label: '正文', type: 'doc' }],
        checks: [{ checker: 'human_confirm' }],
      }),
    )
    entryInFile(b.home, WS, 'entry')
    const body = { goal: '写周报', workspace: WS, assignee: 'aa', idempotency_key: 'k1' }
    const seq = (await b.h.events()).length
    const r = await b.as(ENTRY, 'POST', '/v1/delivery-tasks', {
      ...body,
      playbook: 'weekly-report',
    })
    expect(failed(r)).toEqual([400, 'invalid_arguments'])
    expect(r.body.error.message).toContain('playbook')
    expect((await b.h.events()).length).toBe(seq)
    expect((await b.as(ENTRY, 'POST', '/v1/delivery-tasks', body)).body.ok).toBe(true)
  }, 60_000)

  test('返工换人还是原来那版：说明、带编号读、收单都按第 1 版；转给读不到的当场拒绝', async () => {
    const b = await start()
    const task = await b.open({ owner_sign_off: true, assignee: 'aa' })
    const { claim_id } = await b.claim(AA, task)
    await b.readAll(AA, task)
    const sent = b.must(await b.submit(AA, task, claim_id)).submission.submission_id
    await save(b.home, BOOK, bookText({ gives: [RISK] }))
    await save(b.home, 'internal/new-terms', noteText('新的'))
    await save(b.home, TERMS, noteText('旧的', { superseded_by: 'internal/new-terms' }))
    b.must(
      await b.user('POST', `/v1/tasks/${task}/return`, { submission_id: sent, reason: '再改改' }),
    )
    const blind = await b.user('POST', `/v1/tasks/${task}/handoff`, {
      mode: 'reassign',
      to: 'near',
      seen_claim_id: claim_id,
      stop_confirmed: true,
    })
    expect(failed(blind)).toEqual([403, 'pages_unreadable'])
    expect(blind.body.error.message).toContain(TERMS)
    b.must(
      await b.user('POST', `/v1/tasks/${task}/handoff`, {
        mode: 'reassign',
        to: 'bb',
        seen_claim_id: claim_id,
        stop_confirmed: true,
      }),
    )
    const next = await b.claim(BB, task)
    expect(next.brief.playbook.slice(1)).toEqual([`${BOOK} 第1版`, `${TERMS} 第1版`])
    const read = b.must(await b.read(BB, TERMS, task))
    expect([read.version, read.body]).toEqual([1, '活跃：七天内登录过\n'])
    await b.readAll(BB, task)
    expect(b.must(await b.submit(BB, task, next.claim_id)).submission.status).toBe('verifying')
  }, 60_000)

  test('停用一页：必读页被取代或删掉以后不能再开单，写明换成新的', async () => {
    const b = await start()
    await b.open()
    await save(b.home, 'internal/new-terms', noteText('新的'))
    await save(b.home, TERMS, noteText('旧的', { superseded_by: 'internal/new-terms' }))
    const r = await b.create()
    expect(failed(r)).toEqual([400, 'invalid_arguments'])
    expect(r.body.error.message).toContain(TERMS)
    expect(r.body.error.message).toContain('换成新的那一页')
  }, 60_000)
})

describe('带任务编号读固定的页', () => {
  test('照说明里的写法读得到固定的那一版；不带编号是现在的版本', async () => {
    const b = await start()
    await save(b.home, TERMS, noteText('活跃：三天内登录过'))
    const task = await b.open()
    await save(b.home, TERMS, noteText('活跃：当天登录过'))
    const { brief } = await b.claim(AA, task)
    expect(brief.playbook[0]).toContain('kb_get')
    expect(brief.playbook[0]).toContain('task')
    expect(brief.playbook.slice(1)).toEqual([`${BOOK} 第1版`, `${TERMS} 第2版`])
    const [id] = brief.playbook[2].split(' ')
    const pinned = b.must(await b.read(AA, id, task))
    expect([pinned.version, pinned.body]).toEqual([2, '活跃：三天内登录过\n'])
    const now = b.must(await b.read(AA, id))
    expect([now.version, now.body]).toEqual([3, '活跃：当天登录过\n'])
    expect('content' in pinned || 'digest' in pinned).toBe(false)
  }, 60_000)

  test('没权限、没固定、不存在除标识外逐字节相同；看不到任务的和没有这张任务相同；合同、说明、历史都不写这些页', async () => {
    const b = await start()
    const dir = raindownPaths(b.home).brain
    writeFileSync(join(dir, BOOK, 'form.txt'), '附件\n')
    await commitAll(b.home)
    await save(b.home, 'internal/other', noteText('别的', { workspace: WS }))
    const task = await b.open()
    const answers = []
    for (const id of [BOOK, `${BOOK}/form.txt`, TERMS, 'internal/other', 'internal/nope'])
      answers.push(same(await b.read(NEAR, id, task), id))
    for (const a of answers) expect(a).toEqual(answers[0] as (string | number)[])
    expect(answers[0]?.[0]).toBe(404)
    expect(answers[0]?.[1]).toContain('去掉 task')
    // 有权限的读得到附件，版本和技能的一样。
    expect(b.must(await b.read(AA, `${BOOK}/form.txt`, task)).version).toBe(2)

    const hidden = await b.read(FAR, BOOK, task)
    const nobody = await b.read(FAR, BOOK, 't-20260101-000000-000000')
    expect([hidden.status, JSON.stringify(hidden.body)]).toEqual([
      nobody.status,
      JSON.stringify(nobody.body),
    ])

    for (const q of ['', '?section=contract', '?section=history']) {
      const seen = await b.as(NEAR, 'GET', `/v1/tasks/${task}${q}`)
      expect(seen.status).toBe(200)
      const text = JSON.stringify(seen.body)
      expect([q, text.includes(BOOK), text.includes(TERMS), text.includes('"playbook"')]).toEqual([
        q,
        false,
        false,
        false,
      ])
    }
    const mine = b.must(await b.as(AA, 'GET', `/v1/tasks/${task}?section=contract`)).knowledge
    expect(mine.playbook).toEqual({ id: BOOK, version: 2 })
    expect(mine.reads).toEqual([{ id: TERMS, version: 1 }])
    const fixed = await knowledgeOf(b, task)
    expect(JSON.stringify(mine)).not.toContain(fixed.playbook.content)
    // 本人的命令行照样读得到固定的那一版。
    expect(b.must(await b.user('GET', `/v1/tasks/${task}`)).task.contract.playbook).toBe(
      'weekly-report',
    )
  }, 60_000)

  test('页面后来挪进别的项目：固定时的项目和现在的项目都要进得了', async () => {
    const b = await start()
    await save(b.home, 'internal/local', noteText('本项目的', { workspace: WS }))
    await save(b.home, BOOK, null)
    await save(b.home, BOOK, bookText({ workspace: WS, reads: ['internal/local'] }))
    const task = await b.open()
    expect((await b.read(NEAR, 'internal/local', task)).status).toBe(200)
    writeFileSync(
      join(raindownPaths(b.home).brain, 'internal/local.md'),
      noteText('挪走了', { workspace: 'ws/demo-other' }),
    )
    expect((await b.read(NEAR, 'internal/local', task)).status).toBe(404)
    expect((await b.read(NEAR, BOOK, task)).status).toBe(200)
  }, 60_000)

  test('现在的页读不出属于哪个项目，一律读不到：太长、头部坏了、不是普通文件；真删了才按固定时的', async () => {
    const b = await start()
    await save(b.home, 'internal/local', noteText('本项目的', { workspace: WS }))
    const file = join(raindownPaths(b.home).brain, 'internal/local.md')
    const moved = noteText('挪走了', { workspace: 'ws/demo-other' })
    await save(b.home, BOOK, null)
    await save(b.home, BOOK, bookText({ workspace: WS, reads: ['internal/local'] }))
    const [task, spare] = [await b.open(), await b.open()]
    const { claim_id } = await b.claim(NEAR, task)
    const reads = async () => (await b.read(NEAR, 'internal/local', task)).status
    expect(await reads()).toBe(200)
    const break_ = [
      () => writeFileSync(file, moved),
      () => writeFileSync(file, `${moved}${'x'.repeat(70_000)}`),
      () => writeFileSync(file, '---\ntype: [没写完\n---\n正文\n'),
      () => writeFileSync(file, noteText('项目写错了', { workspace: 3 })),
      () => {
        rmSync(file)
        mkdirSync(file)
      },
    ]
    for (const [i, go] of break_.entries()) {
      go()
      const claim = await b.as(NEAR, 'POST', `/v1/tasks/${spare}/claim`, {})
      expect([i, await reads(), claim.body.error?.code]).toEqual([i, 404, 'pages_unreadable'])
    }
    for (const q of ['', '?section=contract'])
      expect(JSON.stringify((await b.as(NEAR, 'GET', `/v1/tasks/${task}${q}`)).body)).not.toContain(
        'internal/local',
      )
    expect(failed(await b.submit(NEAR, task, claim_id))).toEqual([403, 'pages_unreadable'])
    rmSync(file, { recursive: true })
    expect(await reads()).toBe(200)
  }, 60_000)

  test('历史丢了：读得到的得知那一版已不在；没权限的和页面不存在时相同；新结果拒收，报卡住照收', async () => {
    const b = await start()
    const task = await b.open()
    const { claim_id } = await b.claim(AA, task)
    await b.readAll(AA, task)
    const dir = raindownPaths(b.home).brain
    writeFileSync(join(dir, `${TERMS}.md`), noteText('改写过的'))
    await git(dir, ['checkout', '-q', '--orphan', 'rewritten'])
    await commitAll(b.home)
    for (const args of [
      ['branch', '-D', 'main'],
      ['branch', '-D', 'master'],
      ['reflog', 'expire', '--expire=now', '--all'],
      ['gc', '--prune=now', '-q'],
    ])
      await git(dir, args)
    const gone = await b.read(AA, TERMS, task)
    expect(gone.status).toBe(404)
    expect(gone.body.error.message).toContain('已不在知识库里')
    expect(gone.body.error.message).toContain('报卡住')
    expect(same(await b.read(NEAR, TERMS, task), TERMS)).toEqual(
      same(await b.read(NEAR, 'internal/nope', task), 'internal/nope'),
    )
    expect(JSON.stringify(gone.body)).not.toContain('改写过的')
    const refused = await b.submit(AA, task, claim_id)
    expect(failed(refused)).toEqual([403, 'pages_unreadable'])
    expect(refused.body.error.message).toContain('blocked')
    const stuck = await b.report(AA, task, {
      claim_id,
      status: 'blocked',
      summary: '页没了',
      missing: '做法页',
      tried: '读过一次',
    })
    expect([stuck.status, stuck.body.error ?? null]).toEqual([200, null])
  }, 60_000)
})

describe('读不到固定的页就领不到', () => {
  test('领取、领下一件、指派、指定的技能都照这一条；给了权限就领得到', async () => {
    const b = await start()
    const task = await b.open()
    expect(failed(await b.as(NEAR, 'POST', `/v1/tasks/${task}/claim`, {}))).toEqual([
      403,
      'pages_unreadable',
    ])
    const next = b.must(await b.as(NEAR, 'POST', '/v1/tasks/claim-next', {}))
    expect(JSON.stringify(next)).not.toContain(task)
    await save(b.home, 'skills/hello', '---\nname: hello\ndescription: 打招呼\n---\n你好\n')
    const skilled = await b.create({ playbook: undefined, skills: ['hello'], assignee: 'near' })
    expect(failed(skilled)).toEqual([403, 'pages_unreadable'])
    expect(skilled.body.error.message).toContain('skills/hello')
    writePrincipal(b.home, 'near', {
      name: '角色 near',
      kind: 'automated',
      workspaces: [WS, 'ws/global'],
      can: [],
    })
    expect((await b.claim(NEAR, task)).claim_id).toStartWith('c-')
  }, 60_000)
})

test('开单时试排：做法一节写到最长、目标和标识也最长，仍放得下，还留得出补话的地方', () => {
  const version = Number.MAX_SAFE_INTEGER
  const page = (id: string) => ({ id, version, content: 'a'.repeat(40), workspace: WS })
  const reads = [1, 2, 3, 4, 5].map((n) =>
    page(`internal/${String(n).repeat(64)}/${'p'.repeat(64)}`),
  )
  const knowledge: TaskKnowledge = {
    ...{ state: 'ok', commit: 'a'.repeat(40), norms: [], norms_omitted: 0, skills: [] },
    playbook: page(`skills/${'s'.repeat(64)}`),
    reads,
  }
  const left = talkRoom(
    {
      id: 'T'.repeat(128),
      workspace: `ws/${'w'.repeat(250)}`,
      goal: '目'.repeat(4000),
      context: Array.from({ length: 20 }, () => 'x'.repeat(512)),
      readonly: false,
      title_note: null,
      playbook: playbookRoom(knowledge),
    },
    [],
    [],
  )
  expect(left).toBeGreaterThan(1000)
})
