import { afterEach, describe, expect, test } from 'bun:test'
import { createHash } from 'node:crypto'
import { mkdirSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import {
  fail,
  git,
  type KbApprovePoint,
  kbWriteOp,
  suggestionApproveOp,
  suggestionRejectOp,
  withWriteLock,
  writeKnowledge,
} from '@raindown/core'
import { internalHeaderOf, skillHeaderOf } from '../../core/test/helpers.ts'
import type { KbApproveHubPoint } from '../src/suggestions/kb-diff.ts'
import { WS } from './delivery-fixtures.ts'
import {
  approveKb,
  approveLines,
  BOTH,
  brainOf,
  brainState,
  CURATOR,
  commitBrain,
  doc,
  FR,
  fingerprintKb,
  HELPER,
  head,
  type KbEnv,
  kbEnv,
  ledgerState,
  NORM,
  normDoc,
  proposedKb,
  proposeKb,
  put,
  readBrain,
  rejectKb,
  restart,
  review,
} from './kb-diff-fixtures.ts'

/**
 * 知识差异的批准（add-reviewed-knowledge D5"批"、第 6.3、6.4 节；knowledge-review"审阅只读，批的就是显示的那份"
 * "批准的顺序与一致性""批准中断后补完""只有本人能批知识差异与技能"，norm-delivery"批准会超预算的规范"）。
 *
 * 中断：中枢的测试替身在某一点抛错（模拟停机，不回滚）；"重启"是关掉账本连接、重新打开同一个账本文件，
 * 建一个没有替身的建议服务。每个中断点都核对六样：提交数、暂存区、工作区、`log.md` 的批准行数、账本、提醒。
 */

const envs: KbEnv[] = []
const closers: (() => void)[] = []
afterEach(() => {
  for (const c of closers.splice(0)) c()
  for (const e of envs.splice(0)) e.cleanup()
})

async function setup() {
  const e = await kbEnv()
  envs.push(e)
  return e
}

const digestOf = (e: KbEnv, id: string) =>
  (e.store.getSuggestion(id)?.payload as { kb_diff?: { after_digest: string } } | undefined)
    ?.kb_diff?.after_digest
const sha = (s: string) => createHash('sha256').update(s, 'utf8').digest('hex')
const NORM_FILE = `${NORM}.md`
const code = (r: { body: { error?: { code?: string; details?: { reason?: string } } } }) =>
  r.body.error?.code
const reason = (r: { ok: boolean; error?: { details?: unknown } }) =>
  (r.error?.details as { reason?: string } | undefined)?.reason

/** 已提交的一条 v1 规范，再由整理员提一份 v2。 */
async function existingNorm(e: KbEnv) {
  put(e, NORM_FILE, normDoc(1))
  await commitBrain(e, '加规范')
  const after = normDoc(2, '正文改了\n')
  const id = await proposedKb(e, CURATOR, NORM, after)
  return { id, after, fp: await fingerprintKb(e, id) }
}

describe('批准后文件就是显示的那份', () => {
  test('新增一条规范：一次新提交，末行是批准标记；文件 sha256 等于 after_digest；effect.commit 是这次提交', async () => {
    const e = await setup()
    const after = normDoc(1)
    const id = await proposedKb(e, CURATOR, NORM, after)
    const fp = await fingerprintKb(e, id)
    const before = await brainState(e)
    const r = await approveKb(e, id, { fingerprint: fp })
    expect(r.status).toBe(200)
    const now = await brainState(e)
    const message = (await git(brainOf(e), ['log', '-1', '--format=%B'])).stdout.trim().split('\n')
    const files = (await git(brainOf(e), ['show', '--name-only', '--format=', 'HEAD'])).stdout
      .split('\n')
      .filter(Boolean)
      .sort()
    expect([
      now.commits - before.commits,
      now.staged,
      now.dirty,
      message.at(-1) === `Raindown-Approval: ${id} ${fp}`,
      sha(readBrain(e, NORM_FILE)) === digestOf(e, id),
      readBrain(e, NORM_FILE) === after,
      r.body.data.effect.commit === (await head(e)),
      approveLines(e, id),
      files,
    ]).toEqual([1, [], [], true, true, true, true, 1, ['index.md', 'log.md', NORM_FILE]])
    expect(ledgerState(e.store, id)).toEqual({ state: 'approved', approved: 1, inbox: 'closed' })
    // 本人看到效果里的提交号；索引里有这条规范。
    expect(readBrain(e, 'index.md').includes(NORM)).toBe(true)
  })

  test('批准请求夹带正文：invalid_arguments，建议仍待批，brain 没有提交', async () => {
    const e = await setup()
    const { id, fp } = await existingNorm(e)
    const before = await brainState(e)
    const r = await approveKb(e, id, { fingerprint: fp, after: normDoc(9) })
    expect([r.status, code(r)]).toEqual([400, 'invalid_arguments'])
    // 任务建议的字段也不收。
    const r2 = await approveKb(e, id, { fingerprint: fp, assignee: 'none' })
    expect([r2.status, code(r2)]).toEqual([400, 'invalid_arguments'])
    expect([(await brainState(e)).commits, ledgerState(e.store, id).state]).toEqual([
      before.commits,
      'pending',
    ])
  })

  test('详情的查询参数（换执行人、只读）对知识修改不收：invalid_arguments', async () => {
    const e = await setup()
    const { id } = await existingNorm(e)
    const r = await e.call('GET', `/v1/suggestions/${id}?readonly=true`)
    expect([r.status, code(r)]).toEqual([400, 'invalid_arguments'])
  })
})

describe('批准的顺序与一致性', () => {
  test('看过之后基线变了：409 kb_base_changed；文件是本人后来改的那版；仍待批；详情状态 base_changed、不给指纹', async () => {
    const e = await setup()
    const { id, fp } = await existingNorm(e)
    const mine = normDoc(2, '本人自己改的\n')
    put(e, NORM_FILE, mine)
    await commitBrain(e)
    const before = await brainState(e)
    const r = await approveKb(e, id, { fingerprint: fp })
    expect([r.status, code(r)]).toEqual([409, 'kb_base_changed'])
    expect([
      (await brainState(e)).commits === before.commits,
      readBrain(e, NORM_FILE) === mine,
      ledgerState(e.store, id).state,
    ]).toEqual([true, true, 'pending'])
    const rv = await review(e, id)
    expect([rv.state, rv.fingerprint]).toEqual(['base_changed', undefined])
  })

  test('先手工提交了相同内容（没有批准标记）：不算批准，仍走基线检查 → kb_base_changed', async () => {
    const e = await setup()
    const { id, fp, after } = await existingNorm(e)
    put(e, NORM_FILE, after)
    await commitBrain(e)
    const r = await approveKb(e, id, { fingerprint: fp })
    expect([r.status, code(r), ledgerState(e.store, id).state]).toEqual([
      409,
      'kb_base_changed',
      'pending',
    ])
  })

  test('工作区有未提交的改动：拒绝并说明，磁盘上的改动原样保留，没有新提交', async () => {
    const e = await setup()
    const { id, fp } = await existingNorm(e)
    const mine = normDoc(2, '还没提交\n')
    put(e, NORM_FILE, mine)
    const before = await brainState(e)
    const r = await approveKb(e, id, { fingerprint: fp })
    expect([r.status, code(r), r.body.error?.details?.reason]).toEqual([
      409,
      'conflict',
      'uncommitted_changes',
    ])
    expect(r.body.error?.message.includes('有未提交的改动，先提交或还原')).toBe(true)
    expect([
      (await brainState(e)).commits === before.commits,
      readBrain(e, NORM_FILE) === mine,
      ledgerState(e.store, id).state,
    ]).toEqual([true, true, 'pending'])
  })

  test('暂存着本人的另一版、工作区恰好等于 after：拒绝，暂存内容原样保留', async () => {
    const e = await setup()
    const { id, fp, after } = await existingNorm(e)
    const staged = normDoc(2, '暂存的另一版\n')
    put(e, NORM_FILE, staged)
    await git(brainOf(e), ['add', '--', NORM_FILE])
    put(e, NORM_FILE, after)
    const before = await brainState(e)
    const r = await approveKb(e, id, { fingerprint: fp })
    expect([r.status, r.body.error?.details?.reason]).toEqual([409, 'uncommitted_changes'])
    const index = (await git(brainOf(e), ['show', `:${NORM_FILE}`])).stdout
    expect([(await brainState(e)).commits === before.commits, index === staged]).toEqual([
      true,
      true,
    ])
  })

  test('无关的暂存项不进提交，批准后仍在暂存区', async () => {
    const e = await setup()
    const { id, fp } = await existingNorm(e)
    const other = 'internal/other-note.md'
    put(e, other, doc({ type: 'note', title: '别的笔记', summary: '别的笔记' }))
    await git(brainOf(e), ['add', '--', other])
    const r = await approveKb(e, id, { fingerprint: fp })
    expect(r.status).toBe(200)
    const files = (await git(brainOf(e), ['show', '--name-only', '--format=', 'HEAD'])).stdout
    expect([files.includes(other), (await brainState(e)).staged]).toEqual([false, [other]])
  })

  test('技能根变了：409 suggestion_changed，brain 没有新提交', async () => {
    const e = await setup()
    put(e, 'skills/hello/SKILL.md', doc(skillHeaderOf('hello')))
    put(e, 'skills/hello/scripts/hello.sh', 'echo hello\n')
    await commitBrain(e, '加技能')
    const id = await proposedKb(e, CURATOR, 'skills/hello/scripts/hello.sh', 'echo hi\n')
    const fp = await fingerprintKb(e, id)
    put(
      e,
      'skills/hello/SKILL.md',
      doc(skillHeaderOf('hello', { description: 'hello 技能：换了说明' })),
    )
    await commitBrain(e)
    const before = await brainState(e)
    const r = await approveKb(e, id, { fingerprint: fp })
    expect([r.status, code(r)]).toEqual([409, 'suggestion_changed'])
    expect((await brainState(e)).commits).toBe(before.commits)
    // 重新取指纹后批准成功。
    const ok = await approveKb(e, id, { fingerprint: await fingerprintKb(e, id) })
    expect([ok.status, readBrain(e, 'skills/hello/scripts/hello.sh')]).toEqual([200, 'echo hi\n'])
  })

  test('看过之后差异被取代：批准 A 返回 suggestion_closed、brain 没有提交；随后批准 B 成功', async () => {
    const e = await setup()
    const { id: a, fp: fpA } = await existingNorm(e)
    const replaced = await proposeKb(e, CURATOR, NORM, normDoc(2, '第二版\n'), { replaces: a })
    expect(replaced.status).toBe(201)
    const b = replaced.body.data.suggestion.id as string
    const before = await brainState(e)
    const r = await approveKb(e, a, { fingerprint: fpA })
    expect([r.status, code(r), (await brainState(e)).commits === before.commits]).toEqual([
      409,
      'suggestion_closed',
      true,
    ])
    const okB = await approveKb(e, b, { fingerprint: await fingerprintKb(e, b) })
    expect([okB.status, ledgerState(e.store, a).inbox, ledgerState(e.store, b)]).toEqual([
      200,
      'closed',
      { state: 'approved', approved: 1, inbox: 'closed' },
    ])
  })

  test('记账失败后两次批准同时到，只补一次账和提醒', async () => {
    const e = await setup()
    const { id, fp } = await existingNorm(e)
    const before = await brainState(e)
    const append = e.store.appendMany
    e.store.appendMany = () => fail('retryable', 'hub_busy', '测试暂停记账')
    try {
      const first = await approveKb(e, id, { fingerprint: fp })
      expect(first.body.error?.code).toBe('hub_busy')
    } finally {
      e.store.appendMany = append
    }
    const commit = await head(e)
    expect(ledgerState(e.store, id)).toEqual({ state: 'pending', approved: 0, inbox: 'open' })
    const both = await Promise.all([1, 2].map(() => approveKb(e, id, { fingerprint: fp })))
    expect(both.map((r) => r.body.data.effect.commit)).toEqual([commit, commit])
    expect((await brainState(e)).commits - before.commits).toBe(1)
    expect(ledgerState(e.store, id)).toEqual({ state: 'approved', approved: 1, inbox: 'closed' })
  })

  test('等锁时中枢停止，拿到锁后不再提交', async () => {
    const e = await setup()
    const { id, fp } = await existingNorm(e)
    const before = await head(e)
    let result: ReturnType<typeof approveKb> | undefined
    await withWriteLock(e.home, async () => {
      const checked = new Promise<void>((resolve) => {
        e.crash.checked = resolve
      })
      result = approveKb(e, id, { fingerprint: fp })
      await checked
      e.crash.stopping = true
      return { ok: true as const, data: null }
    })
    expect((await result)?.body.error?.code).toBe('hub_busy')
    expect(await head(e)).toBe(before)
  })

  test('批准与驳回同时到：只有一个成功；批准成功时有提交、驳回 suggestion_closed', async () => {
    const e = await setup()
    const { id, fp } = await existingNorm(e)
    const before = await brainState(e)
    const [a, r] = await Promise.all([approveKb(e, id, { fingerprint: fp }), rejectKb(e, id)])
    const statuses = [a.status, r.status].sort()
    expect(statuses).toEqual([200, 409])
    const s = ledgerState(e.store, id)
    const after = await brainState(e)
    if (a.status === 200) {
      expect([code(r), s.state, after.commits - before.commits]).toEqual([
        'suggestion_closed',
        'approved',
        1,
      ])
    } else {
      expect([code(a), s.state, after.commits - before.commits]).toEqual([
        'suggestion_closed',
        'rejected',
        0,
      ])
    }
  })

  test('驳回：只写账本，条目以 rejected 关闭，brain 不变；再批准 suggestion_closed', async () => {
    const e = await setup()
    const { id, fp } = await existingNorm(e)
    const before = await brainState(e)
    const r = await rejectKb(e, id)
    expect(r.status).toBe(200)
    expect([ledgerState(e.store, id), (await brainState(e)).commits === before.commits]).toEqual([
      { state: 'rejected', approved: 0, inbox: 'closed' },
      true,
    ])
    const again = await approveKb(e, id, { fingerprint: fp })
    expect([again.status, code(again)]).toEqual([409, 'suggestion_closed'])
  })
})

// ---------- 中断点 ----------

/** 停机时（重启前）六样应有的样子：相对批准前的提交增量、暂存、工作区、批准行数、账本、提醒。 */
const CRASHED: Record<
  KbApproveHubPoint,
  { commits: number; staged: string[]; dirty: string[]; lines: number; recorded: boolean }
> = {
  checked: { commits: 0, staged: [], dirty: [], lines: 0, recorded: false },
  target: { commits: 0, staged: [], dirty: [NORM_FILE], lines: 0, recorded: false },
  index: { commits: 0, staged: [], dirty: ['index.md', NORM_FILE], lines: 0, recorded: false },
  log: {
    commits: 0,
    staged: [],
    dirty: ['index.md', 'log.md', NORM_FILE],
    lines: 1,
    recorded: false,
  },
  staged: {
    commits: 0,
    staged: ['index.md', 'log.md', NORM_FILE],
    dirty: ['index.md', 'log.md', NORM_FILE],
    lines: 1,
    recorded: false,
  },
  committed: { commits: 1, staged: [], dirty: [], lines: 1, recorded: false },
  readback: { commits: 1, staged: [], dirty: [], lines: 1, recorded: false },
  recording: { commits: 1, staged: [], dirty: [], lines: 1, recorded: false },
  recorded: { commits: 1, staged: [], dirty: [], lines: 1, recorded: true },
}

/** 一份新增规范的差异，停在 `point`。返回建议、指纹、批准前提交数、停机后的 HEAD。 */
async function crashAt(e: KbEnv, point: KbApproveHubPoint) {
  const after = normDoc(1)
  const id = await proposedKb(e, CURATOR, NORM, after)
  const fp = await fingerprintKb(e, id)
  const before = await brainState(e)
  e.crash.at = point
  if (point === 'readback') {
    // 读回失败不回滚：返回可重试的 git_failed。
    const r = await e.suggestions.approve(id, { fingerprint: fp })
    expect([r.ok, r.ok ? '' : r.error.code, r.ok ? false : r.error.kind]).toEqual([
      false,
      'git_failed',
      'retryable',
    ])
  } else {
    await expect(e.suggestions.approve(id, { fingerprint: fp })).rejects.toThrow()
  }
  e.crash.at = null
  return { id, fp, after, before, crashedHead: await head(e) }
}

describe('中断点逐个测：重启后核对提交、暂存区、工作区、log.md 行数、账本、提醒', () => {
  for (const point of Object.keys(CRASHED) as KbApproveHubPoint[]) {
    test(`停在 ${point}：重启后再批准补完，只有一次提交、一行批准日志`, async () => {
      const e = await setup()
      const { id, fp, after, before, crashedHead } = await crashAt(e, point)
      const want = CRASHED[point]
      const crashed = await brainState(e)
      expect({
        commits: crashed.commits - before.commits,
        staged: crashed.staged,
        dirty: crashed.dirty,
        lines: approveLines(e, id),
        ledger: ledgerState(e.store, id),
      }).toEqual({
        commits: want.commits,
        staged: want.staged,
        dirty: want.dirty,
        lines: want.lines,
        ledger: want.recorded
          ? { state: 'approved', approved: 1, inbox: 'closed' }
          : { state: 'pending', approved: 0, inbox: 'open' },
      })
      const { store, service } = await restart(e, closers)
      const r = await service.approve(id, { fingerprint: fp })
      if (!r.ok) throw new Error(r.error.code)
      const done = await brainState(e)
      expect({
        commits: done.commits - before.commits,
        staged: done.staged,
        dirty: done.dirty,
        lines: approveLines(e, id),
        ledger: ledgerState(store, id),
        file: readBrain(e, NORM_FILE) === after,
        effectIsHead: r.data.effect.kind === 'kb_diff' && r.data.effect.commit === (await head(e)),
        // 提交过的：补记用停机时那次提交，不再写一遍。
        sameCommit: want.commits === 0 || (await head(e)) === crashedHead,
      }).toEqual({
        commits: 1,
        staged: [],
        dirty: [],
        lines: 1,
        ledger: { state: 'approved', approved: 1, inbox: 'closed' },
        file: true,
        effectIsHead: true,
        sameCommit: true,
      })
      // 再点一次：返回同一个结果，什么都不新增。
      const again = await service.approve(id, { fingerprint: fp })
      expect([again.ok && JSON.stringify(again.data) === JSON.stringify(r.data)]).toEqual([true])
      expect([
        (await brainState(e)).commits - before.commits,
        ledgerState(store, id).approved,
      ]).toEqual([1, 1])
    })
  }

  test('核心的中断点与中枢的一一对上（新增中断点要在上表登记）', () => {
    const core: KbApprovePoint[] = [
      'checked',
      'target',
      'index',
      'log',
      'staged',
      'committed',
      'readback',
    ]
    expect(Object.keys(CRASHED).sort()).toEqual([...core, 'recording', 'recorded'].sort())
  })

  test('写了目标与索引、没提交；重启前本人又改了那个文件：拒绝并保留本人的改动', async () => {
    const e = await setup()
    const { id, fp, before } = await crashAt(e, 'index')
    const mine = normDoc(1, '本人在中间改的\n')
    put(e, NORM_FILE, mine)
    const { store, service } = await restart(e, closers)
    const r = await service.approve(id, { fingerprint: fp })
    expect([r.ok, r.ok ? '' : reason(r)]).toEqual([false, 'uncommitted_changes'])
    expect([
      (await brainState(e)).commits === before.commits,
      readBrain(e, NORM_FILE) === mine,
      ledgerState(store, id).state,
    ]).toEqual([true, true, 'pending'])
  })

  test('提交后、记账前去驳回：被拒并给"补记批准"；再批准入账', async () => {
    const e = await setup()
    const { id, fp, crashedHead } = await crashAt(e, 'recording')
    const { store, service } = await restart(e, closers)
    const rej = await service.reject(id, { reason: '不要了' })
    expect([rej.ok, rej.ok ? '' : rej.error.code, rej.ok ? '' : reason(rej)]).toEqual([
      false,
      'conflict',
      'approval_pending',
    ])
    expect(!rej.ok && rej.error.message.includes('补记批准')).toBe(true)
    const r = await service.approve(id, { fingerprint: fp })
    expect([
      r.ok && r.data.effect.kind === 'kb_diff' && r.data.effect.commit === crashedHead,
    ]).toEqual([true])
    expect(ledgerState(store, id)).toEqual({ state: 'approved', approved: 1, inbox: 'closed' })
  })

  test('提交后、记账前，本人又提交了同一个文件：补记用原来那次提交，不再写', async () => {
    const e = await setup()
    const { id, fp, crashedHead } = await crashAt(e, 'recording')
    const mine = normDoc(2, '本人后来又改\n')
    put(e, NORM_FILE, mine)
    await commitBrain(e)
    const mid = await brainState(e)
    const { store, service } = await restart(e, closers)
    const r = await service.approve(id, { fingerprint: fp })
    expect([
      r.ok && r.data.effect.kind === 'kb_diff' && r.data.effect.commit === crashedHead,
      (await brainState(e)).commits === mid.commits,
      readBrain(e, NORM_FILE) === mine,
      ledgerState(store, id).state,
    ]).toEqual([true, true, true, 'approved'])
  })

  test('历史被改写（带标记的提交写进去的内容对不上）：批准与驳回都如实说"请人工核对"，不猜成功', async () => {
    const e = await setup()
    const { id, fp } = await crashAt(e, 'recording')
    put(e, NORM_FILE, normDoc(1, '被改写过\n'))
    await git(brainOf(e), ['add', '--', NORM_FILE])
    const amend = await git(brainOf(e), [
      '-c',
      'user.name=test',
      '-c',
      'user.email=test@example.invalid',
      'commit',
      '-q',
      '--amend',
      '--no-edit',
    ])
    expect(amend.code).toBe(0)
    const mid = await brainState(e)
    const { store, service } = await restart(e, closers)
    const r = await service.approve(id, { fingerprint: fp })
    expect([r.ok, r.ok ? '' : r.error.code, r.ok ? '' : reason(r)]).toEqual([
      false,
      'conflict',
      'history_mismatch',
    ])
    expect(!r.ok && r.error.message.includes('请人工核对')).toBe(true)
    const rej = await service.reject(id, {})
    expect([rej.ok, rej.ok ? '' : reason(rej)]).toEqual([false, 'history_mismatch'])
    expect([(await brainState(e)).commits === mid.commits, ledgerState(store, id).state]).toEqual([
      true,
      'pending',
    ])
    const shown = await service.show({ kind: 'user' }, id, {})
    expect(shown.ok && shown.data.kb_review?.state).toBe('history_mismatch')
  })

  test('续做前技能根变了：先过指纹，返回 suggestion_changed，不提交', async () => {
    const e = await setup()
    put(e, 'skills/hello/SKILL.md', doc(skillHeaderOf('hello')))
    put(e, 'skills/hello/scripts/hello.sh', 'echo hello\n')
    await commitBrain(e, '加技能')
    const id = await proposedKb(e, CURATOR, 'skills/hello/scripts/hello.sh', 'echo hi\n')
    const fp = await fingerprintKb(e, id)
    e.crash.at = 'target'
    await expect(e.suggestions.approve(id, { fingerprint: fp })).rejects.toThrow()
    e.crash.at = null
    put(
      e,
      'skills/hello/SKILL.md',
      doc(skillHeaderOf('hello', { description: 'hello 技能：换了说明' })),
    )
    await commitBrain(e, '改技能根', ['skills/hello/SKILL.md'])
    const mid = await brainState(e)
    const { store, service } = await restart(e, closers)
    const r = await service.approve(id, { fingerprint: fp })
    expect([r.ok, r.ok ? '' : r.error.code, (await brainState(e)).commits === mid.commits]).toEqual(
      [false, 'suggestion_changed', true],
    )
    expect(ledgerState(store, id).state).toBe('pending')
  })

  test('续做前规范预算已经满了：返回 norm_budget_exceeded，不提交', async () => {
    const e = await setup()
    const id = await proposedKb(e, CURATOR, NORM, WIDE_NORM)
    const fp = await fingerprintKb(e, id)
    e.crash.at = 'target'
    await expect(e.suggestions.approve(id, { fingerprint: fp })).rejects.toThrow()
    e.crash.at = null
    expect(await fillNorms(e)).toBeGreaterThan(0)
    const mid = await brainState(e)
    const { store, service } = await restart(e, closers)
    const r = await service.approve(id, { fingerprint: fp })
    expect([r.ok, r.ok ? '' : r.error.code, (await brainState(e)).commits === mid.commits]).toEqual(
      [false, 'norm_budget_exceeded', true],
    )
    expect(ledgerState(store, id).state).toBe('pending')
  }, 30_000)
})

// ---------- 预算 ----------

/** 比填充规范更宽的一条规范（摘要更长，占的预算更多）。 */
const WIDE_NORM = normDoc(1, '正文\n', { summary: '核'.repeat(300) })

/**
 * 用本人写入一条条加填充规范，直到下一条会超预算（预算按整节放下全部规范的标题与摘要算）。
 * 返回写进去的条数；此后再加一条更宽的规范一定超。
 */
async function fillNorms(e: KbEnv): Promise<number> {
  for (let i = 10; i < 60; i++) {
    const r = await writeKnowledge(
      e.home,
      {
        id: `norms/filler-${i}`,
        content: normDoc(1, '正文\n', { title: `填充规范 ${i}`, summary: '填'.repeat(150) }),
      },
      { actor: 'user' },
    )
    if (!r.ok) {
      if (r.error.code !== 'norm_budget_exceeded') throw new Error(r.error.code)
      return i - 10
    }
  }
  throw new Error('预算一直没满')
}

describe('批准会超预算的规范（norm-delivery）', () => {
  test('经真实批准：409 norm_budget_exceeded，超了多少只给本人；仍待批；提议的角色拿不到超出明细', async () => {
    const e = await setup()
    expect(await fillNorms(e)).toBeGreaterThan(0)
    const proposed = await proposeKb(e, CURATOR, NORM, WIDE_NORM)
    expect([proposed.status, proposed.text.includes('overflows')]).toEqual([201, false])
    const id = proposed.body.data.suggestion.id as string
    const before = await brainState(e)
    const r = await approveKb(e, id, { fingerprint: await fingerprintKb(e, id) })
    expect([
      r.status,
      code(r),
      Array.isArray(r.body.error?.details?.overflows),
      r.body.error?.message.includes('超了'),
    ]).toEqual([409, 'norm_budget_exceeded', true, true])
    expect([
      (await brainState(e)).commits === before.commits,
      ledgerState(e.store, id).state,
    ]).toEqual([true, 'pending'])
    // 角色看自己的建议、列表：没有预算明细。
    const mine = await e.roleCall(CURATOR, 'GET', `/v1/suggestions/${id}`)
    const list = await e.roleCall(CURATOR, 'GET', '/v1/suggestions')
    expect([mine.status, mine.text.includes('overflows'), list.text.includes('overflows')]).toEqual(
      [200, false, false],
    )
  }, 30_000)

  test('经本人写入：同一个预算函数，409 norm_budget_exceeded，没有提交', async () => {
    const e = await setup()
    expect(await fillNorms(e)).toBeGreaterThan(0)
    const before = await brainState(e)
    const r = await writeKnowledge(e.home, { id: NORM, content: WIDE_NORM }, { actor: 'user' })
    expect([r.ok, r.ok ? '' : r.error.code]).toEqual([false, 'norm_budget_exceeded'])
    expect((await brainState(e)).commits).toBe(before.commits)
  }, 30_000)
})

// ---------- 本人直接写 ----------

describe('本人直接写（kb write / kb remove）', () => {
  test('写、删一条内部知识：各一次提交，log.md 各一行；内容和当前提交一样时不写', async () => {
    const e = await setup()
    const id = 'internal/domains/example-com'
    const content = doc(internalHeaderOf('resource', { workspace: WS }))
    const before = await brainState(e)
    const w = await writeKnowledge(e.home, { id, content }, { actor: 'user' })
    expect(w.ok).toBe(true)
    const same = await writeKnowledge(e.home, { id, content }, { actor: 'user' })
    expect([same.ok, same.ok ? '' : same.error.code]).toEqual([false, 'invalid_arguments'])
    const rm = await writeKnowledge(e.home, { id, content: null }, { actor: 'user' })
    expect(rm.ok).toBe(true)
    const log = readBrain(e, 'log.md')
    expect([
      (await brainState(e)).commits - before.commits,
      log.includes(` write user ${id}`),
      log.includes(` remove user ${id}`),
      (await brainState(e)).dirty,
    ]).toEqual([2, true, true, []])
  })

  test('直接写改了项目（knowledge-tiers）：validation_failed 提示 resource transfer，没有提交', async () => {
    const e = await setup()
    const id = 'internal/domains/example-com'
    const w = await writeKnowledge(
      e.home,
      { id, content: doc(internalHeaderOf('resource', { workspace: WS })) },
      { actor: 'user' },
    )
    expect(w.ok).toBe(true)
    const before = await brainState(e)
    const r = await writeKnowledge(
      e.home,
      { id, content: doc(internalHeaderOf('resource', { workspace: 'ws/xuanxue-saas' })) },
      { actor: 'user' },
    )
    expect([
      r.ok,
      r.ok ? '' : r.error.code,
      !r.ok && r.error.message.includes('raindown resource transfer'),
      (await brainState(e)).commits === before.commits,
    ]).toEqual([false, 'validation_failed', true, true])
  })

  test('工作区有未提交的改动：拒绝并保留；外部调研、旧格式路径 invalid_path', async () => {
    const e = await setup()
    put(e, NORM_FILE, normDoc(1, '手上的\n'))
    const r = await writeKnowledge(e.home, { id: NORM, content: normDoc(1) }, { actor: 'user' })
    expect([r.ok, r.ok ? '' : reason(r), readBrain(e, NORM_FILE)]).toEqual([
      false,
      'uncommitted_changes',
      normDoc(1, '手上的\n'),
    ])
    for (const id of ['research/product-res/r-0123456789ab', 'resources/old']) {
      const bad = await writeKnowledge(e.home, { id, content: normDoc(1) }, { actor: 'user' })
      expect([id, bad.ok ? '' : bad.error.code]).toEqual([id, 'invalid_path'])
    }
  })
})

// ---------- 只有本人能批 ----------

describe('只有本人能批知识差异与技能', () => {
  test('角色、人带的助手、能读外部内容的角色、开了全部能力的角色、主管、派工令牌、降级身份、本机未绑定会话都被拒；本人用同一载荷成功', async () => {
    const e = await setup()
    const { id, fp } = await existingNorm(e)
    const payload = { fingerprint: fp }
    const before = await brainState(e)
    const wake = await e.wakeToken()
    const lease = await e.managedLease()
    const got: Record<string, [number | string, string | undefined]> = {}
    for (const [name, n] of [
      ['角色', CURATOR],
      ['人带的助手', HELPER],
      ['能读外部内容的角色', FR],
      ['两种能力都开的角色', BOTH],
    ] as const) {
      const r = await e.roleCall(n, 'POST', `/v1/suggestions/${id}/approve`, payload)
      got[name] = [r.status, r.body.error?.code]
      const rj = await e.roleCall(n, 'POST', `/v1/suggestions/${id}/reject`, {})
      got[`${name}驳回`] = [rj.status, rj.body.error?.code]
    }
    const sup = await approveKb(e, id, payload, { Authorization: `Bearer ${wake.token}` })
    got.主管 = [sup.status, sup.body.error?.code]
    const task = await approveKb(e, id, payload, { Authorization: `Bearer ${lease.token}` })
    got.派工令牌 = [task.status, task.body.error?.code]
    const degraded = await approveKb(e, id, payload, e.as('claude'))
    got.降级身份 = [degraded.status, degraded.body.error?.code]
    const local = await suggestionApproveOp.run(
      { id, fingerprint: fp },
      { home: e.home, actor: 'codex', via: 'mcp' },
    )
    got.本机未绑定会话 = ['op', local.ok ? 'ok' : local.error.code]
    const localReject = await suggestionRejectOp.run(
      { id },
      { home: e.home, actor: 'codex', via: 'cli' },
    )
    got.本机命令行驳回 = ['op', localReject.ok ? 'ok' : localReject.error.code]
    expect(got).toEqual({
      角色: [403, 'forbidden'],
      角色驳回: [403, 'forbidden'],
      人带的助手: [403, 'forbidden'],
      人带的助手驳回: [403, 'forbidden'],
      能读外部内容的角色: [403, 'forbidden'],
      能读外部内容的角色驳回: [403, 'forbidden'],
      两种能力都开的角色: [403, 'forbidden'],
      两种能力都开的角色驳回: [403, 'forbidden'],
      主管: [403, 'user_only'],
      派工令牌: [403, 'forbidden'],
      降级身份: [403, 'user_only'],
      本机未绑定会话: ['op', 'user_only'],
      本机命令行驳回: ['op', 'user_only'],
    })
    expect([
      (await brainState(e)).commits === before.commits,
      ledgerState(e.store, id).approved,
      ledgerState(e.store, id).state,
    ]).toEqual([true, 0, 'pending'])
    // 正向对照：本人用同一载荷成功。
    const ok = await approveKb(e, id, payload)
    expect([ok.status, ledgerState(e.store, id).state]).toEqual([200, 'approved'])
  })

  test('本人直接写：本机 agent 经操作被拒 user_only，写函数对非本人 ai_forbidden_file；本人成功', async () => {
    const e = await setup()
    const dir = join(e.home, 'tmp-input')
    mkdirSync(dir, { recursive: true })
    const file = join(dir, 'x.md')
    writeFileSync(file, normDoc(1))
    const before = await brainState(e)
    const viaOp = await kbWriteOp.run(
      { id: NORM, file },
      { home: e.home, actor: 'codex', via: 'cli' },
    )
    const direct = await writeKnowledge(
      e.home,
      { id: NORM, content: normDoc(1) },
      { actor: 'codex' },
    )
    expect([
      viaOp.ok ? '' : viaOp.error.code,
      direct.ok ? '' : direct.error.code,
      (await brainState(e)).commits === before.commits,
    ]).toEqual(['user_only', 'ai_forbidden_file', true])
    writeFileSync(file, Buffer.concat([Buffer.from(normDoc(1)), Buffer.from([0xff])]))
    const invalid = await kbWriteOp.run(
      { id: NORM, file },
      { home: e.home, actor: 'user', via: 'cli' },
    )
    expect([invalid.ok ? '' : invalid.error.code, (await brainState(e)).commits]).toEqual([
      'invalid_arguments',
      before.commits,
    ])
    writeFileSync(file, normDoc(1))
    const mine = await kbWriteOp.run(
      { id: NORM, file },
      { home: e.home, actor: 'user', via: 'cli' },
    )
    expect([mine.ok, readBrain(e, NORM_FILE) === normDoc(1)]).toEqual([true, true])
  })
})
