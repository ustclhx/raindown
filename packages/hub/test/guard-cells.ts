import type { EndpointName } from '@raindown/core'
import { askedSeq } from './asked-seq.ts'
import {
  type CallerName,
  GUARD_PROBE_DELIVERABLE,
  GUARD_PROBE_SOURCE,
  GUARD_WAKE_ROLE,
  type GuardHub,
} from './guard-harness.ts'

/**
 * 守卫表里每个接口的一次请求。会改动状态的接口每格各建一张新任务，互不影响：
 * 本人那格按正常流程准备好（领取、交结果单、卡住、失败），所以本人得到成功；其他身份请求同样准备好的任务。
 */
export interface CellRequest {
  path: string
  method?: string
  body?: unknown
  /** 额外的请求头（网络入口要双 Accept）。 */
  headers?: Record<string, string>
}

/** 网络入口那两行用的请求：合法的 tools/list 与双 Accept（add-bot-access D3）。 */
export const MCP_LIST_ID = 'guard-list-1'
export const MCP_ACCEPT = { Accept: 'application/json, text/event-stream' }

type Prepare = (h: GuardHub, caller: CallerName, shared: Shared) => Promise<CellRequest>

export interface Shared {
  /** ws/demo 的交付任务（角色看得到），已交一份结果单。 */
  visible: string
  /** 它的 task.created 的序号。 */
  visibleSeq: number
}

const post = (path: string, body: unknown = {}): CellRequest => ({ path, method: 'POST', body })

/** 看建议、被拒的批准与驳回共用一条（每角色每项目最多 20 条待批，D13）。 */
const sharedSuggestion = new WeakMap<GuardHub, Promise<string>>()
const oneSuggestion = (h: GuardHub) => {
  const hit = sharedSuggestion.get(h) ?? h.suggested()
  sharedSuggestion.set(h, hit)
  return hit
}

/** 本人取一次详情拿到的指纹（批准用）。 */
async function fingerprintOf(h: GuardHub, id: string): Promise<string> {
  const r = await h.user(`/v1/suggestions/${id}`)
  const fp = r.body?.data?.candidate?.fingerprint
  if (typeof fp !== 'string') throw new Error(`${r.status} ${r.text}`)
  return fp
}

