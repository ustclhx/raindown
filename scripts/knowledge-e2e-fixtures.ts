/**
 * 知识库不开模型的端到端测试（add-reviewed-knowledge 第 10 节）的共用部分。不是测试文件。
 *
 * 沿用 `observations-e2e-fixtures.ts` 的世界：`mkdtemp` 沙盒、假主目录、显式环境、真实的 `raindown init`、
 * 子进程中枢（`knowledge-e2e-hub.ts`，假时钟）、`PATH` 最前面的假 `claude` / `codex`、叫醒接收端。
 * 这里只加知识库要用的：在 `brain` 里读写与提交（提交人写明）、本人直接写、提差异、看指纹、批准、交单与签收、
 * 两份库的复制，以及"中枢批准到一半停机"。
 *
 * 断言只比较状态码、错误码、计数、标识和布尔值；标记串与凭据明文只用来算布尔值。
 */
import { cpSync, existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { git, raindownPaths } from '../packages/core/src/index.ts'
import { writeSupervisorRoles } from '../packages/core/test/fixtures/supervisor-role-files.ts'
import { BUN } from './bot-access-e2e-fixtures.ts'
import { createWorld, type Json, tempFile, type World, WS } from './observations-e2e-fixtures.ts'

export const KB_LAUNCHER = join(import.meta.dir, 'knowledge-e2e-hub.ts')
export const GLOBAL = 'ws/global'
export const OTHER = 'ws/demo-other'
export const NORM = 'norms/report-how-verified'

/** 测试自己的 git 提交一律写明提交人（自动检查的机器上没有全局的提交人）。 */
const GIT_ID = ['-c', 'user.name=e2e', '-c', 'user.email=e2e@example.invalid']

/** 一个知识库端到端世界：`ws/demo` 之外再登记 `ws/demo-other`。中枢还没起。 */
export async function kbWorld(clockStart: number): Promise<World> {
  const w = await createWorld(clockStart, { launcher: KB_LAUNCHER })
  writeFileSync(
    join(raindownPaths(w.home).config, 'workspaces', 'demo-other.yaml'),
    [
      'id: demo-other',
      'kind: product',
      'name: "另一个项目"',
      'description: "知识库端到端测试：换项目不带"',
      'repos: []',
      'supervisor:',
      '  enabled: false',
      '',
    ].join('\n'),
  )
  return w
}

export const brainDir = (w: World) => raindownPaths(w.home).brain

/** 在 brain 里跑一条 git（只读或测试自己的提交）。 */
export async function brainGit(w: World, args: string[]) {
  const r = await git(brainDir(w), args, { env: w.sb.env() })
  return { code: r.code, out: r.stdout.trim() }
}

export const headOf = async (w: World) => (await brainGit(w, ['rev-parse', 'HEAD'])).out
export const commitCount = async (w: World) =>
  Number((await brainGit(w, ['rev-list', '--count', 'HEAD'])).out)

/** 本人在磁盘上直接写 brain 里的一个文件（不经写入口）。 */
export function putBrain(w: World, path: string, text: string, mode?: number) {
  const abs = join(brainDir(w), path)
  mkdirSync(dirname(abs), { recursive: true })
  writeFileSync(abs, text, mode === undefined ? {} : { mode })
}

export const readBrain = (w: World, path: string) => readFileSync(join(brainDir(w), path), 'utf8')

/** 本人在磁盘上手工提交 brain 的全部改动；返回新提交号。 */
export async function commitBrain(w: World, message = '本人手改'): Promise<string> {
  if ((await brainGit(w, ['add', '-A'])).code !== 0) throw new Error('git add 失败')
  const c = await brainGit(w, [...GIT_ID, 'commit', '-qm', message])
  if (c.code !== 0) throw new Error('git commit 失败')
  return headOf(w)
}

/** brain 的提交数、暂存区与工作区里有改动的路径。 */
export async function brainState(w: World) {
  const staged = (await brainGit(w, ['diff', '--cached', '--name-only'])).out
    .split('\n')
    .filter(Boolean)
    .sort()
  const dirty = (
    await git(brainDir(w), ['status', '--porcelain', '--untracked-files=all'], { env: w.sb.env() })
  ).stdout
    .split('\n')
    .filter(Boolean)
    .map((l) => l.slice(3))
    .sort()
  return { commits: await commitCount(w), staged, dirty }
}

/** 头部 + 正文拼成一个 Markdown 文件。头部每个值写成 JSON（JSON 是合法的 YAML；仓库根目录不装 yaml 包）。 */
export const docOf = (header: Record<string, unknown>, body = '正文\n') =>
  `---\n${Object.entries(header)
    .map(([k, v]) => `${k}: ${JSON.stringify(v)}\n`)
    .join('')}---\n${body}`

/** 一条规范的全文（缺省全局、需要人核对）。 */
export const normDoc = (version: number, body: string, over: Record<string, unknown> = {}) =>
  docOf(
    {
      title: '结果单写明怎么核实',
      summary: '交结果单时写明怎么核实的',
      version,
      effective_on: '2026-12-01',
      owner: 'user',
      ...over,
    },
    `${body}\n`,
  )

/** 本人直接写（`raindown kb write <标识> --file`）。 */
export async function kbWrite(w: World, id: string, text: string) {
  const file = tempFile(w, `kb-${id.replaceAll('/', '_')}-${crypto.randomUUID()}.md`, text)
  const r = await w.rd(['kb', 'write', id, '--file', file])
  return { code: r.code, error: r.json?.error?.code as string | undefined, data: r.json?.data }
}

/** 角色提一份知识差异（`POST /v1/suggestions`，`kind: kb_diff`）。 */
export async function propose(
  w: World,
  token: string,
  path: string,
  after: string,
  over: Record<string, unknown> = {},
) {
  const r = await w.api(
    'POST',
    '/v1/suggestions',
    { kind: 'kb_diff', kb_diff: { path, after }, why: '把核实方式写清楚', ...over },
    token,
  )
  return {
    status: r.status,
    code: r.body?.error?.code as string | undefined,
    id: String(r.body?.data?.suggestion?.id ?? ''),
  }
}

/** 本人看一份知识差异的审阅状态（含指纹）。 */
export async function kbReview(w: World, id: string): Promise<Json> {
  const r = await w.api('GET', `/v1/suggestions/${id}`)
  if (r.status !== 200) throw new Error(`看建议 ${r.status}`)
  return r.body.data.kb_review
}

export async function fingerprintOf(w: World, id: string): Promise<string> {
  const fp = (await kbReview(w, id))?.fingerprint
  if (typeof fp !== 'string') throw new Error('详情里没有指纹')
  return fp
}

/** 批准（缺省本人身份）；返回状态码、错误码、`details.reason` 与原始响应文字（文字只用来算布尔值）。 */
export async function approve(w: World, id: string, body: Record<string, unknown>, token?: string) {
  const r = await w.api('POST', `/v1/suggestions/${id}/approve`, body, token)
  return {
    status: r.status,
    code: r.body?.error?.code as string | undefined,
    reason: r.body?.error?.details?.reason as string | undefined,
    data: r.body?.data,
  }
}

export async function reject(w: World, id: string, token?: string) {
  const r = await w.api('POST', `/v1/suggestions/${id}/reject`, { reason: '不改' }, token)
  return { status: r.status, code: r.body?.error?.code as string | undefined }
}

/** 角色领取并交一份结果单（约定 general），返回领取的响应与结果单编号。 */
export async function deliver(w: World, task: string, token: string, summary = '整理好了') {
  const c = await w.api('POST', `/v1/tasks/${task}/claim`, {}, token)
  if (c.status !== 200) throw new Error(`领取 ${c.status} ${c.body?.error?.code ?? ''}`)
  const r = await w.api(
    'POST',
    `/v1/tasks/${task}/report`,
    {
      claim_id: c.body.data.claim.claim_id,
      status: 'ready',
      summary,
      fields: { output: '见共享文档第三节' },
    },
    token,
  )
  if (r.status !== 200) throw new Error(`交结果 ${r.status} ${r.body?.error?.code ?? ''}`)
  return { claim: c.body.data, submission: String(r.body.data.submission.submission_id) }
}

/** 本人签收一份结果单。 */
export async function accept(w: World, task: string, submission: string) {
  const r = await w.api('POST', `/v1/tasks/${task}/accept`, { submission_id: submission })
  if (r.status !== 200) throw new Error(`签收 ${r.status} ${r.body?.error?.code ?? ''}`)
}

/** 账本里这张任务的 `task.created.knowledge`（本人视图，原样）。 */
export async function knowledgeOf(w: World, task: string): Promise<Json> {
  const e = (await w.events()).find((ev) => ev.type === 'task.created' && ev.task_id === task)
  return e?.payload?.knowledge
}

/**
 * 中枢批准知识差异到 `point` 时停机（SIGKILL）：中枢必须已停。由 `knowledge-e2e-hub.ts` 的停机模式执行，
 * 走中枢同一个建议服务；返回它是否真的停在了那里（被 SIGKILL 结束）。
 */
export async function crashApprove(w: World, id: string, fingerprint: string, point: string) {
  if (w.hub) throw new Error('中枢还在运行')
  const hit = join(w.home, 'crash-point')
  rmSync(hit, { force: true })
  const base = w.sb.env({ RAINDOWN_HOME: w.home })
  const r = w.sb.spawn('crash-approve', [BUN, KB_LAUNCHER], {
    ...base,
    PATH: `${w.fakeBin}:${base.PATH}`,
    RAINDOWN_E2E_KB_CRASH: point,
    RAINDOWN_E2E_KB_SUGGESTION: id,
    RAINDOWN_E2E_KB_FINGERPRINT: fingerprint,
  })
  // 被 SIGKILL 结束时没有退出码。
  return (
    (await r.exited) === null &&
    r.child.signalCode === 'SIGKILL' &&
    existsSync(hit) &&
    readFileSync(hit, 'utf8') === point
  )
}

/**
 * 复制一份库：把 `from` 的整个数据目录换进 `to`（`to` 的中枢端口不变），两边的凭据、任务、建议编号都相同。
 * 两边中枢都必须已停。
 */
export function copyHome(from: World, to: World) {
  if (from.hub || to.hub) throw new Error('复制前两边的中枢都要停')
  const port = readFileSync(raindownPaths(to.home).hubConfig, 'utf8')
  rmSync(to.home, { recursive: true, force: true })
  cpSync(from.home, to.home, { recursive: true, preserveTimestamps: true })
  writeFileSync(raindownPaths(to.home).hubConfig, port)
}

/** 某个文件是否存在于数据目录里（相对数据目录）。 */
export const homeHas = (w: World, rel: string) => existsSync(join(w.home, rel))

export { WS }

/**
 * 主管会话与派工令牌：另一个开了主管的项目（带一个空仓库），本人唤醒一次主管，再以本机节点领这次唤醒的派工；
 * 租约随附唤醒绑定凭证（主管会话用的）与派工令牌。不起节点进程，不会真的调用模型。
 */
export async function supervisorTokens(w: World): Promise<{ wake: string; dispatch: string }> {
  const repo = join(w.sb.root, 'sup-repo')
  const g = await w.sb.run(['git', 'init', '-q', repo], w.sb.env())
  if (g.code !== 0) throw new Error('git init 没有成功')
  writeFileSync(
    join(raindownPaths(w.home).config, 'workspaces', 'sup.yaml'),
    [
      'id: sup',
      'kind: product',
      'name: "主管对照"',
      'description: "只用来拿主管会话与派工令牌"',
      `repos: [${JSON.stringify(repo)}]`,
      'supervisor:',
      '  enabled: true',
      '',
    ].join('\n'),
  )
  writeSupervisorRoles(w.home)
  const wake = await w.api('POST', '/v1/supervisor/wake', { workspace: 'ws/sup', text: '对照' })
  if (wake.status !== 200) throw new Error('唤醒主管没有成功')
  const reg = await w.api('POST', '/v1/nodes', {
    node_id: 'n-kb',
    hostname: 'h',
    version: '0',
    capabilities: ['executor:claude-sdk'],
  })
  if (reg.status !== 200) throw new Error('登记节点没有成功')
  const lease = await w.api('POST', '/v1/leases', {
    node_id: 'n-kb',
    capabilities: ['executor:claude-sdk'],
    wait_s: 0,
  })
  const wakeToken = lease.body?.data?.lease?.wake_token
  if (lease.status !== 200 || typeof wakeToken !== 'string')
    throw new Error('领唤醒没有拿到主管会话凭证')
  const dispatch = await dispatchToken(w, 'ws/sup')
  return { wake: wakeToken, dispatch }
}

/** 直接请求 `/v1`，可加请求头（降级身份：本人凭据声明成本机 AI 身份）。返回状态码、解析后的响应与原文。 */
export async function call(
  w: World,
  method: 'GET' | 'POST',
  path: string,
  o: { token?: string; body?: unknown; headers?: Record<string, string> } = {},
) {
  const res = await fetch(`http://127.0.0.1:${w.port}${path}`, {
    method,
    headers: {
      Authorization: `Bearer ${o.token ?? w.userToken}`,
      ...(o.body === undefined ? {} : { 'Content-Type': 'application/json' }),
      ...o.headers,
    },
    ...(o.body === undefined ? {} : { body: JSON.stringify(o.body) }),
  })
  const bytes = Buffer.from(await res.arrayBuffer())
  const text = bytes.toString('utf8')
  let body: Json = null
  try {
    body = JSON.parse(text)
  } catch {}
  const headers = [...res.headers.entries()]
  return { status: res.status, body, text, headers, bytes }
}

/** 派工令牌：在 `workspace` 建一张托管任务（假执行器，不会真的执行），以本机节点领到它，取租约随附的派工令牌。 */
export async function dispatchToken(w: World, workspace: string): Promise<string> {
  await queueManaged(w, workspace)
  return leaseDispatch(w)
}

/** 建一张托管任务（假执行器），排着等节点来领。 */
export async function queueManaged(w: World, workspace: string) {
  const managed = await w.api('POST', '/v1/tasks', {
    goal: '托管任务',
    workspace,
    role: 'dev',
    executor: 'fake',
    idempotency_key: `kb-e2e-managed-${workspace}`,
  })
  if (managed.status !== 200 && managed.status !== 201) throw new Error('建托管任务没有成功')
}

/**
 * 以本机节点（假执行器）领一张排着的托管任务，返回租约随附的派工令牌。派工令牌只在中枢内存里，
 * 中枢重启后要重新领。
 */
export async function leaseDispatch(w: World): Promise<string> {
  const reg = await w.api('POST', '/v1/nodes', {
    node_id: 'n-fake',
    hostname: 'h',
    version: '0',
    capabilities: ['executor:fake'],
  })
  if (reg.status !== 200) throw new Error('登记节点没有成功')
  const fake = await w.api('POST', '/v1/leases', {
    node_id: 'n-fake',
    capabilities: ['executor:fake'],
    wait_s: 0,
  })
  const token = fake.body?.data?.lease?.dispatch_token
  if (fake.status !== 200 || typeof token !== 'string') throw new Error('领派工没有拿到派工令牌')
  return token
}
