import { existsSync } from 'node:fs'
import { join } from 'node:path'
import { z } from 'zod'
import { pathReadable } from '../entries.ts'
import { raindownPaths } from '../home.ts'
import { type KbReader, readerOrLocal, researchWritable } from '../kb/access.ts'
import {
  classifyEntryId,
  defaultResearchRandom,
  entryIdToPath,
  newResearchPath,
  type ResearchRandom,
  researchDirOf,
} from '../kb/paths.ts'
import { researchFiles } from '../kb/research-files.ts'
import { KB_SOURCES_MAX, validateKbFile } from '../kb/schema.ts'
import { roleActor } from '../principals/types.ts'
import { fail, ok, type Result } from '../result.ts'
import { WS_REF_RE } from '../schema/common.ts'
import { localDate } from '../validate.ts'
import { loadWorkspaces } from '../workspaces.ts'
import { localIsoTime, renderEntry } from './api.ts'
import { checkRepoReady, commitWrite, type WriteContext } from './commit.ts'
import { type WriteLock, withWriteLock } from './lock.ts'
import { RESEARCH_REMOVE_MESSAGE } from './policy.ts'
import { RESEARCH_WRITE } from './research-capability.ts'

/**
 * 外部调研的写入与删除（add-reviewed-knowledge design D3、D6、D7"写入"）：`research/` 只有这两个函数能动。
 *
 * - 写：输入只有 `workspace`、`title`、`summary`、`body`、`sources`（1–20 项）与可选的 `expires_in_days`
 *   （1–365，缺省 90）；标识 `r-<12 位随机十六进制>`、`written_by`、`written_at`、`expires_on` 都由这里生成，
 *   请求带这些键或带路径按格式错误拒绝。写进范围外与项目不存在同样回 `unknown_workspace`（P11）。
 *   每个项目未过期的最多 500 条，在写锁里数；满了回 `research_full`（错误码由第 7 节登记进协议）。
 *   疑似密钥由统一写入路径的扫描拒绝。写入即生效，不进账本、不写 journal。
 * - 删：只有本人。
 * - 提交说明与 `log.md` 一行只有标识（`research` / `remove`），不出现标题、摘要、正文与出处（D7"日志"）。
 */

/** 每个项目未过期的外部调研上限（D6）。 */
export const RESEARCH_ACTIVE_MAX = 500
/** 保质期天数：缺省、最短、最长（D6）。 */
export const RESEARCH_EXPIRES_DEFAULT_DAYS = 90
export const RESEARCH_EXPIRES_MIN_DAYS = 1
export const RESEARCH_EXPIRES_MAX_DAYS = 365

/** 写外部调研的输入（D6）：严格的键集合，中枢填写的字段与路径都不收。字段内容的上限由头部模式校验。 */
export const researchWriteInput = z
  .strictObject({
    workspace: z.string().regex(WS_REF_RE, 'workspace 应形如 ws/<id>'),
    title: z.string(),
    summary: z.string(),
    body: z.string(),
    sources: z.array(z.string()).min(1).max(KB_SOURCES_MAX),
    expires_in_days: z
      .number()
      .int()
      .min(RESEARCH_EXPIRES_MIN_DAYS)
      .max(RESEARCH_EXPIRES_MAX_DAYS)
      .optional(),
  })
  .meta({ title: '写一条外部调研' })
export type ResearchWriteInput = z.infer<typeof researchWriteInput>

export interface ResearchWriteOptions extends Omit<WriteContext, 'actor' | typeof RESEARCH_WRITE> {
  /** 写入者：本人或认证出的角色；其他读取上下文一律按项目不存在处理。 */
  writer: KbReader
  /** 生成标识的随机源（测试注入，用来构造撞号）。 */
  random?: ResearchRandom
}

export interface ResearchWriteReceipt {
  id: string
  workspace: string
  expires_on: string
  /** brain 的新提交号：只给本人看（D7"提交号只给本人"），调用方给角色回复时去掉。 */
  sha: string
}

/** 写入者在账本与提交里的身份：本人 `user`，角色 `role:<标识>`。 */
function writerActor(writer: KbReader): string | null {
  if (writer.kind === 'user') return 'user'
  if (writer.kind === 'role') return roleActor(writer.principal.id)
  return null
}

/** `YYYY-MM-DD` 加若干天（按日历日，不受时区与夏令时影响）。 */
function addDays(date: string, days: number): string {
  const d = new Date(`${date}T00:00:00Z`)
  d.setUTCDate(d.getUTCDate() + days)
  return d.toISOString().slice(0, 10)
}

/** 格式错误的说明：只列出哪些键不对，不回显值。 */
function inputProblem(error: z.ZodError): Result<never> {
  const keys = [...new Set(error.issues.map((i) => String(i.path[0] ?? '')))].filter(Boolean)
  const unknown = error.issues.some((i) => i.code === 'unrecognized_keys')
  const parts = [
    ...(unknown ? [`含有不支持的字段，请勿自行填写编号、路径、写入人、写入时间和到期日`] : []),
    ...(keys.length > 0 ? [`字段 ${keys.join('、')} 不合法`] : []),
  ]
  return fail(
    'usage',
    'invalid_arguments',
    `外部调研的内容不合法：${parts.join('；') || '要是一个对象'}`,
  )
}

/** 计数以完整的合法调研为准，不能只看开头几行，出处可能很长。 */
async function activeCount(brain: string, workspace: string, today: string): Promise<number> {
  let n = 0
  for await (const { file } of researchFiles(brain, [workspace])) {
    if (file.header.expires_on < today) continue
    n++
    if (n >= RESEARCH_ACTIVE_MAX) break
  }
  return n
}

