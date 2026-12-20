import { afterEach, expect, test } from 'bun:test'
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { HubClient, initRaindownHome, type PolicyCheckData, raindownPaths } from '@raindown/core'
import { stringify } from 'yaml'
import { type RunningHub, runHub } from '../src/index.ts'
import { must } from './ledger-helpers.ts'

/**
 * 签发凭据与换手的放行判定，经真实中枢实际执行（add-role-claims 9B.4；D18；policy-engine
 * "换手与角色管理的放行判定"）：节点持有托管任务的租约，用真实的 `POST /v1/policy/check` 判定；
 * 判定不是自动放行时，照节点的做法把任务报为等授权，收件箱随之生成待批条目。
 */

let root: string | undefined
let hub: RunningHub | undefined
afterEach(async () => {
  await hub?.stop()
  hub = undefined
  if (root) rmSync(root, { recursive: true, force: true })
  root = undefined
})

const ISSUE = 'raindown role credential issue helper'
const HANDOFF = 'raindown task handoff t-1 --mode takeover --seen-claim c-1 --confirm-stopped'

test('只有通配 auto：签发与换手前后各两条请求都交给使用者，收件箱各一条；加精确规则 dev delivery.handoff 后换手自动放行，签发仍交给使用者、收件箱只再多一条', async () => {
  root = mkdtempSync(join(tmpdir(), 'raindown-policy-roles-'))
  const home = join(root, 'home')
  must(await initRaindownHome(home))
  mkdirSync(join(home, 'config', 'workspaces'), { recursive: true })
  writeFileSync(
    join(home, 'config', 'workspaces', 'xuanxue-saas.yaml'),
    'id: xuanxue-saas\nkind: product\nname: 测试\ndescription: 测试\nrepos: []\n',
  )
  const policies = (rules: unknown[]) =>
    writeFileSync(raindownPaths(home).policiesConfig, stringify(rules))
  policies([{ scope: '*', action: '*', level: 'auto' }])
  hub = must(
    await runHub({ home, port: 0, logger: { info() {}, warn() {} }, secrets: { watch: false } }),
  )
  writeFileSync(raindownPaths(home).hubConfig, `port: ${hub.port}\n`)
  const token = readFileSync(raindownPaths(home).hubToken, 'utf8').trim()
  const user = new HubClient({ home, actor: 'user', token })

  const tasks: string[] = []
  /** 一张 dev 执行配置的托管任务，由新节点领到租约后请求执行 `command`；不是自动放行就报为等授权。 */
  async function request(command: string): Promise<PolicyCheckData> {
    const n = tasks.length + 1
    const task = must(
      await user.createTask({
        goal: `策略判定 ${n}`,
        workspace: 'ws/xuanxue-saas',
        role: 'dev',
        executor: 'fake',
      }),
    ).task
    tasks.push(task.id)
    const nodeToken = must(await user.issueToken({ actor: `node:n${n}` })).secret
    const node = new HubClient({ home, actor: `node:n${n}`, token: nodeToken })
    must(
      await node.request('nodes-register', {
        node_id: `n${n}`,
        hostname: 'test',
        version: '0',
        capabilities: ['executor:fake'],
      }),
    )
    const lease = must(
      await node.request('leases-acquire', {
        node_id: `n${n}`,
        capabilities: ['executor:fake'],
        wait_s: 0,
      }),
    ).lease
    if (!lease || lease.task_id !== task.id) throw new Error('未领取到任务的租约')
    const decided = must(
      await node.request('policy-check', { task_id: task.id, tool: 'Bash', command }),
    )
    if (decided.level !== 'auto' && decided.level !== 'auto-report') {
      must(
        await node.request(
          'leases-renew',
          {
            lease_token: lease.lease_token,
            blocked: { reason: 'awaiting_approval', message: `策略判定为待批：${command}` },
          },
          lease.lease_id,
        ),
      )
    }
    return decided
  }
  type Item = { task_id?: string | null; reason?: string }
  /** 等收件箱里待批条目的数目稳定在 `n`（不多不少），返回它们对应的任务。 */
  async function awaiting(n: number): Promise<string[]> {
    let items: Item[] = []
    for (let i = 0; i < 100; i++) {
      items = (must(await user.request('inbox-list', {})).items as Item[]).filter(
        (it) => it.reason === 'awaiting_approval' && tasks.includes(it.task_id ?? ''),
      )
      if (items.length >= n) break
      await new Promise((r) => setTimeout(r, 20))
    }
    await new Promise((r) => setTimeout(r, 100))
    items = (must(await user.request('inbox-list', {})).items as Item[]).filter(
      (it) => it.reason === 'awaiting_approval' && tasks.includes(it.task_id ?? ''),
    )
    return items.map((it) => it.task_id as string).sort()
  }

  // 只有通配 auto：两条都交给使用者，各生成一条待批。
  const before = [await request(ISSUE), await request(HANDOFF)]
  expect(before.map((d) => d.level)).toEqual(['draft-approve', 'draft-approve'])
  expect(before.map((d) => d.actions.find((a) => a.guarded)?.action)).toEqual([
    'role.manage',
    'delivery.handoff',
  ])
  expect(await awaiting(2)).toEqual(tasks.slice(0, 2).sort())

  // 加精确规则后再各发一条：换手自动放行、任务照常运行；签发仍交给使用者，收件箱只多这一条。
  policies([
    { scope: '*', action: '*', level: 'auto' },
    { scope: 'dev', action: 'delivery.handoff', level: 'auto' },
  ])
  const after = [await request(ISSUE), await request(HANDOFF)]
  expect(after.map((d) => d.level)).toEqual(['draft-approve', 'auto'])
  expect(await awaiting(3)).toEqual(tasks.slice(0, 3).sort())
  expect(must(await user.showTask(tasks[3] as string)).task.status).toBe('running')
  // 两次判定只差换手这一处；四次判定都以 policy.decided 记进了账本。
  expect(after[0]?.actions).toEqual(before[0]?.actions as PolicyCheckData['actions'])
  for (const id of tasks) {
    const events = must(await user.showTask(id)).events
    expect(events.filter((e) => e.type === 'policy.decided')).toHaveLength(1)
  }
}, 30_000)
