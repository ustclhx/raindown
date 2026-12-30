import { execFileSync } from 'node:child_process'
import { mkdirSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { checkDeliverableSpec, deliverableVersion, type TaskView } from '@raindown/core'
import { parse } from 'yaml'
import { unreadPages } from '../src/ledger/page-reads.ts'
import type { LedgerStore } from '../src/ledger/store.ts'
import { generateTaskId } from '../src/ledger/tasks.ts'
import { NO_NORMS } from './ledger-helpers.ts'

function commit(home: string, what: string): void {
  const git = (...args: string[]) =>
    execFileSync('git', ['-C', join(home, 'brain'), ...args], { stdio: 'pipe' })
  git('add', '-A')
  const as = ['-c', 'user.name=t', '-c', 'user.email=t@example.com', '-c', 'commit.gpgsign=false']
  git(...as, 'commit', '-qm', what, '--no-verify')
}

/** 一条很久没核实的计划：定时找知识线索的规则到点会为它建一张任务，每条只派一次。 */
export function staleNote(home: string, name: string, workspace: string): void {
  const header = {
    ...{ type: 'plan', title: name, summary: '旧的', verified_on: '2020-01-01' },
    ...{ sources: ['https://example.com/a'], workspace },
  }
  const dir = join(home, 'brain', 'internal')
  mkdirSync(dir, { recursive: true })
  writeFileSync(join(dir, `${name}.md`), `---\n${JSON.stringify(header)}\n---\n正文\n`)
  commit(home, name)
}

/** 升级前按数据目录里的自定义约定开的任务：直接写进账本，那时固定的副本原样在里面。 */
export function oldSpecTask(
  store: Pick<LedgerStore, 'append' | 'getTask'>,
  name: string,
  spec: string,
  workspace: string,
  contract: { goal?: string; context?: string[] } = {},
): TaskView {
  const checked = checkDeliverableSpec(parse(spec), { registeredSecrets: (t) => t })
  if (!checked.ok) throw new Error(JSON.stringify(checked.problems))
  const id = generateTaskId(Date.now())
  const r = store.append(
    {
      type: 'task.created',
      task_id: id,
      workspace,
      payload: {
        contract: {
          ...{ kind: 'delivery', goal: '升级前建的', workspace, owner: 'user' },
          ...{ deliverable: name, owner_sign_off: false },
          ...contract,
        },
        mandate: { created_by: 'user', origin: 'user', policy_version: '0'.repeat(12) },
        deliverable: { name, version: deliverableVersion(checked.spec), spec: checked.spec },
        knowledge: NO_NORMS,
      } as never,
    },
    { actor: 'user' },
  )
  if (!r.ok) throw new Error(r.error.message)
  return store.getTask(id) as TaskView
}

/**
 * 测试里要一份自带约定以外的要求时用：按交付约定的写法给出字段和检查，存成项目里的一页做法并提交，
 * 建任务时写 `playbook: 名字`。约定名和页名相同。直接提交，不经写入口，页写坏了也存得下。
 */
export function specPage(
  { home, workspace }: { home: string; workspace: string },
  name: string,
  spec: string,
): void {
  const { title, description, fields, checks, acts } = parse(spec) as {
    title?: string
    acts?: string[]
    description?: string
    fields: Record<string, unknown>[]
    checks: { checker: string; params?: { fields?: string[]; source?: string } }[]
  }
  const required = checks.flatMap((c) => c.params?.fields ?? [])
  const run = {
    kind: name,
    ...(acts === undefined ? {} : { acts }),
    gives: fields.map((f) => ({
      ...(f.type === 'text' ? { max_length: 2000 } : {}),
      ...f,
      ...(required.includes(f.name as string) ? { required: true } : {}),
    })),
    checks: checks.flatMap((c): unknown[] =>
      c.checker === 'required_fields'
        ? []
        : c.checker === 'hub_probe'
          ? [{ hub_probe: c.params?.source }]
          : [c.checker],
    ),
  }
  const dir = join(home, 'brain', 'skills', name)
  mkdirSync(dir, { recursive: true })
  const header = { name, description: description ?? title ?? name, metadata: { workspace } }
  writeFileSync(
    join(dir, 'SKILL.md'),
    `---\n${JSON.stringify(header)}\n---\n照着做。\n\n\`\`\`yaml raindown-run\n${JSON.stringify(run, null, 1)}\n\`\`\`\n`,
  )
  commit(home, name)
}

/** 领走以后把要先读的页都算作读过：角色没读就交不了，而多数测试看的不是这一步。 */
export function readPages(
  store: Pick<LedgerStore, 'append' | 'taskEvents'>,
  id: string,
  at?: number,
): void {
  const events = store.taskEvents(id)
  const claimed = events.filter((e) => e.type === 'task.claimed' || e.type === 'task.reclaimed')
  const claim_id = claimed.at(-1)?.payload.claim_id
  const workspace = events[0]?.workspace
  if (claim_id === undefined || workspace === undefined) throw new Error('还没有人领取')
  for (const { id: page, version, content } of unreadPages(events, claim_id)) {
    const r = store.append(
      {
        type: 'task.page_read',
        task_id: id,
        workspace,
        payload: { claim_id, id: page, version, content },
      },
      { actor: 'hub', ...(at === undefined ? {} : { at }) },
    )
    if (!r.ok) throw new Error(r.error.message)
  }
}
