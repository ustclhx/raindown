import { createHash } from 'node:crypto'
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { git, loadPrincipal, suggestionDigest, writeResearch } from '@raindown/core'
import { stringify } from 'yaml'
import { normHeaderOf } from '../../core/test/helpers.ts'
import { openLedger } from '../src/index.ts'
import type { KbApproveHubPoint } from '../src/suggestions/kb-diff.ts'
import { createSuggestionService, suggestionItemId } from '../src/suggestions/service.ts'
import { deliveryEnv, type Env, WS } from './delivery-fixtures.ts'

/**
 * 知识差异测试的共用夹具（add-reviewed-knowledge 第 6 节）。
 *
 * 角色（凭据编号）：curator（只开 kb_propose，能进 WS 与 ws/global，6）；both（两种建议能力都开，7）；
 * narrow（只开 kb_propose，只能进 WS，8）；fr（能读外部内容，开 kb_propose，能进 WS 与 ws/global，9）；
 * tasker（只开 task_propose，10）。夹具自带 helper（人带的助手，凭据 1）、bot2（没开能力，凭据 3）。
 */

export const CURATOR = 6
export const BOTH = 7
export const NARROW = 8
export const FR = 9
export const TASKER = 10
export const HELPER = 1
export const BOT2 = 3

export const GLOBAL = 'ws/global'
export const NORM = 'norms/report-how-verified'

const role = (name: string, workspaces: string[], can: string[], extra = {}) => ({
  name,
  kind: 'automated' as const,
  workspaces,
  can,
  claim_minutes: 60,
  ...extra,
})

export const KB_ROLES = {
  curator: { file: role('整理员', [WS, GLOBAL], ['kb_propose']), creds: [CURATOR] },
  both: { file: role('两样都能', [WS, GLOBAL], ['kb_propose', 'task_propose']), creds: [BOTH] },
  narrow: { file: role('只管一个项目', [WS], ['kb_propose']), creds: [NARROW] },
  fr: {
    file: role('外部读者', [WS, GLOBAL], ['kb_propose'], { reads_external: true }),
    creds: [FR],
  },
  tasker: { file: role('只提任务', [WS], ['task_propose']), creds: [TASKER] },
}

/** 一个带中断替身的环境：`crash.at` 设成某个点时，批准走到那里就抛错（模拟停机）。 */
export type KbEnvOptions = Pick<NonNullable<Parameters<typeof deliveryEnv>[0]>, 'clock' | 'service'>
export async function kbEnv(opts: KbEnvOptions = {}) {
  const crash: {
    at: KbApproveHubPoint | null
    checked?: () => void
    stopping?: boolean
    /** 走到这一点时先做别的事（与写入同时发生的操作）。 */
    on?: (p: KbApproveHubPoint) => Promise<unknown> | undefined
  } = { at: null }
  const e = await deliveryEnv({
    roles: true,
    ...(opts.clock ? { clock: opts.clock } : {}),
    ...(opts.service ? { service: opts.service } : {}),
    extraRoles: KB_ROLES,
    suggestionDeps: {
      ...(opts.clock ? { now: () => new Date(opts.clock?.peek() ?? 0) } : {}),
      stopping: () => {
        crash.checked?.()
        return crash.stopping === true
      },
      interrupt: async (p) => {
        await crash.on?.(p)
        if (crash.at === p) throw new Error(`停在 ${p}`)
      },
    },
  })
  return Object.assign(e, { crash })
}
export type KbEnv = Awaited<ReturnType<typeof kbEnv>>

/** 头部 + 正文拼成一个 Markdown 文件。 */
export const doc = (header: Record<string, unknown>, body = '正文\n') =>
  `---\n${stringify(header)}---\n${body}`

/** 一条规范（全局）的全文。 */
export const normDoc = (version: number, body = '正文\n', over: Record<string, unknown> = {}) =>
  doc(normHeaderOf({ title: '报告怎么核实', summary: '报告写明怎么核实', version, ...over }), body)

