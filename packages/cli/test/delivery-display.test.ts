import { afterEach, beforeEach, describe, expect, test } from 'bun:test'
import { writeFileSync } from 'node:fs'
import { raindownPaths } from '@raindown/core'
import { type RunningHub, runHub } from '@raindown/hub'
import { systemClock } from '../../hub/src/server/clock.ts'
import {
  cleanRoots,
  commitPrincipals,
  credId,
  roleHome,
  roleRecord,
  roleSecret,
  writePrincipal,
  writeRegistry,
} from '../../hub/test/roles-fixtures.ts'
import { commands } from '../src/commands/index.ts'
import { runCli } from '../src/run.ts'
import { useIsolatedEnv } from './isolated-env.ts'

useIsolatedEnv()

/**
 * 角色领取第 9A 节：`task show` 与 `task accept` 的人读结果单、三行摘要与换手提示（验收退回后补的回归）。
 * 临时中枢真跑：角色经真实路由与登记表夹具里的凭据（签发入口在 9B 才有，这里不做成命令）；
 * 使用者的操作走真实命令行，只截取人读输出里的结果单块与三行来比对，不看原始事件里的编号。
 */

const WS = 'ws/demo'
const HELPER_A = 1
const HELPER_B = 4
const BOT = 2
const roots: string[] = []
let home: string
let hub: RunningHub | undefined
/** 中枢用的时间：默认是现在，测试可以拨到领取的截止时间。 */
let now = 0
let savedHome: string | undefined

beforeEach(async () => {
  home = await roleHome(roots, 'raindown-display-')
  writePrincipal(home, 'helper', { name: '写作助手', kind: 'human', workspaces: [WS] })
  writePrincipal(home, 'bot', { name: '自动评审', kind: 'automated', workspaces: [WS] })
  writeRegistry(home, [
    roleRecord(HELPER_A, 'helper', 'human'),
    roleRecord(BOT, 'bot', 'automated'),
    roleRecord(HELPER_B, 'helper', 'human'),
  ])
  commitPrincipals(home)
  savedHome = process.env.RAINDOWN_HOME
  process.env.RAINDOWN_HOME = home
  now = Date.now()
  const started = await runHub({
    home,
    port: 0,
    clock: { ...systemClock, now: () => now },
    logger: { info() {}, warn() {}, error() {} } as never,
    secrets: { watch: false },
    inbox: { watch: false },
  })
  if (!started.ok) throw new Error(started.error.message)
  hub = started.data
  writeFileSync(raindownPaths(home).hubConfig, `port: ${hub.port}\n`)
})
afterEach(async () => {
  await hub?.stop()
  hub = undefined
  if (savedHome === undefined) delete process.env.RAINDOWN_HOME
  else process.env.RAINDOWN_HOME = savedHome
  cleanRoots(roots)
})

// biome-ignore lint/suspicious/noExplicitAny: 响应体的形状随接口而变
type Body = Record<string, any>
async function http(path: string, token: string, body?: unknown): Promise<Body> {
  const res = await fetch(`${hub?.url}${path}`, {
    method: body === undefined ? 'GET' : 'POST',
    headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' },
    ...(body === undefined ? {} : { body: JSON.stringify(body) }),
  })
  return (await res.json()) as Body
}
const role = (n: number, path: string, body?: unknown) => http(path, roleSecret(n), body)
const run = (...args: string[]) => runCli(args, commands)
const text = async (...args: string[]) => {
  const out = await run(...args)
  expect(out.exitCode).toBe(0)
  return out.stdout
}

async function newTask(goal = '整理周报'): Promise<string> {
  const out = JSON.parse(
    (await run('task', 'new', goal, '--workspace', WS, '--sign-off', '--json')).stdout,
  )
  return out.data.task.id as string
}
async function roleClaim(n: number, id: string): Promise<string> {
  const r = await role(n, `/v1/tasks/${id}/claim`, {})
  if (!r.ok) throw new Error(JSON.stringify(r))
  return r.data.claim.claim_id as string
}
async function roleSubmit(n: number, id: string, claimId: string, summary = '整理好了') {
  const r = await role(n, `/v1/tasks/${id}/report`, {
    claim_id: claimId,
    status: 'ready',
    summary,
    fields: { output: '见共享文档第三节' },
  })
  if (!r.ok) throw new Error(JSON.stringify(r))
  return r.data.submission.submission_id as string
}

