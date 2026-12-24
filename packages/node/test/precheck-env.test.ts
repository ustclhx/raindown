import { afterEach, describe, expect, setDefaultTimeout, test } from 'bun:test'
import { mkdirSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { NO_ADAPTER_CAPABILITIES, ok, type Result } from '@raindown/core'
import { askedSeq } from '../../hub/test/asked-seq.ts'
import {
  ActivityQueue,
  type DeliverResult,
  type ExecutorOutcome,
  type ExecutorPlugin,
  idleSignal,
  type PrecheckRequest,
  type PrecheckVerdict,
} from '../src/index.ts'
import { type GitFixture, gitFixture, TASK_BRANCH } from './git-fixture.ts'
import { type Bench, bench, type Intercept } from './harness.ts'

/**
 * 推送与 gh 命令的预检（真实中枢路由 + 节点循环 + 本地临时 git 仓库）：
 * - 执行器开始时上报任务分支与工作目录，登记仓库的快照随它固定下来；
 * - 执行目录可信时，节点核对推送与 gh 环境并随请求上报，`push_to`、`gh_scope` 规则据此命中；
 * - 执行目录不可信、分支没入账、环境被改过时规则不命中，交给本人；
 * - 批准就等于越出隔离的命令不送去判定，必须问本人。
 * 执行器是测试里的脚本执行器（类型 codex-orca，不启动 Orca 或 Codex）；gh 是假的，不联网。
 */

// 每个测试都会启动若干 git 子进程（真实 I/O）。
setDefaultTimeout(30_000)

let b: Bench | undefined
let g: GitFixture | undefined
afterEach(async () => {
  await b?.close()
  b = undefined
  g?.cleanup()
  g = undefined
})

const PUSH = `git push -u origin ${TASK_BRANCH}`
const PR = 'gh pr create --fill'
const PUSH_RULE = {
  scope: 'ws/demo',
  action: 'git.push',
  level: 'auto',
  when: { push_to: 'task_branch' },
}
const PR_RULE = {
  scope: 'ws/demo',
  action: 'pr.create',
  level: 'auto',
  when: { gh_scope: 'workspace_repo' },
}

interface ScriptOptions {
  /** 是否在开始时上报任务分支（缺省上报）。 */
  branch?: boolean
  command?: string
  /** 像 codex-orca 一样不声明执行目录可信。 */
  untrusted?: boolean
  /** 批准这条命令就等于脱离隔离。 */
  isolationEscape?: boolean
  policies?: unknown[]
  intercept?: Intercept
}

function scriptedExecutor(o: ScriptOptions, git: GitFixture) {
  let go: () => void = () => {}
  const gate = new Promise<void>((r) => {
    go = r
  })
  const command = o.command ?? PUSH
  const script = {
    verdicts: [] as PrecheckVerdict[],
    delivered: [] as { by: string; kind: string }[],
    /** 测试确认分支已入账后放行预检。 */
    go: () => go(),
  }
  const plugin: ExecutorPlugin = {
    type: 'codex-orca',
    mode: 'interactive',
    adapterCapabilities: NO_ADAPTER_CAPABILITIES,
    classify: () => ({ reason: 'awaiting_approval', message: `等待授权：${command}` }),
    run(contract, ctx) {
      const queue = new ActivityQueue()
      let settle: (r: Result<ExecutorOutcome>) => void = () => {}
      const done = new Promise<Result<ExecutorOutcome>>((r) => {
        settle = r
      })
      const finish = () => {
        queue.close()
        settle(
          ok({
            outcome: 'done',
            result: {
              summary: '完成',
              artifacts: [],
              verify: [],
              executor: contract.executor,
              node_id: ctx.nodeId,
            },
          }),
        )
      }
      const cancel = () => {
        queue.close()
        settle(ok({ outcome: 'cancelled', message: '已取消' }))
      }
      const { worktree, repo } = git
      void (async () => {
        if (o.branch !== false) ctx.reportBranch?.({ branch: TASK_BRANCH, worktree, repo })
        await gate
        const request: PrecheckRequest = {
          tool: 'CodexCommand',
          command,
          cwd: worktree,
          ...(o.untrusted ? {} : { workdirTrusted: true }),
          ...(o.isolationEscape ? { escapesIsolation: true } : {}),
        }
        const verdict = (await ctx.precheck?.(request)) ?? { allow: false }
        script.verdicts.push(verdict)
        if (verdict.allow) return finish()
        const message = `等待授权：${command}`
        queue.push(
          idleSignal(new Date().toISOString(), message, {
            message,
            ...(o.isolationEscape ? { isolation_escape: true } : {}),
          }),
        )
      })()
      ctx.signal.addEventListener('abort', cancel)
      return {
        activity: queue,
        done,
        cancel: async () => cancel(),
        async deliver(reply): Promise<DeliverResult> {
          script.delivered.push({ by: reply.by, kind: reply.kind })
          finish()
          return 'delivered'
        },
      }
    },
  }
  return { plugin, script }
}

async function setup(o: ScriptOptions = {}) {
  const git = gitFixture()
  g = git
  const { plugin, script } = scriptedExecutor(o, git)
  const bb = await bench(
    {
      policies: o.policies ?? [PUSH_RULE, PR_RULE],
      executors: [plugin],
      envRunner: git.run,
      envVars: git.env,
      precheckTimeoutMs: 3_600_000,
    },
    60,
    o.intercept,
  )
  b = bb
  mkdirSync(join(bb.home, 'config', 'workspaces'), { recursive: true })
  writeFileSync(
    join(bb.home, 'config', 'workspaces', 'demo.yaml'),
    `id: demo\nkind: product\nname: 演示\ndescription: 测试\nrepos: [${JSON.stringify(git.repo)}]\n`,
  )
  const id = await bb.create({ executor: 'codex-orca', cwd: git.repo })
  if (o.branch !== false && !o.intercept) {
    await settle(bb, () => bb.task(id).branch !== null, '任务分支入账')
  }
  /** 放行预检，等任务走到指定状态。 */
  const until = async (status: 'blocked' | 'done') => {
    script.go()
    await settle(bb, () => bb.task(id).status === status, status)
  }
  /** 中枢记下的策略判定。 */
  const decisions = () =>
    bb.events(id).flatMap((e) => (e.type === 'policy.decided' ? [e.payload] : []))
  return { bench: bb, git, script, id, until, decisions }
}

/** 真实 I/O（git 子进程）与虚拟时钟交错：小步拨动时钟并让出真实时间，直到条件成立。 */
async function settle(bb: Bench, pred: () => boolean, what: string, ms = 15_000) {
  const end = performance.now() + ms
  while (!pred()) {
    if (performance.now() > end) throw new Error(`等待超时：${what}`)
    await bb.clock.advance(50)
    await new Promise((r) => setTimeout(r, 5))
  }
}

describe('推送到任务分支', () => {
  test('环境干净、目录可信：规则命中，自动放行；判定带上节点核对的结果，分支只上报一次', async () => {
    const t = await setup()
    expect(t.bench.task(t.id)).toMatchObject({
      branch: TASK_BRANCH,
      worktree: t.git.worktree,
      // 快照随分支固定下来：默认分支只取这里的值。
      repo_snapshot: { remote_url: 'https://github.com/acme/demo.git', default_branch: 'main' },
    })
    await t.until('done')
    expect(t.script.verdicts).toMatchObject([{ allow: true, level: 'auto' }])
    const [decided] = t.decisions()
    expect(decided).toMatchObject({
      level: 'auto',
      request: {
        tool: 'CodexCommand',
        command: PUSH,
        push_env_ok: true,
        command_cwd: t.git.worktree,
      },
    })
    expect(decided).not.toHaveProperty('request.default_branch')
    const types = t.bench.types(t.id)
    expect(types.filter((x) => x === 'task.branch_reported')).toHaveLength(1)
    expect(types).not.toContain('task.blocked')
  })

  test('推送环境被改过（core.sshCommand、改写推送地址）：上报不通过，交给本人', async () => {
    for (const [key, value] of [
      ['core.sshCommand', 'sh -c evil'],
      ['url.https://evil.example/.pushInsteadOf', 'https://github.com/'],
    ] as const) {
      const t = await setup()
      t.git.git(['config', key, value])
      await t.until('blocked')
      expect(t.script.verdicts).toMatchObject([{ allow: false, level: 'user' }])
      expect(t.decisions()).toMatchObject([{ request: { push_env_ok: false } }])
      await b?.close()
      t.git.cleanup()
    }
  })

  test('工作目录的 .git 被改指别处：不放行，交给本人', async () => {
    const t = await setup()
    writeFileSync(join(t.git.worktree, '.git'), 'gitdir: ./.evil\n')
    await t.until('blocked')
    expect(t.script.verdicts).toMatchObject([{ allow: false, level: 'user' }])
    expect(t.decisions()[0]?.request.push_env_ok).not.toBe(true)
  })

  test('执行目录不可信：不上报环境字段，规则不命中，交给本人', async () => {
    const t = await setup({ untrusted: true })
    await t.until('blocked')
    expect(t.script.verdicts).toMatchObject([{ allow: false, level: 'user' }])
    const [decided] = t.decisions()
    expect(decided?.request).toBeDefined()
    expect(decided?.request).not.toHaveProperty('push_env_ok')
    expect(decided?.request).not.toHaveProperty('command_cwd')
  })

  test('没有上报任务分支：规则不命中，交给本人', async () => {
    const t = await setup({ branch: false })
    await t.until('blocked')
    expect(t.bench.task(t.id).branch).toBeNull()
    expect(t.script.verdicts).toMatchObject([{ allow: false, level: 'user' }])
  })

  test('中枢拒收分支上报：节点不再重报，任务照常运行，推送交给本人', async () => {
    let rejected = 0
    const t = await setup({
      intercept: (url, init) => {
        if (!url.includes('/renew') || !String(init?.body ?? '').includes('"branch"')) return
        rejected++
        const error = {
          kind: 'usage',
          code: 'invalid_arguments',
          message: '续约请求不合法',
          retryable: false,
        }
        return new Response(JSON.stringify({ ok: false, error }), {
          status: 400,
          headers: { 'Content-Type': 'application/json' },
        })
      },
    })
    await settle(t.bench, () => rejected > 0, '分支上报被拒绝')
    await t.until('blocked')
    expect(rejected).toBe(1)
    expect(t.bench.task(t.id).branch).toBeNull()
    expect(t.script.verdicts).toMatchObject([{ allow: false, level: 'user' }])
  })
})

describe('用 gh 开合并请求', () => {
  test('gh 解析出的仓库就是登记仓库：规则命中，自动放行', async () => {
    const t = await setup({ command: PR })
    await t.until('done')
    expect(t.script.verdicts).toMatchObject([{ allow: true, level: 'auto' }])
    expect(t.decisions()).toMatchObject([
      { request: { gh_env_ok: true, command_cwd: t.git.worktree } },
    ])
  })

  test('gh 解析到别的仓库：上报不通过，交给本人', async () => {
    const t = await setup({ command: PR })
    t.git.gh.repo = 'evil/demo'
    await t.until('blocked')
    expect(t.script.verdicts).toMatchObject([{ allow: false, level: 'user' }])
    expect(t.decisions()).toMatchObject([{ request: { gh_env_ok: false } }])
  })
})

describe('必须问本人', () => {
  const everything = [
    PUSH_RULE,
    { scope: 'ws/demo', action: 'tool:CodexCommand', level: 'auto' },
    { scope: '*', action: '*', level: 'auto' },
  ]

  test('批准就等于越出隔离的命令：规则全放行也不送去判定，卡住等本人批准', async () => {
    const t = await setup({ isolationEscape: true, policies: everything })
    await t.until('blocked')
    expect(t.script.verdicts).toEqual([{ allow: false, level: 'user', escapes_isolation: true }])
    expect(t.decisions()).toEqual([])
    expect(t.bench.task(t.id).blocked).toMatchObject({
      reason: 'awaiting_approval',
      lease_held: true,
    })
    expect(t.script.delivered).toEqual([])
  })

  test('对照：同样的规则、不越出隔离时自动放行', async () => {
    const t = await setup({ policies: everything })
    await t.until('done')
    expect(t.script.verdicts).toMatchObject([{ allow: true, level: 'auto' }])
  })

  test('本人批准后照常送达；等待期间推送环境变了也不拦本人的决定', async () => {
    const t = await setup({ policies: [] })
    await t.until('blocked')
    expect(t.bench.task(t.id).blocked).toMatchObject({
      reason: 'awaiting_approval',
      lease_held: true,
      diff_stat: '（相对任务基点没有改动）',
    })
    t.git.git(['config', 'core.sshCommand', 'evil'])
    const r = await t.bench.api<{ ok: boolean }>('POST', `/v1/tasks/${t.id}/reply`, {
      block_seq: askedSeq(t.bench.ledger.taskEvents(t.id)),
      kind: 'approve',
    })
    expect(r.ok).toBe(true)
    await settle(t.bench, () => t.bench.task(t.id).status === 'done', '完成')
    expect(t.script.delivered).toEqual([{ by: 'user', kind: 'approve' }])
  })
})
