import { afterEach, describe, expect, setDefaultTimeout, test } from 'bun:test'
import { existsSync, renameSync } from 'node:fs'
import { join } from 'node:path'
import { git, kbRevertOp, searchIndex, suggestionShowOp } from '@raindown/core'
import { suggestionItemId } from '../src/suggestions/service.ts'
import { WS } from './delivery-fixtures.ts'
import {
  accepted,
  applied,
  body,
  cleanup,
  closers,
  code,
  FILE,
  ID,
  killedAt,
  lastCommit,
  more,
  noteDoc,
  opened,
  propose,
  setup,
  status,
  typesOf,
} from './kb-auto-fixtures.ts'
import {
  approveKb,
  BOT2,
  brainOf,
  brainState,
  CURATOR,
  commitBrain,
  commits,
  FR,
  fingerprintKb,
  HELPER,
  head,
  type KbEnv,
  NORM,
  normDoc,
  proposedKb,
  put,
  readBrain,
  research,
  restart,
} from './kb-diff-fixtures.ts'
import { must } from './ledger-helpers.ts'

/**
 * 退回已生效的知识修改（add-knowledge-evolution D7；knowledge-evolution"改过的都能退回""出错多了自动停"）。
 * 停机同 `kb-auto-apply.test.ts`：另起进程走到那一点以 SIGKILL 结束，再在这里重新打开账本。
 */

setDefaultTimeout(30_000)
afterEach(cleanup)

const WRONG = { kind: 'wrong' }
const revert = (e: KbEnv, id: string, req: object = WRONG) =>
  e.call('POST', `/v1/suggestions/${id}/revert`, req)
const shown = async (e: KbEnv, id: string) =>
  (await e.call('GET', `/v1/suggestions/${id}`)).body.data
/** 提一份并由本人批准。 */
async function approved(e: KbEnv, path: string, after: string) {
  const id = await proposedKb(e, CURATOR, path, after)
  const r = await approveKb(e, id, { fingerprint: await fingerprintKb(e, id) })
  if (r.status !== 200) throw new Error(JSON.stringify(r.body))
  return id
}
const reasonOf = (r: { body: { data?: { revert: { file: string; reason?: string } } } }) => [
  r.body.data?.revert.file,
  r.body.data?.revert.reason,
]
const revertLines = (e: KbEnv, id: string) =>
  readBrain(e, 'log.md')
    .split('\n')
    .filter((l) => l.includes(` revert user ${id} `)).length
const NEW = 'internal/fresh'
const SKILL = `---\nname: hello\ndescription: 打招呼\nmetadata:\n  workspace: ${WS}\n---\n用法\n`
const fresh = (over: Record<string, unknown> = {}) =>
  noteDoc('新写的\n', { title: '新的', ...over })