export const CELL_REQUESTS: Record<EndpointName, Prepare> = {
  'session-binding': async () => ({ path: '/v1/binding' }),
  // 角色那格由角色自己领取再上报（add-role-claims 第 5 节放行），其他格是本人的领取。
  'tasks-report': async (h, caller) => {
    const id = await h.newDelivery()
    const claim = caller === 'role' ? await h.roleClaim(id) : await h.claim(id)
    return post(`/v1/tasks/${id}/report`, {
      claim_id: claim,
      status: 'ready',
      summary: '整理好了',
      fields: { output: '周报正文' },
    })
  },
  'inbox-list': async () => ({ path: '/v1/inbox' }),
  'inbox-act': async () => post('/v1/inbox/i-none/act', { action: 'dismiss' }),
  'policy-check': async () => post('/v1/policy/check'),
  health: async () => ({ path: '/v1/health' }),
  'hub-status': async () => ({ path: '/v1/hub/status' }),
  'hub-rebuild': async () => post('/v1/hub/rebuild'),
  'hub-tokens-issue': async () => post('/v1/hub/tokens'),
  'hub-tokens-list': async () => ({ path: '/v1/hub/tokens' }),
  'hub-tokens-revoke': async () => post('/v1/hub/tokens/tok_ffffffffffff/revoke'),
  'workspaces-create': async (_h, caller) =>
    post('/v1/workspaces', {
      id: `new-${caller}-${Math.random().toString(36).slice(2, 8)}`,
      name: '新项目',
      description: '守卫表用',
      kind: 'function',
    }),
  'roles-list': async () => ({ path: '/v1/roles' }),
  'roles-show': async () => ({ path: '/v1/roles/bot' }),
  'roles-add': async () => post('/v1/roles'),
  'roles-edit': async () => post('/v1/roles/ghost'),
  'roles-remove': async () => post('/v1/roles/ghost/remove'),
  'bot-progress': async () => ({ path: '/v1/bot-progress' }),
  'bots-list': async () => ({ path: '/v1/bots' }),
  'bots-show': async () => ({ path: '/v1/bots/ghost' }),
  'bots-add': async () => post('/v1/bots'),
  'bots-edit': async () => post('/v1/bots/ghost'),
  'bots-lists-try': async () => post('/v1/bots/lists/try'),
  'bots-remove': async () => post('/v1/bots/ghost/remove'),
  'bots-sync': async () => post('/v1/bots/ghost/sync'),
  'bots-versions': async () => ({ path: '/v1/bots/ghost/versions' }),
  'bots-version-show': async () => ({ path: '/v1/bots/ghost/versions/latest' }),
  'bots-export': async () => post('/v1/bots/ghost/export'),
  'bots-restore-plan': async () => ({ path: '/v1/bots/ghost/versions/latest/restore' }),
  'bots-restore': async () => post('/v1/bots/ghost/restore'),
  'bots-check-answers': async () => post('/v1/bots/ghost/check-answers'),
  'role-credentials-issue': async () => post('/v1/roles/ghost/credentials'),
  'role-credentials-revoke': async () => post('/v1/role-credentials/tok_ffffffffffff/revoke'),
  'role-trials-create': async () => post('/v1/roles/ghost/trials'),
  'role-trials-show': async () => ({ path: '/v1/roles/ghost/trials/tr-000000000000' }),
  'role-wake-test': async () => post(`/v1/roles/${GUARD_WAKE_ROLE}/wake-test`),
  'sources-probe': async () => post(`/v1/sources/${GUARD_PROBE_SOURCE}/probe`),
  'ui-login-code': async () => post('/v1/ui/login-code'),
  'telegram-link-code': async () => post('/v1/telegram/link-code'),
  'telegram-unlink': async () => post('/v1/telegram/unlink'),
  'tasks-create': async () => post('/v1/tasks'),
  'delivery-tasks-create': async () =>
    post('/v1/delivery-tasks', { goal: '整理周报', workspace: 'ws/demo' }),
  'tasks-list': async () => ({ path: '/v1/tasks' }),
  'tasks-show': async (_h, _c, s) => ({ path: `/v1/tasks/${s.visible}` }),
  'events-get': async (_h, _c, s) => ({ path: `/v1/events/${s.visibleSeq}` }),
  'kb-search': async () => post('/v1/kb/search', { query: '周报' }),
  'kb-get': async () => post('/v1/kb/get', { id: 'internal/none' }),
  'kb-query': async () => post('/v1/kb/query', { filters: [] }),
  'kb-research-write': async () =>
    post('/v1/kb/research', {
      workspace: 'ws/demo',
      title: '守卫调研',
      summary: '守卫表这一格写的外部调研',
      body: '正文\n',
      sources: ['https://example.com/guard'],
    }),
  'tasks-cancel': async (h) => post(`/v1/tasks/${await h.newDelivery()}/cancel`),
  'tasks-unsubscribe': async (_h, _c, s) => post(`/v1/tasks/${s.visible}/unsubscribe`),
  'tasks-retry': async (h) => {
    const id = await h.newDelivery()
    const claim = await h.claim(id)
    await h.user(`/v1/tasks/${id}/report`, {
      claim_id: claim,
      status: 'failed',
      summary: '做不了',
      reason: '缺材料',
    })
    return post(`/v1/tasks/${id}/retry`)
  },
  'tasks-reply': async (h) => {
    const id = await h.newDelivery()
    const claim = await h.claim(id)
    await h.user(`/v1/tasks/${id}/report`, {
      claim_id: claim,
      status: 'question',
      summary: '需要选定标题',
      question: '标题用哪个？',
      options: [
        { label: 'A', description: '简短标题' },
        { label: 'B', description: '详细标题' },
      ],
      recommended: 'A',
    })
    const { events } = (await h.user(`/v1/tasks/${id}`)).body.data
    return post(`/v1/tasks/${id}/reply`, {
      block_seq: askedSeq(events),
      kind: 'text',
      text: '用 A',
    })
  },
  'tasks-claim': async (h) => post(`/v1/tasks/${await h.newDelivery()}/claim`),
  // 本人那格：自己领取后接管（上一位是本人，不需要停手确认）。
  'tasks-handoff': async (h) => {
    const id = await h.newDelivery()
    const claim = await h.claim(id)
    return post(`/v1/tasks/${id}/handoff`, { mode: 'takeover', seen_claim_id: claim })
  },
  'tasks-accept': async (h) => {
    const s = await h.submitted()
    return post(`/v1/tasks/${s.id}/accept`, { submission_id: s.submission })
  },
  'task-evidence-recheck': async (h) => {
    const s = await h.submitted(undefined, GUARD_PROBE_DELIVERABLE)
    // 第 1 次取证在后台写完成：等它写完，被拒的格子才能断言账本序号不变。
    await h.evidenceIdle()
    return post(`/v1/tasks/${s.id}/evidence`)
  },
  'tasks-return': async (h) => {
    const s = await h.submitted()
    return post(`/v1/tasks/${s.id}/return`, { submission_id: s.submission, reason: '再改改' })
  },
  events: async () => ({ path: '/v1/events?after=0' }),
  'nodes-register': async () =>
    post('/v1/nodes', {
      node_id: 'n-guard',
      hostname: 'h',
      version: '0',
      capabilities: ['executor:none'],
    }),
  'nodes-list': async () => ({ path: '/v1/nodes' }),
  'nodes-isolation-notice': async () => post('/v1/nodes/n-guard/isolation-notices'),
  'leases-acquire': async () =>
    post('/v1/leases', { node_id: 'n-guard', capabilities: ['executor:none'], wait_s: 0 }),
  'leases-renew': async () => post('/v1/leases/l-none/renew'),
  'leases-complete': async () => post('/v1/leases/l-none/complete'),
  'leases-ack-reply': async () => post('/v1/leases/l-none/ack-reply'),
  mcp: async () => ({
    ...post('/v1/mcp', { jsonrpc: '2.0', id: MCP_LIST_ID, method: 'tools/list' }),
    headers: MCP_ACCEPT,
  }),
  'mcp-stream': async () => ({ path: '/v1/mcp', headers: MCP_ACCEPT }),
  // 数据源与采样（add-observations-and-triage 第 2 节）：本人、角色、接入密钥都用数据源 site。
  'data-put': async () => post('/v1/data/site', { samples: [{ subject: 'home', status: 'ok' }] }),
  'data-query': async () => ({ path: '/v1/data/site' }),
  'sources-list': async () => ({ path: '/v1/sources' }),
  'sources-show': async () => ({ path: '/v1/sources/site' }),
  'sources-add': async (_h, caller) =>
    post('/v1/sources', {
      id: `new-${caller}-${Math.random().toString(36).slice(2, 8)}`,
      name: '新数据源',
      workspace: 'ws/demo',
      origin: 'internal',
    }),
  'sources-edit': async () =>
    post('/v1/sources/site', {
      name: '站点',
      workspace: 'ws/demo',
      origin: 'internal',
      writers: ['bot'],
    }),
  // 每格先由本人建一个，本人那格删掉它。
  'sources-remove': async (h, caller) => {
    const id = `gone-${caller}-${Math.random().toString(36).slice(2, 8)}`
    const r = await h.user('/v1/sources', {
      id,
      name: '要删的',
      workspace: 'ws/demo',
      origin: 'internal',
    })
    if (r.status !== 201) throw new Error(`${r.status} ${r.text}`)
    return post(`/v1/sources/${id}/remove`)
  },
  'source-keys-issue': async () => post('/v1/sources/site/keys'),
  // 建议（第 6 节）：只有角色 bot 能提；批准、驳回每格各由 bot 提一条新的，本人那格处理它。
  'suggestions-create': async () =>
    post('/v1/suggestions', {
      workspace: 'ws/demo',
      kind: 'task',
      task: { goal: '把健康检查超时从 2 秒调到 5 秒' },
      why: '连续失败',
      touches: ['config'],
    }),
  'suggestions-list': async () => ({ path: '/v1/suggestions' }),
  'suggestions-show': async (h) => ({ path: `/v1/suggestions/${await oneSuggestion(h)}` }),
  // 被拒的格共用一条（不累积待批数）；本人那格各提一条新的并处理掉它。
  'suggestions-approve': async (h, caller) => {
    const id = caller === 'user' ? await h.suggested() : await oneSuggestion(h)
    return post(`/v1/suggestions/${id}/approve`, {
      fingerprint: await fingerprintOf(h, id),
      assignee: 'none',
      readonly: false,
    })
  },
  'suggestions-reject': async (h, caller) =>
    post(
      `/v1/suggestions/${caller === 'user' ? await h.suggested() : await oneSuggestion(h)}/reject`,
      { reason: '已处理' },
    ),
  'suggestions-revert': async (h) =>
    post(`/v1/suggestions/${await oneSuggestion(h)}/revert`, { kind: 'wrong' }),
  'auto-apply-show': async () => ({ path: '/v1/knowledge/auto-apply' }),
  // 本来就没开，关一次不改变什么。
  'auto-apply-set': async () => post('/v1/knowledge/auto-apply', { state: 'off' }),
  // 每格先由本人签一份，本人那格撤销它；守卫表那份接入密钥不动。
  'source-keys-revoke': async (h) => {
    const r = await h.user('/v1/sources/site/keys', {})
    if (r.status !== 201) throw new Error(`${r.status} ${r.text}`)
    return post(`/v1/source-keys/${r.body.data.key.id}/revoke`)
  },
  // 日报（第 8 节）：看今天到现在，不入账。
  'reports-daily': async () => ({ path: '/v1/reports/daily?today=true' }),
  'outcomes-list': async () => ({ path: '/v1/outcomes' }),
  'outcomes-show': async (h) => ({ path: `/v1/outcomes/${h.outcome}` }),
}