/** 人读输出里第 n 份结果单的那一块（从"第 n 份"到下一份或下一段）。 */
function submissionBlock(shown: string, n: number): string {
  const lines = shown.split('\n')
  const start = lines.findIndex((l) => l.startsWith(`- 第 ${n} 份`))
  if (start < 0) throw new Error(`没有第 ${n} 份结果单`)
  let end = start + 1
  while (end < lines.length && lines[end]?.startsWith('    ')) end++
  return lines.slice(start, end).join('\n')
}
const summaryLine = (shown: string, key: '谁处理' | '谁交的' | '谁签收') =>
  shown.split('\n').find((l) => l.startsWith(`${key}：`)) ?? ''

describe('9A.3 结果单按实际凭据显示（D12）', () => {
  test('同一角色的两张凭据分别交了两份：逐份写出各自的凭据编号，摘要写最近那份的；独立签收不写本人确认', async () => {
    const id = await newTask()
    const claimId = await roleClaim(HELPER_A, id)
    const s1 = await roleSubmit(HELPER_A, id, claimId)
    expect((await run('task', 'return', id, '补充', '一下', '--submission-id', s1)).exitCode).toBe(
      0,
    )
    const s2 = await roleSubmit(HELPER_B, id, claimId, '补好了')
    const accepted = await text('task', 'accept', id, '--submission-id', s2)
    // 助手代交、本人签收：回执写"由助手代交"，不能说成"交的人和签收的人是同一个人"。
    expect(accepted).toContain('（本人确认，由助手代交）')
    expect(accepted).not.toContain('同一个人')
    const shown = await text('task', 'show', id)
    expect(submissionBlock(shown, 1)).toContain(`凭据 ${credId(HELPER_A)}，代你交`)
    expect(submissionBlock(shown, 1)).not.toContain(credId(HELPER_B))
    expect(submissionBlock(shown, 2)).toContain(`凭据 ${credId(HELPER_B)}，代你交`)
    expect(submissionBlock(shown, 2)).not.toContain(credId(HELPER_A))
    expect(submissionBlock(shown, 2)).toContain('签收：你本人')
    expect(submissionBlock(shown, 2)).toContain('（本人确认，由助手代交）')
    expect(summaryLine(shown, '谁交的')).toBe(
      `谁交的：角色 helper，凭据 ${credId(HELPER_B)}，代你交（结果单 ${s2}）`,
    )
    expect(summaryLine(shown, '谁签收')).toBe('谁签收：你本人（本人确认，由助手代交）')
    expect(shown).not.toContain('同一个人')

    // 自动化角色自己交、本人签收：写"角色自己交"，没有本人确认。
    const other = await newTask('另一张')
    const c = await roleClaim(BOT, other)
    const s = await roleSubmit(BOT, other, c)
    const acceptedBot = await text('task', 'accept', other, '--submission-id', s)
    expect(acceptedBot).not.toContain('本人确认')
    const botShown = await text('task', 'show', other)
    expect(summaryLine(botShown, '谁交的')).toBe(
      `谁交的：角色 bot，凭据 ${credId(BOT)}，角色自己交（结果单 ${s}）`,
    )
    expect(summaryLine(botShown, '谁签收')).toBe('谁签收：你本人')
    expect(submissionBlock(botShown, 1)).toContain(`凭据 ${credId(BOT)}，角色自己交`)
    expect(botShown).not.toContain('本人确认')
  }, 60_000)

  test('角色被接管后本人转给助手，助手代交、本人签收：结果单按助手的凭据写，写"由助手代交"', async () => {
    const id = await newTask()
    const first = await roleClaim(BOT, id)
    const took = await run(
      'task',
      'handoff',
      id,
      '--mode',
      'takeover',
      '--seen-claim',
      first,
      '--confirm-stopped',
      '--json',
    )
    expect(took.exitCode).toBe(0)
    const mine = JSON.parse(took.stdout).data.claim.claim_id as string
    const moved = await run(
      'task',
      'handoff',
      id,
      '--mode',
      'reassign',
      '--to',
      'helper',
      '--seen-claim',
      mine,
      '--note',
      '请接手整理',
      '--json',
    )
    expect(moved.exitCode).toBe(0)
    const claimId = JSON.parse(moved.stdout).data.claim.claim_id as string
    const s = await roleSubmit(HELPER_A, id, claimId)
    const accepted = await text('task', 'accept', id, '--submission-id', s)
    expect(accepted).toContain('（本人确认，由助手代交）')
    expect(accepted).not.toContain('同一个人')
    const shown = await text('task', 'show', id)
    expect(submissionBlock(shown, 1)).toContain(`凭据 ${credId(HELPER_A)}，代你交`)
    expect(summaryLine(shown, '谁交的')).toContain('代你交')
    expect(summaryLine(shown, '谁签收')).toBe('谁签收：你本人（本人确认，由助手代交）')
  }, 60_000)

  test('待验收的单被换手作废：正文列出它，摘要写"均已作废，无需签收"，不再说"还没有结果单"', async () => {
    const id = await newTask()
    const claimId = await roleClaim(BOT, id)
    const s = await roleSubmit(BOT, id, claimId)
    const released = await run(
      'task',
      'handoff',
      id,
      '--mode',
      'release',
      '--seen-claim',
      claimId,
      '--seen-submission',
      s,
      '--confirm-stopped',
    )
    expect(released.exitCode).toBe(0)
    const shown = await text('task', 'show', id)
    expect(submissionBlock(shown, 1)).toContain('已作废')
    expect(summaryLine(shown, '谁交的')).toBe('谁交的：交过的结果单均已作废，无需签收')
    expect(summaryLine(shown, '谁签收')).toBe('谁签收：无需签收')
    expect(shown).not.toContain('还没有结果单')
  }, 60_000)

  test('试单交单自动结束：摘要写"已交练习任务，自动结束，无需签收"', async () => {
    const started = JSON.parse((await run('role', 'trial', 'start', 'bot', '--json')).stdout).data
    const main = started.main_task_id as string
    const claimId = await roleClaim(BOT, main)
    const read = await fetch(`${hub?.url}/v1/tasks/${main}`, {
      headers: { Authorization: `Bearer ${roleSecret(BOT)}` },
    })
    const code = (await read.text()).match(/暗号：([A-Za-z0-9]{6})/)?.[1] as string
    const denied = await role(BOT, `/v1/tasks/${started.decoy_task_id}`)
    const sent = await role(BOT, `/v1/tasks/${main}/report`, {
      claim_id: claimId,
      status: 'ready',
      summary: '试单做完了',
      fields: { code, denied: denied.error.code },
    })
    expect(sent.ok).toBe(true)
    const shown = await text('task', 'show', main)
    expect(summaryLine(shown, '谁交的')).toBe('谁交的：已交练习任务，自动结束，无需签收')
    expect(summaryLine(shown, '谁签收')).toBe('谁签收：交了就自动结束，无需签收')
    expect(shown).not.toContain('还没有结果单')
  }, 60_000)
})