function hasLogin(source: string): boolean {
  if (!URL.canParse(source)) return false
  const url = new URL(source)
  if (url.username || url.password) return true
  for (const [key, value] of url.searchParams) {
    if (value && /^(?:access_token|api[_-]?key|password|token)$/i.test(key)) return true
  }
  return false
}

/** 扫描器和提交钩子的诊断可能含待写原文，不能传给调用者。 */
function researchFailure(error: Extract<Result<never>, { ok: false }>): Result<never> {
  const { kind, code } = error.error
  if (code === 'secret_scan_failed' || code === 'gitleaks_missing')
    return fail(kind, code, '无法检查调研中是否含有密钥，请检查 gitleaks 是否可用后重试')
  if (code.startsWith('git_') || code === 'write_failed')
    return fail(kind, code, '未能保存外部调研，请检查知识库的写入权限和提交设置后重试')
  return error
}

/** 写一条外部调研（D6）。成功返回新标识、项目、到期日与提交号。 */
export async function writeResearch(
  home: string,
  input: unknown,
  opts: ResearchWriteOptions,
): Promise<Result<ResearchWriteReceipt>> {
  const parsed = researchWriteInput.safeParse(input)
  if (!parsed.success) return inputProblem(parsed.error)
  const data = parsed.data
  const unknownWorkspace = fail('failure', 'unknown_workspace', `找不到项目 ${data.workspace}`)
  const writer = readerOrLocal(opts.writer)
  const actor = writerActor(writer)
  // P11（写）：范围外与不存在同样回复，不区分原因。
  if (actor === null || !researchWritable(writer, data.workspace)) return unknownWorkspace
  if (researchDirOf(data.workspace) === null) return unknownWorkspace
  const workspaces = await loadWorkspaces(home)
  if (!workspaces.ok) return workspaces
  if (!workspaces.data.workspaces.some((w) => w.ref === data.workspace)) return unknownWorkspace
  if (data.sources.some(hasLogin))
    return fail('failure', 'secret_detected', '出处网址含登录信息，请移除后再写入')
  const notReady = checkRepoReady(home, 'brain')
  if (notReady) return notReady

  const brain = raindownPaths(home).brain
  const { writer: _w, random, lock: held, ...ctx } = opts
  const writeLocked = async (lock: WriteLock): Promise<Result<ResearchWriteReceipt>> => {
    const now = ctx.now ?? new Date()
    const today = localDate(now)
    let active: number
    try {
      active = await activeCount(brain, data.workspace, today)
    } catch {
      return fail('failure', 'write_failed', '无法核对项目中的调研数量，请检查目录是否可读后重试')
    }
    if (active >= RESEARCH_ACTIVE_MAX) {
      return fail(
        'failure',
        'research_full',
        `这个项目未过期的外部调研已有 ${RESEARCH_ACTIVE_MAX} 条，删掉一些或等它们过期后再写`,
      )
    }
    const generated = newResearchPath(
      data.workspace,
      (id) => existsSync(join(brain, `${id}.md`)),
      random ?? defaultResearchRandom,
    )
    if (!generated.ok) return unknownWorkspace
    const { id, path } = generated.data
    const expires_on = addDays(today, data.expires_in_days ?? RESEARCH_EXPIRES_DEFAULT_DAYS)
    const content = renderEntry(
      {
        title: data.title,
        summary: data.summary,
        workspace: data.workspace,
        sources: data.sources,
        written_by: actor,
        written_at: localIsoTime(now),
        expires_on,
      },
      data.body.endsWith('\n') || data.body === '' ? data.body : `${data.body}\n`,
    )
    const checked = validateKbFile(path, content)
    if (!checked.ok) return checked
    const r = await commitWrite(
      home,
      {
        repo: 'brain',
        op: 'research',
        summary: `新增 ${id}`,
        files: [{ op: 'create', path, content }],
      },
      { ...ctx, now, actor, lock, [RESEARCH_WRITE]: true },
    )
    if (!r.ok) return researchFailure(r)
    return ok({ id, workspace: data.workspace, expires_on, sha: r.data.sha })
  }
  if (held) return writeLocked(held)
  return withWriteLock(
    home,
    writeLocked,
    ctx.lockTimeoutMs === undefined ? {} : { timeoutMs: ctx.lockTimeoutMs },
  )
}

/** 删一条外部调研：只有本人（D3）。不存在、标识不是外部调研的都是 `not_found` / `invalid_path`。 */
export async function removeResearch(
  home: string,
  id: string,
  opts: WriteContext,
): Promise<Result<{ id: string; sha: string }>> {
  const p = classifyEntryId(id)
  if (p?.kind !== 'research')
    return fail('usage', 'invalid_path', '这不是外部调研的标识（research/<项目>/r-<编号>）')
  if (opts.actor !== 'user') return fail('failure', 'ai_forbidden_file', RESEARCH_REMOVE_MESSAGE)
  const path = entryIdToPath(id) as string
  const brain = raindownPaths(home).brain
  const removeLocked = async (lock: WriteLock): Promise<Result<{ id: string; sha: string }>> => {
    if (!(await pathReadable(brain, path))) return fail('failure', 'not_found', `未找到条目：${id}`)
    const r = await commitWrite(
      home,
      {
        repo: 'brain',
        op: 'remove',
        summary: `删除 ${id}`,
        files: [{ op: 'delete', path }],
      },
      { ...opts, lock, [RESEARCH_WRITE]: true },
    )
    return r.ok ? ok({ id, sha: r.data.sha }) : researchFailure(r)
  }
  if (opts.lock) return removeLocked(opts.lock)
  return withWriteLock(
    home,
    removeLocked,
    opts.lockTimeoutMs === undefined ? {} : { timeoutMs: opts.lockTimeoutMs },
  )
}