export const brainOf = (e: Pick<Env, 'home'>) => join(e.home, 'brain')

const GIT_ID = ['-c', 'user.name=test', '-c', 'user.email=test@example.invalid']

/** 本人在 brain 里手工提交（全部改动，或只提交给出的路径）。 */
export async function commitBrain(
  e: Pick<Env, 'home'>,
  message = '本人手改',
  paths: string[] = [],
) {
  const dir = brainOf(e)
  const add = await git(dir, ['add', '-A', '--', ...(paths.length ? paths : ['.'])])
  if (add.code !== 0) throw new Error('git add 失败')
  const c = await git(dir, [
    ...GIT_ID,
    'commit',
    '-qm',
    message,
    ...(paths.length ? ['--', ...paths] : []),
  ])
  if (c.code !== 0) throw new Error('git commit 失败')
}

export const head = async (e: Env) => (await git(brainOf(e), ['rev-parse', 'HEAD'])).stdout.trim()
export const commits = async (e: Env) =>
  Number((await git(brainOf(e), ['rev-list', '--count', 'HEAD'])).stdout.trim())
/** 本人直接在磁盘上写 brain 里的一个文件（不经写入口）。 */
export function put(e: Env, path: string, text: string): void {
  const abs = join(brainOf(e), path)
  mkdirSync(dirname(abs), { recursive: true })
  writeFileSync(abs, text)
}
export const readBrain = (e: Env, path: string) => readFileSync(join(brainOf(e), path), 'utf8')

/** 写一条外部调研（本人经写入函数，标识固定）。 */
export async function research(
  e: Env,
  hex: string,
  workspace = WS,
  sources = ['https://example.com/pricing'],
): Promise<string> {
  const w = await writeResearch(
    e.home,
    {
      workspace,
      title: `竞品调研 ${hex}`,
      summary: '竞品定价',
      body: '正文\n',
      sources,
    },
    { writer: { kind: 'user' }, random: () => hex },
  )
  if (!w.ok) throw new Error(w.error.code)
  return w.data.id
}

/** 直接写好 `count` 条外部调研，一次提交：只要"库里有这么多条"时用，不逐条走写入函数。 */
export async function researches(e: Env, count: number): Promise<string[]> {
  const ids = Array.from(
    { length: count },
    (_, i) => `research/${WS.replace('ws/', '')}/r-0123456789${(0xa0 + i).toString(16)}`,
  )
  for (const id of ids)
    put(
      e,
      `${id}.md`,
      doc({
        title: `竞品调研 ${id.slice(-12)}`,
        summary: '竞品定价',
        workspace: WS,
        sources: ['https://example.com/pricing'],
        written_by: 'user',
        written_at: '2026-12-01T09:00:00+08:00',
        expires_on: '2099-12-31',
      }),
    )
  await commitBrain(e, '补齐外部调研')
  return ids
}

export const kbBody = (path: string, after: string, over: Record<string, unknown> = {}) => ({
  kind: 'kb_diff',
  kb_diff: { path, after },
  why: '把核实方式写清楚',
  ...over,
})

export const proposeKb = (
  e: Env,
  n: number,
  path: string,
  after: string,
  over: Record<string, unknown> = {},
) => e.roleCall(n, 'POST', '/v1/suggestions', kbBody(path, after, over))

export async function proposedKb(
  e: Env,
  n: number,
  path: string,
  after: string,
  over: Record<string, unknown> = {},
): Promise<string> {
  const r = await proposeKb(e, n, path, after, over)
  if (r.status !== 201) throw new Error(`${r.status} ${r.body.error?.code}`)
  return r.body.data.suggestion.id as string
}

