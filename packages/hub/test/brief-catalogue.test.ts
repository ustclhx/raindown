import { afterEach, expect, test } from 'bun:test'
import { chmodSync } from 'node:fs'
import { join } from 'node:path'
import {
  internalHeaderOf,
  normHeaderOf,
  skillHeaderOf,
  writeKbFile,
  writeText,
} from '../../core/test/helpers.ts'
import { deliveryEnv, type Env, OTHER_WS, WS } from './delivery-fixtures.ts'
import { commitBrain, doc, proposedKb } from './kb-diff-fixtures.ts'
import { writePrincipal } from './roles-fixtures.ts'

/**
 * 任务说明里的知识目录（add-knowledge-finding 3.1）：真实知识库、角色凭据，领取与读说明都从接口走。
 * bot2 只能进 WS；both 能进 WS、OTHER_WS 与全局。
 */
const BOT2 = 3
const BOTH = 7

const envs: Env[] = []
afterEach(() => {
  for (const e of envs.splice(0)) e.cleanup()
})

async function setup(afterPrincipalRead?: () => Promise<void>) {
  const e = await deliveryEnv({
    roles: true,
    ...(afterPrincipalRead ? { afterPrincipalRead } : {}),
    extraRoles: {
      both: {
        file: {
          name: '都能进',
          kind: 'automated',
          workspaces: [WS, OTHER_WS, 'ws/global'],
          can: ['kb_propose'],
          claim_minutes: 60,
        },
        creds: [BOTH],
      },
    },
  })
  envs.push(e)
  const note = (id: string, title: string, over: Record<string, unknown> = {}) =>
    writeKbFile(e.home, `internal/${id}.md`, internalHeaderOf('note', { title, ...over }))
  note('refund', '退款规则', { workspace: WS })
  note('renew', '域名续费流程', { workspace: WS })
  writeKbFile(
    e.home,
    'skills/deploy/SKILL.md',
    skillHeaderOf('deploy', { metadata: { workspace: WS } }),
  )
  note('refund-old', '旧的退款规则', { workspace: WS, superseded_by: 'internal/refund' })
  note('other-1', '别的项目甲', { workspace: OTHER_WS })
  note('other-2', '别的项目乙', { workspace: OTHER_WS })
  note('everywhere', '全局的习惯')
  writeKbFile(
    e.home,
    'internal/dropped.md',
    internalHeaderOf('decision', { title: '驳回的决策', workspace: WS, status: 'rejected' }),
  )
  writeKbFile(e.home, 'norms/check.md', normHeaderOf({ workspace: WS }))
  writeText(join(e.home, 'brain/research/product-app/r-0123456789ab.md'), '外部调研\n')
  writeText(join(e.home, 'brain/journal/2026-12-01.md'), '# 2026-12-01\n')
  return e
}

/** 领取与读说明各要一次目录，两次必须一样。 */
async function knowledgeOf(e: Env, cred: number, assignee: string) {
  const task = await e.create({ goal: '整理退款说明', workspace: WS, assignee })
  const claimed = await e.roleCall(cred, 'POST', `/v1/tasks/${task.id}/claim`, {})
  const shown = await e.roleCall(cred, 'GET', `/v1/tasks/${task.id}`)
  expect(claimed.status).toBe(200)
  const brief = claimed.body.data.brief
  expect(shown.body.data.knowledge).toEqual(brief.knowledge)
  return brief
}
const idsOf = (text: string) =>
  text
    .split('\n')
    .filter((line) => !line.startsWith('ws/'))
    .map((line) => line.split(' ')[0])

test('领任务就知道库里有什么：恰好是本项目现行的内部知识与技能，仍说不用再读', async () => {
  const e = await setup()
  const brief = await knowledgeOf(e, BOT2, 'bot2')
  expect(idsOf(brief.knowledge.text)).toEqual([
    'internal/refund',
    'internal/renew',
    'skills/deploy',
  ])
  expect(brief.knowledge.text).toContain('internal/renew 域名续费流程')
  expect(brief.knowledge.text).toContain('skills/deploy deploy 技能：什么时候用')
  expect(brief.knowledge.omitted).toBe(0)
  expect(brief.more).toContain('不用再读')
}, 30_000)

