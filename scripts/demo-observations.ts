/**
 * 演示环境里"监测与分诊"和"知识"的那一整套（add-observations-and-triage D19、add-reviewed-knowledge D17）：两个数据源、六个角色、三份交付约定、知识样例（见 `demo-knowledge.ts`），
 * 各角色的凭据和 `demo-feed` 的一把接入密钥，以及只记文件位置的 `state/demo-roles.env`。
 *
 * 建法：交付约定直接写进 `config/`；数据源、角色和凭据经中枢的官方入口建（临时起一个中枢，建完就停），
 * 和使用者在命令行上敲的是同一批操作，不另开签发凭据的路径。临时中枢的时钟不走：不探测、不定时，
 * 所以初始化过程不会留下任何采样或自动化记录。
 */
import { existsSync, mkdirSync } from 'node:fs'
import { readFile, rename, rm, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import {
  gitCommit,
  invokeOperation,
  listPrincipals,
  type OpContext,
  operations,
  raindownAuthor,
  raindownPaths,
} from '../packages/core/src/index.ts'
import {
  credentialFilePath,
  HUB_STOPPED_DURING_START,
  type HubClock,
  runHub,
  sha256Hex,
} from '../packages/hub/src/index.ts'

import { readTokenRegistry } from '../packages/hub/src/server/tokens.ts'
import { GLOBAL_WS, knowledgeReady, LIBRARIAN_RULES, provisionKnowledge } from './demo-knowledge.ts'

export const DEMO_WS = 'ws/demo'
export const SITE_SOURCE = 'demo-site'
export const FEED_SOURCE = 'demo-feed'
export const ROLE_ENV_FILE = 'demo-roles.env'

/** 六个演示角色：标识、给人看的名字、`demo-roles.env` 里的变量名。 */
export const DEMO_ROLES = [
  { id: 'aa', name: '演示执行者', env: 'CRED_AA' },
  { id: 'triage-bot', name: '分诊助手', env: 'CRED_TRIAGE_BOT' },
  { id: 'reviewer', name: '审查助手', env: 'CRED_REVIEWER' },
  { id: 'feed-reader', name: '订阅读取员', env: 'CRED_FEED_READER' },
  { id: 'researcher', name: '调研员', env: 'CRED_RESEARCHER' },
  { id: 'librarian', name: '知识整理员', env: 'CRED_LIBRARIAN' },
] as const

/** `aa` 和 `librarian` 要能提全局规范的修改，所以除了 `ws/demo` 还要进 `ws/global`。 */
const KNOWLEDGE_WORKSPACES = [DEMO_WS, GLOBAL_WS]
export const FEED_KEY_ENV = 'FEED_KEY_FILE'

/** 靶子的端口：演示中枢端口加一。 */
export const targetPort = (hubPort: number) => hubPort + 1
export const targetHealthUrl = (hubPort: number) =>
  `http://127.0.0.1:${targetPort(hubPort)}/healthz`

export const roleEnvPath = (home: string) => join(raindownPaths(home).state, ROLE_ENV_FILE)
const deliverablePath = (home: string, name: string) =>
  join(raindownPaths(home).config, 'deliverables', `${name}.yaml`)
const sourcePath = (home: string, id: string) =>
  join(raindownPaths(home).config, 'sources', `${id}.yaml`)
const rolePath = (home: string, id: string) =>
  join(raindownPaths(home).config, 'principals', `${id}.yaml`)

/** 修好演示官网：必填产出，再加中枢自己去查 `demo-site` 现在通不通。 */
const DEMO_FIX_YAML = `# 演示用的交付约定：交结果单后，中枢会自己再查一次演示官网通不通，不只听交付方怎么说。
title: 修好演示官网
description: 把演示官网修好，交结果单时写明做了什么；Raindown 会自己再查一次。
fields:
  - name: output
    label: 做了什么
    help: 一两句话说清楚怎么修的、现在是什么状态
    type: text
    max_length: 2000
checks:
  - checker: required_fields
    params:
      fields: [output]
  - checker: hub_probe
    params:
      source: ${SITE_SOURCE}
observation: null
`

/** 分诊助手的规则：演示官网连续 3 次没探通，就自动开一张只读的分诊任务。 */
const TRIAGE_RULES = `- id: site-down
  when: { on: data, source: ${SITE_SOURCE} }
  if: { check: consecutive_failures, n: 3 }
  then: { open: triage, goal: 演示官网连续 3 次没探通：查一查是什么原因，交一份说明 }
  per_day: 3
`

/** 审查助手的规则：有人交了"通用"约定的结果单，就自动开一张只读的审查任务。 */
const REVIEW_RULES = `- id: audit-general
  when: { on: delivered }
  if: { check: deliverable_is, names: [general] }
  then: { open: review, goal: "看一下 {task} 交的结果单，有问题写清楚" }
`

export type Provisioned = { ok: true; created: string[] } | { ok: false; message: string }

const quietLogger = { info() {}, warn() {}, error() {} } as never

/** 时钟不走：定时器永远不触发，临时中枢只当接口用。 */
const inertClock: HubClock = {
  now: Date.now,
  monotonic: () => performance.now(),
  setTimeout: () => () => {},
}

function shellQuote(s: string): string {
  return /^[\w@%+=:,./-]+$/.test(s) ? s : `'${s.replaceAll("'", "'\\''")}'`
}

// 中断后可能已有部分签发成功。只复用本演示签发、仍有效、文件与登记相符的凭据。
async function existingFiles(home: string) {
  const registry = await readTokenRegistry(home)
  const files = new Map<string, string>()
  if (!registry.ok) return files
  for (const token of registry.data ?? []) {
    if (token.revoked_at || token.note !== '演示环境') continue
    const role = DEMO_ROLES.find((r) => r.id === token.role?.id && token.role.kind === 'automated')
    const source = token.source
    const key =
      role?.env ??
      (source?.id === FEED_SOURCE && source.workspace === DEMO_WS && source.origin === 'external'
        ? FEED_KEY_ENV
        : null)
    if (!key) continue
    const file = credentialFilePath(home, token.id)
    if (existsSync(file) && sha256Hex((await readFile(file, 'utf8')).trim()) === token.sha256)
      files.set(key, file)
  }
  return files
}

function envText(home: string, files: Map<string, string>) {
  const lines = [...DEMO_ROLES.map((r) => r.env), FEED_KEY_ENV].map(
    (k) => `${k}=${shellQuote(files.get(k) ?? '')}`,
  )
  return `# 演示环境各角色的凭据文件位置（只有位置，没有凭据本身）。用法：. ${shellQuote(roleEnvPath(home))}\n${lines.join('\n')}\n`
}

/** `aa` 是否已有"提知识修改"和 `ws/global`（早先建的演示目录里 `aa` 是没有的）。 */
async function aaHasKnowledgeAccess(home: string): Promise<boolean> {
  const aa = (await listPrincipals(home)).entries.find((e) => e.ok && e.id === 'aa')
  if (!aa?.ok) return false
  return (
    (aa.principal.can ?? []).includes('kb_propose') &&
    KNOWLEDGE_WORKSPACES.every((w) => aa.principal.workspaces.includes(w))
  )
}

export async function observationsReady(home: string, files?: Map<string, string>) {
  const known = files ?? (await existingFiles(home))
  return (
    knowledgeReady(home) &&
    (await aaHasKnowledgeAccess(home)) &&
    known.size === DEMO_ROLES.length + 1 &&
    [
      roleEnvPath(home),
      deliverablePath(home, 'demo-fix'),
      sourcePath(home, SITE_SOURCE),
      sourcePath(home, FEED_SOURCE),
      ...DEMO_ROLES.map((r) => rolePath(home, r.id)),
    ].every(existsSync) &&
    (await readFile(roleEnvPath(home), 'utf8')) === envText(home, known)
  )
}

/**
 * 建演示用的数据源、角色、约定和凭据；已有的一律不动。返回本次新建的内容。
 * `port` 是演示中枢的端口，靶子在它加一。
 */
export async function provisionObservations(home: string, port: number): Promise<Provisioned> {
  const files = await existingFiles(home)
  if (await observationsReady(home, files)) return { ok: true, created: [] }
  const paths = raindownPaths(home)
  const created: string[] = []

  // 约定文件先写（数据源和角色的检查会读它）。配置只有模板内容，不含密钥，提交时跳过钩子。
  const deliverable = deliverablePath(home, 'demo-fix')
  if (!existsSync(deliverable)) {
    mkdirSync(join(paths.config, 'deliverables'), { recursive: true })
    await writeFile(deliverable, DEMO_FIX_YAML, { flag: 'wx' })
    const c = await gitCommit(paths.config, {
      message: 'init: 演示约定 demo-fix',
      author: raindownAuthor('demo'),
      paths: ['deliverables/demo-fix.yaml'],
      noVerify: true,
    })
    if (!c.ok) return { ok: false, message: c.error.message }
    created.push('config/deliverables/demo-fix.yaml')
  }

  const started = await runHub({
    home,
    clock: inertClock,
    logger: quietLogger,
    secrets: { watch: false },
    inbox: { watch: false },
  })
  if (!started.ok) {
    if (started.error.code === HUB_STOPPED_DURING_START)
      return {
        ok: false,
        message: '初始化还没做完就被停下了。已建好的保留，再执行一次 bun run demo init 补齐。',
      }
    return {
      ok: false,
      message: `没能临时启动演示中枢来建数据源和角色（${started.error.message}）。请确认端口 ${port} 空闲、演示中枢没有在运行，再重新执行 bun run demo init。`,
    }
  }
  const hub = started.data
  const ctx: OpContext = { home, actor: 'user', via: 'cli' }
  const run = async (name: string, input: Record<string, unknown>) => {
    const op = operations.find((o) => o.name === name)
    if (!op) throw new Error(`没有操作 ${name}`)
    return invokeOperation(op as never, input, ctx) as Promise<
      { ok: true; data: unknown } | { ok: false; error: { code: string; message: string } }
    >
  }
  const rulesFiles: string[] = []
  try {
    const step = async (label: string, name: string, input: Record<string, unknown>) => {
      const r = await run(name, input)
      if (!r.ok) throw new Error(`${label}：${r.error.message}`)
      created.push(label)
      return r.data as Record<string, unknown>
    }
    const ruleFile = async (id: string, text: string) => {
      const file = join(paths.state, `.demo-rules-${id}.yaml`)
      await writeFile(file, text, { mode: 0o600 })
      rulesFiles.push(file)
      return file
    }

    // 数据源先建（角色的规则要指向它）；外部来源的写入者要先有角色，所以 demo-feed 排在 feed-reader 之后。
    if (!existsSync(sourcePath(home, SITE_SOURCE))) {
      await step(`config/sources/${SITE_SOURCE}.yaml`, 'source_add', {
        id: SITE_SOURCE,
        name: '演示官网',
        workspace: DEMO_WS,
        origin: 'internal',
        probe_url: targetHealthUrl(port),
        every: 1,
      })
    }
    const roleInputs: Record<string, () => Promise<Record<string, unknown>>> = {
      aa: async () => ({ can: ['kb_propose'], workspace: KNOWLEDGE_WORKSPACES }),
      'triage-bot': async () => ({
        can: ['data_query', 'task_propose'],
        automation_file: await ruleFile('triage-bot', TRIAGE_RULES),
      }),
      reviewer: async () => ({ automation_file: await ruleFile('reviewer', REVIEW_RULES) }),
      'feed-reader': async () => ({ can: ['data_put', 'data_query'], reads_external: true }),
      researcher: async () => ({ can: ['kb_research'], reads_external: true }),
      librarian: async () => ({
        can: ['kb_propose'],
        workspace: KNOWLEDGE_WORKSPACES,
        automation_file: await ruleFile('librarian', LIBRARIAN_RULES),
      }),
    }
    for (const r of DEMO_ROLES) {
      if (existsSync(rolePath(home, r.id))) continue
      await step(`config/principals/${r.id}.yaml`, 'role_add', {
        id: r.id,
        name: r.name,
        kind: 'automated',
        workspace: [DEMO_WS],
        ...(await roleInputs[r.id]?.()),
      })
    }
    // 早先建的演示目录里 `aa` 没有"提知识修改"：补上（只加不减）。
    if (!(await aaHasKnowledgeAccess(home))) {
      const aa = (await listPrincipals(home)).entries.find((e) => e.ok && e.id === 'aa')
      if (aa?.ok) {
        await step('config/principals/aa.yaml（加提知识修改）', 'role_edit', {
          id: 'aa',
          can: [...new Set([...(aa.principal.can ?? []), 'kb_propose'])],
          workspace: [...new Set([...aa.principal.workspaces, ...KNOWLEDGE_WORKSPACES])],
        })
      }
    }
    const knowledge = await provisionKnowledge(home)
    if (!knowledge.ok) throw new Error(`知识样例：${knowledge.message}`)
    created.push(...knowledge.created)
    if (!existsSync(sourcePath(home, FEED_SOURCE))) {
      await step(`config/sources/${FEED_SOURCE}.yaml`, 'source_add', {
        id: FEED_SOURCE,
        name: '演示订阅（外部来的内容）',
        workspace: DEMO_WS,
        origin: 'external',
        writer: ['feed-reader'],
      })
    }

    // 凭据与接入密钥：路径写进 demo-roles.env，文件里没有明文。

    for (const r of DEMO_ROLES) {
      if (files.has(r.env)) continue
      const issued = await step(`${r.id} 的凭据`, 'role_credential_issue', {
        id: r.id,
        note: '演示环境',
      })
      const file = (issued.credential as { file: string }).file
      files.set(r.env, file)
    }
    if (!files.has(FEED_KEY_ENV)) {
      const key = await step(`${FEED_SOURCE} 的接入密钥`, 'source_key_issue', {
        id: FEED_SOURCE,
        note: '演示环境',
      })
      files.set(FEED_KEY_ENV, key.credential_file as string)
    }
    const envPath = roleEnvPath(home)
    const tmp = `${envPath}.${crypto.randomUUID()}.tmp`
    await writeFile(tmp, envText(home, files), { mode: 0o600, flag: 'wx' })
    await rename(tmp, envPath)
    created.push(`state/${ROLE_ENV_FILE}`)
    return { ok: true, created }
  } catch (err) {
    return {
      ok: false,
      message: `建演示数据源和角色时出了问题：${(err as Error).message}。已建好的保留，可以再执行一次 bun run demo init 补齐，或 bun run demo reset --yes 重来。`,
    }
  } finally {
    await hub.stop()
    for (const f of rulesFiles) await rm(f, { force: true })
  }
}