/** 本人看详情里的 kb_review。 */
export async function review(e: Env, id: string) {
  const r = await e.call('GET', `/v1/suggestions/${id}`)
  if (r.status !== 200) throw new Error(`${r.status} ${r.body.error?.code}`)
  return r.body.data.kb_review as {
    state: string
    current: string | null
    diff: string
    fingerprint?: string
    research: string[]
  }
}

export async function fingerprintKb(e: Env, id: string): Promise<string> {
  const fp = (await review(e, id)).fingerprint
  if (typeof fp !== 'string') throw new Error('详情里没有指纹')
  return fp
}

export const approveKb = (
  e: Env,
  id: string,
  body: Record<string, unknown>,
  headers: Record<string, string> = {},
) => e.call('POST', `/v1/suggestions/${id}/approve`, body, headers)

export const rejectKb = (e: Env, id: string) =>
  e.call('POST', `/v1/suggestions/${id}/reject`, { reason: '不改' })

/** 一个文件在 brain 的提交、暂存区、工作区里的样子（六样核对的前三样）。 */
export async function brainState(e: Env) {
  const dir = brainOf(e)
  const staged = (await git(dir, ['diff', '--cached', '--name-only'])).stdout
    .split('\n')
    .filter(Boolean)
    .sort()
  const dirty = (await git(dir, ['status', '--porcelain', '--untracked-files=all'])).stdout
    .split('\n')
    .filter(Boolean)
    .map((l) => l.slice(3))
    .sort()
  return { commits: await commits(e), staged, dirty }
}

/** 工作区 `log.md` 里这条建议的批准行数。 */
export const approveLines = (e: Env, id: string) =>
  readBrain(e, 'log.md')
    .split('\n')
    .filter((l) => l.includes(` approve user ${id} `)).length

/** 账本与提醒：建议状态、`suggestion.approved` 条数、收件箱条目状态。 */
export function ledgerState(store: Env['store'], id: string) {
  const approved = store
    .eventsAfter(0, {}, 100_000)
    .filter((ev) => ev.type === 'suggestion.approved' && (ev.payload as { id: string }).id === id)
  return {
    state: store.getSuggestion(id)?.state,
    approved: approved.length,
    inbox: store.getInboxItem(suggestionItemId(id))?.state,
  }
}

/** 重启：关掉原来的账本连接，重新打开同一个账本文件，建一个没有中断替身的建议服务。 */
export async function restart(e: KbEnv, closers: (() => void)[]) {
  e.store.close()
  const store = await openLedger(e.ledgerPath, { redact: e.redactor.redact })
  closers.push(() => store.close())
  const service = createSuggestionService({
    ledger: store,
    home: e.home,
    delivery: e.delivery,
    principals: (id: string) => loadPrincipal(e.home, id),
    registeredSecrets: e.registeredSecrets,
  })
  return { store, service }
}

/**
 * 库里的头部读不出、角色又对它提了修改：现在提不了，升级前的账本里可能有，照那时的写法（归全局）放一条进去再批准。
 */
export async function approveBroken(e: KbEnv, path: string, broken: string, after: string) {
  const like = e.store.getSuggestion(await proposedKb(e, CURATOR, path, after))?.payload
  if (like?.kind !== 'kb_diff') throw new Error('没有提成')
  put(e, `${path}.md`, broken)
  await commitBrain(e)
  const { id: _, digest: __, lane, provenance: ___, ...rest } = like
  const base = createHash('sha256').update(broken).digest('hex')
  const content = { ...rest, workspace: GLOBAL, kb_diff: { ...rest.kb_diff, base } }
  const id = 'sg-0000000000aa'
  const payload = { ...content, id, lane, digest: suggestionDigest(content) }
  const added = e.store.append(
    { type: 'suggestion.created', workspace: GLOBAL, payload },
    { actor: 'role:curator' },
  )
  if (!added.ok) throw new Error(added.error.message)
  const r = await approveKb(e, id, { fingerprint: await fingerprintKb(e, id) })
  if (r.status !== 200) throw new Error(JSON.stringify(r.body))
  return id
}