test('能进别的项目的角色也只看这张任务的项目加全局', async () => {
  const e = await setup()
  const { knowledge } = await knowledgeOf(e, BOTH, 'both')
  expect(idsOf(knowledge.text)).toEqual([
    'internal/everywhere',
    'internal/refund',
    'internal/renew',
    'skills/deploy',
  ])
}, 30_000)

test('现算：领取之后新写的条目，再读说明就有；知识库读不出来时照样能领', async () => {
  const e = await setup()
  const task = await e.create({ goal: '整理退款说明', workspace: WS, assignee: 'bot2' })
  await e.roleCall(BOT2, 'POST', `/v1/tasks/${task.id}/claim`, {})
  writeKbFile(
    e.home,
    'internal/fresh.md',
    internalHeaderOf('note', { title: '刚写的', workspace: WS }),
  )
  const shown = await e.roleCall(BOT2, 'GET', `/v1/tasks/${task.id}`)
  expect(shown.body.data.knowledge.text).toContain('internal/fresh 刚写的')

  const next = await e.create({ goal: '再整理一次', workspace: WS, assignee: 'bot2' })
  chmodSync(join(e.home, 'brain/internal/fresh.md'), 0o000)
  const claimed = await e.roleCall(BOT2, 'POST', `/v1/tasks/${next.id}/claim`, {})
  expect(claimed.status).toBe(200)
  expect(claimed.body.data.brief.goal).toBe('再整理一次')
  expect(claimed.body.data.brief).not.toHaveProperty('knowledge')
}, 30_000)

test('读的过程中撤了项目：任务说明、领取、自己提的知识修改都不给按旧权限取到的内容', async () => {
  /** 再读几次角色文件之后撤掉这个项目；null 是不撤。 */
  let left: number | null = null
  const file = (workspaces: string[]) => ({
    name: '都能进',
    kind: 'automated' as const,
    workspaces,
    can: ['kb_propose'],
    claim_minutes: 60,
  })
  const e = await setup(async () => {
    if (left !== null && --left === 0) writePrincipal(e.home, 'both', file([OTHER_WS]))
  })
  await commitBrain(e)
  const task = await e.create({ goal: '整理退款说明', workspace: WS, assignee: 'both' })
  const suggestion = await proposedKb(
    e,
    BOTH,
    'internal/tips',
    doc(internalHeaderOf('note', { title: '小窍门', workspace: WS, sources: ['internal/refund'] })),
  )
  /** 认证读角色文件 `reads` 次之后撤权，再还原。 */
  const during = async (reads: number, method: 'GET' | 'POST', path: string) => {
    left = reads
    const r = await e.roleCall(BOTH, method, path, method === 'POST' ? {} : undefined)
    expect(left).toBeLessThanOrEqual(0)
    left = null
    writePrincipal(e.home, 'both', file([WS, OTHER_WS, 'ws/global']))
    return r
  }
  for (const path of [`/v1/tasks/${task.id}`, `/v1/suggestions/${suggestion}`]) {
    const shown = await during(1, 'GET', path)
    expect([path, shown.status, shown.body.error.code]).toEqual([path, 403, 'role_unavailable'])
    expect(shown.text).not.toContain('退款')
    // 对照：不撤时读得到。
    expect((await e.roleCall(BOTH, 'GET', path)).status).toBe(200)
  }
  // 领取读三次：认证、读完请求体、说明生成之后。写成之后才撤的（第三次）：返回之前再核一次，只给错误，不带任务和领取编号。
  const claimed = await during(3, 'POST', `/v1/tasks/${task.id}/claim`)
  expect([claimed.status, claimed.body.error?.code]).toEqual([403, 'role_unavailable'])
  const claimId = e.store.activeClaim(task.id)?.claim_id as string
  expect(claimId).toMatch(/^c-/)
  for (const hidden of [task.id, claimId]) expect(claimed.text).not.toContain(hidden)
  expect(claimed.text).not.toContain('退款')
}, 30_000)