describe('能恢复', () => {
  test('退回一条自动生效的补充：多一次提交，内容回到补充之前，账本各一条，检索和角色看到的都对；不能再退', async () => {
    const { e, source } = await opened()
    const before = readBrain(e, FILE)
    const s = await propose(e, more(source, '后来补的一句'))
    expect(s.auto).toBe(true)
    const [count, applyCommit] = [await commits(e), await head(e)]
    const hit = await searchIndex(e.home, { query: '后来补的一句' }, { kind: 'user' })
    expect(hit.ok && hit.data.note).toBeUndefined()
    expect(hit.ok && hit.data.results.map((x) => x.id)).toContain(ID)
    const r = await revert(e, s.id, { kind: 'wrong', note: '和实际不符' })
    expect(r.status).toBe(200)
    expect(r.body.data).toMatchObject({
      id: s.id,
      revert: { kind: 'wrong', note: '和实际不符', file: 'restored', commit: await head(e) },
    })
    expect(readBrain(e, FILE)).toBe(before)
    expect(await brainState(e)).toEqual({ commits: count + 1, staged: [], dirty: [] })
    expect(await lastCommit(e)).toEqual([
      'Raindown (user)',
      `revert(user): ${s.id} ${ID}`,
      '',
      `Raindown-Revert: ${s.id} ${applyCommit}`,
    ])
    expect(revertLines(e, s.id)).toBe(1)
    expect(typesOf(e.store, s.id)).toEqual([
      ['suggestion.created', 'role:curator'],
      ['suggestion.auto_approved', 'hub'],
      ['suggestion.reverted', 'user'],
      ['suggestion.restored', 'hub'],
    ])
    expect((await status(e)).recent).toEqual({ applied: 1, wrong: 1 })
    const found = await searchIndex(e.home, { query: '后来补的一句' }, { kind: 'user' })
    if (!found.ok) throw new Error(found.error.code)
    expect(found.data.note).toBeDefined()
    expect(JSON.stringify(found.data)).not.toContain('后来补的一句')
    // 提的角色看到判断和理由，看不到提交号。
    const mine = await e.roleCall(CURATOR, 'GET', `/v1/suggestions/${s.id}`)
    expect(mine.body.data.suggestion.reverted).toBe(true)
    expect(mine.body.data.revert).toEqual({
      kind: 'wrong',
      note: '和实际不符',
      at: expect.any(String),
      file: 'restored',
    })
    const again = await revert(e, s.id, { kind: 'not_needed' })
    expect([again.status, again.body.error?.details]).toEqual([409, { reason: 'already_reverted' }])
    expect(await commits(e)).toBe(count + 1)
    const said = [
      suggestionShowOp.human?.((await shown(e, s.id)) as never),
      kbRevertOp.human?.(r.body.data as never),
    ]
    for (const text of said) expect(text).toContain('原因：内容有误（和实际不符）')
    expect(said[0]).toContain('已退回')
  })

  test('退回本人批准的新条目：删掉文件，索引里也没有了', async () => {
    const e = await setup()
    const note = await approved(e, NEW, fresh())
    expect(readBrain(e, 'index.md')).toContain(NEW)
    expect(reasonOf(await revert(e, note, { kind: 'not_needed' }))).toEqual(['restored', undefined])
    expect(existsSync(join(brainOf(e), `${NEW}.md`))).toBe(false)
    expect(readBrain(e, 'index.md')).not.toContain(NEW)
    expect((await brainState(e)).dirty).toEqual([])
  })

  test('退回本人批准的规范：版本加 1、正文回到之前', async () => {
    const e = await setup()
    put(e, `${NORM}.md`, normDoc(3, '原来的\n'))
    await commitBrain(e)
    const norm = await approved(e, NORM, normDoc(4, '改过的\n'))
    expect(reasonOf(await revert(e, norm))[0]).toBe('restored')
    expect(readBrain(e, `${NORM}.md`)).toBe(normDoc(5, '原来的\n'))
    expect((await brainState(e)).dirty).toEqual([])
  })

  test('批准过能作保的，退回之后不能', async () => {
    const e = await setup()
    const lane = async (name: string) => {
      const s = await propose(
        e,
        body({ path: `internal/${name}`, after: fresh({ title: name, sources: [ID] }) }),
      )
      return e.store.getSuggestion(s.id)?.lane
    }
    const s = await propose(e, more(`task:${await accepted(e)}`))
    await approveKb(e, s.id, { fingerprint: await fingerprintKb(e, s.id) })
    expect(await lane('a')).toBe('auto')
    expect((await revert(e, s.id)).status).toBe(200)
    expect(await lane('b')).toBe('owner')
  })
})

