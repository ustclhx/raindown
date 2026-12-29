import { git, raindownPaths, writeKnowledge } from '@raindown/core'
import { roleSecret } from './roles-fixtures.ts'
import {
  type Json,
  startWakeHub,
  type WakeHub,
  type WakeRoleSpec,
  WS,
} from './wake-hub-fixtures.ts'

/**
 * 做法页的测试夹具（add-playbook-pages 第 1 组）：真实的中枢、临时数据目录、临时端口。
 *
 * aa、bb 能进 ws/demo 与全局；near 只能进 ws/demo，看得到任务、读不到全局的页；far 只能进 ws/demo-other。
 */

export const [AA, BB, NEAR, FAR, ENTRY] = [2, 3, 4, 5, 6] as const
const BOTH = [WS, 'ws/global']
export const PEOPLE: Record<string, WakeRoleSpec> = {
  aa: { id: 'aa', n: AA, workspaces: BOTH, can: ['kb_propose'] },
  bb: { id: 'bb', n: BB, workspaces: BOTH },
  near: { id: 'near', n: NEAR, workspaces: [WS] },
  far: { id: 'far', n: FAR, workspaces: ['ws/demo-other'] },
  entry: { id: 'entry', n: ENTRY, workspaces: BOTH, can: ['task_create'] },
}

export const BOOK = 'skills/weekly-report'
export const TERMS = 'internal/report-terms'

const yaml = (header: Record<string, unknown>) =>
  Object.entries(header)
    .map(([k, v]) => `${k}: ${JSON.stringify(v)}\n`)
    .join('')

/** 一页笔记的全文。 */
export const noteText = (body: string, over: Record<string, unknown> = {}) =>
  `---\n${yaml({
    type: 'note',
    title: '周报用词',
    summary: '周报里几个词怎么算',
    verified_on: '2026-12-01',
    sources: ['https://example.com/terms'],
    ...over,
  })}---\n${body}\n`

const GIVES = [
  '{ name: report, label: 周报正文, type: text, max_length: 2000, required: true }',
  '{ name: links, label: 相关链接, type: evidence }',
]
export const RISK = '{ name: risk, label: 风险, type: text, max_length: 200, required: true }'

/** 一页做法的全文；`gives` 是另外要交的几项。 */
export const bookText = (
  o: {
    gives?: string[]
    reads?: string[]
    extra?: string[]
    workspace?: string
    name?: string
  } = {},
) =>
  [
    '---',
    yaml({
      name: o.name ?? 'weekly-report',
      description: '写一份周报',
      ...(o.workspace === undefined ? {} : { metadata: { workspace: o.workspace } }),
    }).trimEnd(),
    '---',
    '先看上周的，再写这周的。',
    '',
    '```yaml raindown-run',
    'kind: weekly-report',
    'gives:',
    ...[...GIVES, ...(o.gives ?? [])].map((g) => `  - ${g}`),
    `reads: [${(o.reads ?? [TERMS]).join(', ')}]`,
    ...(o.extra ?? []),
    '```',
    '',
  ].join('\n')

export async function save(home: string, id: string, content: string | null) {
  const r = await writeKnowledge(home, { id, content }, { actor: 'user' })
  if (!r.ok) throw new Error(`没存成 ${id}：${r.error.message}`)
  return r.data
}

/** 不经写入口，直接改文件再提交。 */
export async function commitAll(home: string) {
  const dir = raindownPaths(home).brain
  await git(dir, ['add', '-A'])
  const as = ['-c', 'user.name=test', '-c', 'user.email=test@example.invalid']
  const done = await git(dir, [...as, '-c', 'commit.gpgsign=false', 'commit', '-qm', 'x'])
  if (done.code !== 0) throw new Error(done.stderr)
}

/** 起一个中枢，库里有一页做法和它的一页必读页。 */
export async function playbookHub(
  roots: string[],
  o: { extra?: WakeRoleSpec[]; hub?: Parameters<typeof startWakeHub>[2] } = {},
) {
  const h = await startWakeHub(roots, [...Object.values(PEOPLE), ...(o.extra ?? [])], o.hub)
  await save(h.home, TERMS, noteText('活跃：七天内登录过'))
  await save(h.home, BOOK, bookText())
  return bench(h)
}
export type Bench = ReturnType<typeof bench>

function bench(h: WakeHub) {
  const as = (n: number, method: string, path: string, body?: unknown) =>
    h.call(method, path, roleSecret(n), body)
  const user = (method: string, path: string, body?: unknown) =>
    h.call(method, path, h.userToken, body)
  const must = (r: { status: number; body: Json }) => {
    if (r.body?.ok !== true) throw new Error(`${r.status} ${JSON.stringify(r.body)}`)
    return r.body.data
  }
  let keys = 0
  return {
    h,
    home: h.home,
    as,
    user,
    must,
    create: (body: Record<string, unknown> = {}) =>
      user('POST', '/v1/delivery-tasks', {
        goal: '写本周周报',
        workspace: WS,
        playbook: 'weekly-report',
        ...body,
      }),
    async open(body: Record<string, unknown> = {}): Promise<string> {
      return must(await this.create(body)).task.id
    },
    async claim(n: number, id: string): Promise<{ claim_id: string; brief: Json }> {
      const got = must(await as(n, 'POST', `/v1/tasks/${id}/claim`, {}))
      return { claim_id: got.claim.claim_id, brief: got.brief }
    },
    read: (n: number, id: string, task?: string) =>
      as(n, 'POST', '/v1/kb/get', { id, ...(task === undefined ? {} : { task }) }),
    async readAll(n: number, task: string, pages: string[] = [BOOK, TERMS]) {
      for (const id of pages) must(await this.read(n, id, task))
    },
    submit: (n: number, id: string, claim_id: string, fields: Record<string, unknown> = {}) =>
      as(n, 'POST', `/v1/tasks/${id}/report`, {
        claim_id,
        status: 'ready',
        summary: '写好了',
        fields: { report: '本周上线了两项', ...fields },
        idempotency_key: `k-${++keys}`,
      }),
    report: (n: number, id: string, body: Record<string, unknown>) =>
      as(n, 'POST', `/v1/tasks/${id}/report`, body),
    status: async (id: string): Promise<string> =>
      must(await user('GET', `/v1/tasks/${id}`)).task.status,
    reads: async (id: string) =>
      (await h.events()).filter((e) => e.type === 'task.page_read' && e.task_id === id),
  }
}