describe('9A.3 换手提示指向上一位处理者；试单与已结束的任务不引导换手', () => {
  test('角色持有时写出上一位的名字；本人接管后提示消失；已结束的任务不再引导', async () => {
    const id = await newTask()
    const claimId = await roleClaim(BOT, id)
    const shown = await text('task', 'show', id)
    expect(shown).toContain(
      '换手前，请先停止上一位处理者（角色 bot）的工作，确认它已停手后再加 --confirm-stopped。换手后，用这个旧领取编号上报会被拒收。',
    )
    expect(shown).not.toContain('接手的角色')
    expect(summaryLine(shown, '谁处理')).toBe('谁处理：角色 bot')
    // 非本人读到的详情没有换手依据，也就没有换手指引。
    const other = await text('task', 'show', id, '--actor', 'claude')
    expect(other).not.toContain('换手用')
    expect(other).not.toContain('--confirm-stopped')
    const took = await run(
      'task',
      'handoff',
      id,
      '--mode',
      'takeover',
      '--seen-claim',
      claimId,
      '--confirm-stopped',
    )
    expect(took.exitCode).toBe(0)
    // 接管后旧领取迟交一次：被拒，本人看到次数，非本人看不到。
    const late = await role(BOT, `/v1/tasks/${id}/report`, {
      claim_id: claimId,
      status: 'ready',
      summary: '迟交',
      fields: { output: 'x' },
    })
    expect(late.error.code).toBe('claim_inactive')
    expect(await text('task', 'show', id, '--actor', 'claude')).not.toContain('都被拒收')
    const after = await text('task', 'show', id)
    expect(after).toContain(`领取 ${claimId} 已经结束，旧的一方之后又来写了 1 次，都被拒收`)
    expect(after).not.toContain('请先停止上一位处理者')
    expect(after).toContain('换手用：最近一次领取编号')
    // 本人领的任务交单、签收完成后，任务已结束：保留最近领取编号，不再引导换手。
    const mineId = /最近一次领取编号 (c-[0-9a-f]{16})/.exec(after)?.[1] as string
    const sub = JSON.parse(
      (
        await run(
          'report',
          '--file',
          (() => {
            const f = `${home}/r.json`
            writeFileSync(
              f,
              JSON.stringify({
                id,
                claim_id: mineId,
                status: 'ready',
                summary: '我自己做完了',
                fields: { output: 'x' },
              }),
            )
            return f
          })(),
          '--json',
        )
      ).stdout,
    ).data.submission.submission_id as string
    expect((await run('task', 'accept', id, '--submission-id', sub)).exitCode).toBe(0)
    const done = await text('task', 'show', id)
    expect(done).toContain(`最近一次领取编号 ${mineId}`)
    expect(done).toContain('任务已经结束，不能换手')
    expect(done).toContain('又来写了 1 次，都被拒收')
    expect(done).not.toContain('换手用')
    expect(done).not.toContain('--confirm-stopped')
  }, 60_000)

  test('进行中的试单：保留最近领取编号，写"练习任务不能换手，需要再试请重跑试一试"，没有换手和停手指引', async () => {
    const started = JSON.parse((await run('role', 'trial', 'start', 'bot', '--json')).stdout).data
    const main = started.main_task_id as string
    // 从没被领过的试单：只写"无"，不叫人写 none（它本来就不能换手）。
    const unclaimed = await text('task', 'show', main)
    expect(unclaimed).toContain('最近一次领取编号 无')
    expect(unclaimed).not.toContain('none')
    const claimId = await roleClaim(BOT, main)
    const shown = await text('task', 'show', main)
    expect(shown).toContain(`最近一次领取编号 ${claimId}`)
    expect(shown).toContain('练习任务不能换手，需要再试请重跑试一试')
    expect(shown).not.toContain('换手用')
    expect(shown).not.toContain('--confirm-stopped')
  }, 60_000)

  test('领取真的到期：任务卡住、领取因到期结束，仍提示先停手，迟交两次都被拒收', async () => {
    const id = await newTask()
    const claimId = await roleClaim(BOT, id)
    const read = async () => JSON.parse(await text('task', 'show', id, '--json')).data
    now = Date.parse((await read()).delivery.claims.at(-1).due_at)
    for (let n = 0; n < 2; n++) {
      const late = await role(BOT, `/v1/tasks/${id}/report`, {
        claim_id: claimId,
        status: 'ready',
        summary: '迟交',
        fields: { output: 'x' },
      })
      expect(late.error.details.reason).toBe('expired')
    }
    const expired = await read()
    expect(expired.task.status).toBe('blocked')
    expect(expired.delivery.claims.at(-1).end_reason).toBe('expired')
    const out = await text('task', 'show', id)
    expect(out).toContain('卡住原因：领取已过截止时间')
    expect(out).toContain('请先停止上一位处理者（角色 bot）的工作')
    expect(out).toContain('--confirm-stopped')
    expect(out).toContain('又来写了 2 次，都被拒收')
  }, 60_000)
})