describe('不能恢复：判断照样记下，文件不动', () => {
  test('后来又自动补充过：先前那条仍算内容有误，写明后来又改过、去哪里改', async () => {
    const { e, source } = await opened()
    const a = await propose(e, more(source, '甲补'))
    await propose(e, more(`task:${await accepted(e)}`, '乙补'))
    const state = [await brainState(e), readBrain(e, FILE)]
    const r = await revert(e, a.id)
    expect(r.status).toBe(200)
    const [file, reason] = reasonOf(r)
    expect(file).toBe('not_restored')
    expect(reason).toContain('后来又改过')
    expect(reason).toContain('知识页')
    expect([await brainState(e), readBrain(e, FILE)]).toEqual(state)
    expect((await status(e)).recent).toEqual({ applied: 2, wrong: 1 })
    // 原因会点到别的条目，不给角色。
    const mine = await e.roleCall(CURATOR, 'GET', `/v1/suggestions/${a.id}`)
    expect(mine.body.data.revert.file).toBe('not_restored')
    expect(mine.body.data.revert.reason).toBeUndefined()
  })

  test('后来的提交改了又改回去、内容恰好相同：也算又改过', async () => {
    const e = await setup()
    const id = await approved(e, NEW, fresh())
    for (const text of ['先改一下\n', fresh()]) {
      put(e, `${NEW}.md`, text)
      await commitBrain(e)
    }
    const [file, reason] = reasonOf(await revert(e, id))
    expect([file, reason?.includes('后来又改过')]).toEqual(['not_restored', true])
  })

  test('别的条目引用着它：出处、正文链接、被它取代，都写明是哪一条', async () => {
    const link = { title: '指着它的' }
    const cases = {
      sources: noteDoc('正文\n', { ...link, sources: [NEW] }),
      path: noteDoc('正文\n', { ...link, sources: [`${NEW}.md`] }),
      body: noteDoc(`见 [[${NEW}]]\n`, link),
      superseded: noteDoc('正文\n', { ...link, superseded_by: NEW }),
    }
    await Promise.all(
      Object.entries(cases).map(async ([name, text]) => {
        const e = await setup()
        const id = await approved(e, NEW, fresh())
        put(e, 'internal/pointer.md', text)
        await commitBrain(e)
        const before = await commits(e)
        const [file, reason] = reasonOf(await revert(e, id))
        expect([name, file]).toEqual([name, 'not_restored'])
        expect(reason).toContain('“指着它的”（internal/pointer）')
        expect([existsSync(join(brainOf(e), `${NEW}.md`)), await commits(e)]).toEqual([
          true,
          before,
        ])
        expect(typesOf(e.store, id).map(([t]) => t)).toContain('suggestion.reverted')
      }),
    )
  })

  test('外部调研的出处引用着它：不删，只写调研的标识，不带里面的文字', async () => {
    const e = await setup()
    const id = await approved(e, NEW, fresh())
    const rid = await research(e, '0123456789ab', undefined, [NEW])
    const before = await commits(e)
    const [file, reason] = reasonOf(await revert(e, id))
    expect([file, reason?.includes(`外部调研 ${rid}`)]).toEqual(['not_restored', true])
    expect(reason).not.toContain('竞品')
    expect([existsSync(join(brainOf(e), `${NEW}.md`)), await commits(e)]).toEqual([true, before])
  })

  test('技能里两个只差 .md 的文件是两回事：引用后一个，不挡退回前一个；退回后一个照样拦住', async () => {
    const e = await setup()
    put(e, 'skills/hello/SKILL.md', SKILL)
    await commitBrain(e)
    const plain = await approved(e, 'skills/hello/readme', '说明\n')
    const md = await approved(e, 'skills/hello/readme.md', '另一份说明\n')
    put(
      e,
      'internal/pointer.md',
      noteDoc('见 [[skills/hello/readme.md]]\n', {
        title: '指着它的',
        sources: ['skills/hello/readme.md'],
      }),
    )
    await commitBrain(e)
    expect(reasonOf(await revert(e, plain))).toEqual(['restored', undefined])
    expect(existsSync(join(brainOf(e), 'skills/hello/readme'))).toBe(false)
    const [file, reason] = reasonOf(await revert(e, md))
    expect([file, reason?.includes('internal/pointer')]).toEqual(['not_restored', true])
    expect(existsSync(join(brainOf(e), 'skills/hello/readme.md'))).toBe(true)
  })

  test('原来的头部写坏了、修好后再退回：判断照样记下，写明去哪里改，不带报错和原文', async () => {
    for (const [path, broken, fixed] of [
      [NORM, normDoc(3).replace('version: 3', 'version: ['), normDoc(4)],
      [ID, noteDoc('甲\n').replace('type: note', 'type: ['), noteDoc('修好了\n')],
    ] as const) {
      const e = await setup()
      expect(broken).toContain(': [')
      put(e, `${path}.md`, broken)
      await commitBrain(e)
      const id = await approved(e, path, fixed)
      const state = await brainState(e)
      const r = await revert(e, id)
      const [file, reason] = reasonOf(r)
      expect([r.status, file]).toEqual([200, 'not_restored'])
      expect(reason).toContain('过不了现在的检查')
      expect(reason).toContain('知识页')
      expect(reason).not.toMatch(/YAML|frontmatter|\[|\bat line\b/i)
      expect([await brainState(e), readBrain(e, `${path}.md`)]).toEqual([state, fixed])
      expect(typesOf(e.store, id).map(([t]) => t)).toEqual([
        'suggestion.created',
        'suggestion.approved',
        'suggestion.reverted',
        'suggestion.restored',
      ])
    }
  })

  test('有没提交的改动：恰好等于旧内容、index.md、log.md、只在暂存区，都原样留着；重启后也没有接着恢复', async () => {
    const dirty: Record<string, (e: KbEnv, old: string) => Promise<unknown>> = {
      旧内容: async (e, old) => put(e, FILE, old),
      索引: async (e) => put(e, 'index.md', '我改的\n'),
      日志: async (e) => put(e, 'log.md', `${readBrain(e, 'log.md')}我记的\n`),
      暂存: async (e, old) => {
        const now = readBrain(e, FILE)
        put(e, FILE, old)
        await git(brainOf(e), ['add', FILE])
        put(e, FILE, now)
      },
    }
    await Promise.all(
      Object.entries(dirty).map(async ([name, act]) => {
        const e = await setup()
        const old = readBrain(e, FILE)
        const id = await approved(e, ID, noteDoc('改过\n'))
        await act(e, old)
        const state = [await brainState(e), readBrain(e, FILE)]
        // 没恢复和判断是同一批记的：没有走到动文件那一步，中间停不下来。
        const reached: string[] = []
        e.crash.on = async (p) => reached.push(p)
        const [file, reason] = reasonOf(await revert(e, id))
        expect(reached).toEqual([])
        expect([name, file, reason?.includes('还没提交')]).toEqual([name, 'not_restored', true])
        const { store, service } = await restart(e, closers)
        const seq = store.seq()
        const r = must(await service.revert(id, { resume: true }))
        expect(r.revert.file).toBe('not_restored')
        expect([store.seq(), await brainState(e), readBrain(e, FILE)]).toEqual([seq, ...state])
      }),
    )
  })

  test('原来的内容过不了现在的检查：写明哪里不过', async () => {
    const e = await setup()
    put(e, `${NEW}.md`, fresh({ sources: ['internal/helper'] }))
    put(e, 'internal/helper.md', noteDoc('辅助\n', { title: '辅助' }))
    await commitBrain(e)
    const id = await approved(e, NEW, fresh())
    await git(brainOf(e), ['rm', '-q', 'internal/helper.md'])
    await commitBrain(e)
    const [file, reason] = reasonOf(await revert(e, id))
    expect([file, reason?.includes('过不了现在的检查')]).toEqual(['not_restored', true])
  })
})

describe('停机', () => {
  const POINTS = ['checked', 'target', 'index', 'log', 'staged'] as const
  /** 补充一条已有的，或新建一条（退回要删掉），然后在另一个进程里退回，走到 `point` 被强杀。 */
  async function crashed(kind: 'edit' | 'new', point: Parameters<typeof killedAt>[1]) {
    const e = await setup()
    const old = readBrain(e, FILE)
    const id = await (kind === 'edit'
      ? approved(e, ID, noteDoc('改过\n'))
      : approved(e, NEW, fresh()))
    const before = await commits(e)
    expect(await killedAt(e, point, { REVERT: id, BODY: JSON.stringify(WRONG) })).toBe('SIGKILL')
    const { store, service } = await restart(e, closers)
    const restored = () =>
      kind === 'edit'
        ? readBrain(e, FILE) === old
        : !existsSync(join(brainOf(e), `${NEW}.md`)) && !readBrain(e, 'index.md').includes(NEW)
    const view = async () => must(await service.show({ kind: 'user' }, id, {})).revert
    return { e, id, before, store, service, restored, view }
  }

  for (const kind of ['edit', 'new'] as const) {
    for (const point of POINTS) {
      test(`提交前停在 ${point}（${kind === 'edit' ? '改回去' : '删掉'}）：中枢不动文件；接着恢复只多一次提交，判断只算一次`, async () => {
        const { e, id, before, store, service, restored, view } = await crashed(kind, point)
        const halfway = await brainState(e)
        expect(halfway.commits).toBe(before)
        must(await service.settle())
        expect(await brainState(e)).toEqual(halfway)
        expect(await view()).toMatchObject({ kind: 'wrong', file: 'unfinished' })
        const r = must(await service.revert(id, { resume: true }))
        expect(r.revert).toMatchObject({ kind: 'wrong', file: 'restored', commit: await head(e) })
        expect(await brainState(e)).toEqual({ commits: before + 1, staged: [], dirty: [] })
        expect([restored(), revertLines(e, id)]).toEqual([true, 1])
        expect(typesOf(store, id).map(([t]) => t)).toEqual([
          'suggestion.created',
          'suggestion.approved',
          'suggestion.reverted',
          'suggestion.restored',
        ])
        must(store.rebuild())
        expect(await view()).toMatchObject({ kind: 'wrong', file: 'restored' })
      })
    }
  }

  for (const point of ['committed', 'readback', 'recording', 'recorded'] as const) {
    test(`提交后停在 ${point}：启动时补记，没有第二次提交；再点接着恢复也不变`, async () => {
      const { e, id, before, store, service, restored, view } = await crashed('edit', point)
      expect((await view())?.file).toBe(point === 'recorded' ? 'restored' : 'unfinished')
      must(await service.settle())
      expect(await view()).toMatchObject({ file: 'restored', commit: await head(e) })
      const seq = store.seq()
      must(await service.revert(id, { resume: true }))
      expect([store.seq(), await commits(e), restored()]).toEqual([seq, before + 1, true])
    })
  }

  test('停下之后文件又被改过：接着恢复时不动它，记没恢复', async () => {
    const { e, id, before, service, view } = await crashed('edit', 'target')
    const mine = `${readBrain(e, FILE)}本人接着写的\n`
    put(e, FILE, mine)
    must(await service.revert(id, { resume: true }))
    expect(await view()).toMatchObject({ kind: 'wrong', file: 'not_restored' })
    expect([readBrain(e, FILE), await commits(e)]).toEqual([mine, before])
  })

  test('提交之后历史被改写：不猜，不挡别的裁决；接着恢复时记没恢复', async () => {
    const { e, service, id, view } = await crashed('edit', 'committed')
    put(e, FILE, noteDoc('改写了那次提交\n'))
    await git(brainOf(e), ['add', FILE])
    const who = ['-c', 'user.name=test', '-c', 'user.email=test@example.invalid']
    await git(brainOf(e), [...who, 'commit', '-q', '--amend', '--no-edit'])
    must(await service.settle())
    expect((await view())?.file).toBe('unfinished')
    expect((await service.setAutoApply({ state: 'off' })).ok).toBe(true)
    must(await service.revert(id, { resume: true }))
    expect((await view())?.file).toBe('not_restored')
    expect(readBrain(e, FILE)).toBe(noteDoc('改写了那次提交\n'))
  })
})

describe('谁能退、什么时候能退', () => {
  test('同一份请求：提的角色、别的角色、代交、能读外部内容的角色、降级身份都是 403，什么都不变；随后本人成功', async () => {
    const e = await setup()
    const id = await approved(e, ID, noteDoc('改过\n'))
    const state = [e.store.seq(), await brainState(e)]
    const got: unknown[] = []
    for (const n of [CURATOR, BOT2, HELPER, FR]) {
      const r = await e.roleCall(n, 'POST', `/v1/suggestions/${id}/revert`, WRONG)
      got.push([r.status, code(r)])
    }
    expect(got).toEqual(got.map(() => [403, 'forbidden']))
    const low = await e.call('POST', `/v1/suggestions/${id}/revert`, WRONG, {
      'X-Raindown-Actor': 'codex',
    })
    expect([low.status, code(low)]).toEqual([403, 'user_only'])
    expect([e.store.seq(), await brainState(e)]).toEqual(state)
    expect((await revert(e, id)).status).toBe(200)
  })

  test('还没生效、没退过就接着恢复、要做的事、没有这条、请求写得不对：都拒绝，账本不变', async () => {
    const e = await setup()
    const pending = await proposedKb(e, CURATOR, NEW, fresh())
    const id = await approved(e, ID, noteDoc('改过\n'))
    const seq = e.store.seq()
    const got = [
      await revert(e, pending),
      await revert(e, id, { resume: true }),
      await revert(e, 'sg-ffffffffffff'),
      await revert(e, id, {}),
      await revert(e, id, { kind: 'right' }),
      await revert(e, id, { kind: 'wrong', resume: true }),
    ].map((r) => [r.status, (r.body.error?.details as { reason?: string })?.reason ?? code(r)])
    expect(got).toEqual([
      [409, 'not_applied'],
      [409, 'nothing_to_resume'],
      [404, 'not_found'],
      [400, 'invalid_arguments'],
      [400, 'invalid_arguments'],
      [400, 'invalid_arguments'],
    ])
    expect(e.store.seq()).toBe(seq)
  })

  test('同时点两次：只有一次生效', async () => {
    const e = await setup()
    const id = await approved(e, ID, noteDoc('改过\n'))
    const before = await commits(e)
    const rs = await Promise.all([revert(e, id), revert(e, id, { kind: 'not_needed' })])
    expect(rs.map((r) => r.status).sort()).toEqual([200, 409])
    expect(await commits(e)).toBe(before + 1)
  })

  test('读不到历史：什么都不记，稍后还能退', async () => {
    const e = await setup()
    const id = await approved(e, ID, noteDoc('改过\n'))
    const objects = join(brainOf(e), '.git', 'objects')
    renameSync(objects, `${objects}.away`)
    const seq = e.store.seq()
    expect(code(await revert(e, id))).toBe('git_failed')
    expect(e.store.seq()).toBe(seq)
    renameSync(`${objects}.away`, objects)
    expect(reasonOf(await revert(e, id))[0]).toBe('restored')
  })
})

describe('错得多了，退回的同一批里停用', () => {
  test('近 30 天自动生效 15 条，第 2 条以内容有误退回：同一批里停用并写明；下一份留给本人', async () => {
    const { e, source } = await opened()
    for (let n = 200; n < 213; n++) applied(e.store, n)
    const a = await propose(e, more(source, '甲补'))
    const b = await propose(e, more(`task:${await accepted(e)}`, '乙补'))
    expect([a.auto, b.auto]).toEqual([true, true])
    // "不需要"不算错；第一条内容有误还没到停用的条数。
    expect(
      (await revert(e, `sg-${(200).toString(16).padStart(12, '0')}`, { kind: 'not_needed' })).body
        .data.auto_apply_off,
    ).toBeUndefined()
    expect((await revert(e, b.id)).body.data.auto_apply_off).toBeUndefined()
    const seq = e.store.seq()
    const r = await revert(e, a.id)
    const reason = '最近 30 天自动生效 15 条，其中 2 条内容有误'
    expect(r.body.data.auto_apply_off).toBe(reason)
    // a 之后又补过 b、b 又退回，所以 a 不能恢复：判断、停用、没恢复在同一批。
    expect(e.store.eventsAfter(seq, {}, 10).map((x) => [x.type, x.actor])).toEqual([
      ['suggestion.reverted', 'user'],
      ['knowledge.auto_apply', 'hub'],
      ['suggestion.restored', 'hub'],
    ])
    expect(await status(e)).toMatchObject({
      state: 'trial',
      judged: 0,
      last_off: { by: 'hub', reason },
    })
    expect(kbRevertOp.human?.(r.body.data as never)).toContain('自动生效已停用')
    const next = await propose(e, more(`task:${await accepted(e)}`, '丙补'))
    expect(next.state).toBe('pending')
    expect(e.store.getInboxItem(suggestionItemId(next.id))?.state).toBe('open')
  })

  test('还没开启时退回：只记判断，不写停用', async () => {
    const e = await setup()
    const id = await approved(e, ID, noteDoc('改过\n'))
    const r = await revert(e, id)
    expect(r.body.data.auto_apply_off).toBeUndefined()
    expect(e.store.eventsAfter(0, {}, 10_000).some((x) => x.type === 'knowledge.auto_apply')).toBe(
      false,
    )
  })
})
