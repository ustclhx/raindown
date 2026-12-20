import { randomUUID } from 'node:crypto'
import { mkdir, readFile, rename, rm, unlink, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { stringify } from 'yaml'
import { parseYaml } from '../deliverables/load.ts'
import { git, gitCommit, raindownAuthor } from '../git.ts'
import { raindownPaths } from '../home.ts'
import { fail, ok, type Result } from '../result.ts'
import { withWriteLock } from '../write/lock.ts'
import {
  checkPrincipalFile,
  inspectPrincipalsDir,
  PRINCIPALS_SUBDIR,
  type PrincipalProblem,
  principalFilePath,
  principalIdProblems,
  principalOf,
  workspaceRefs,
} from './load.ts'
import { type Principal, type PrincipalKind, principalFile } from './types.ts'

/**
 * 角色文件的写入（add-role-claims D2）：只经中枢的角色管理（网页角色页与 `raindown role add|edit|remove`）。
 *
 * - 新建排他写入；改写先写临时文件再改名；写完在 `config/` 仓库提交（与 `raindown init` 相同的提交方式，
 *   提交失败时恢复原文件）；
 * - 校验项目都存在（`unknown_workspace`）；
 * - 类别只在与已有依据冲突时不能改（`role_kind_immutable`）。依据由调用方给出：登记表里这个标识的签发记录
 *   （含已撤销的）与账本里用角色凭据写入的事实；不读今天的角色文件推断历史。
 *
 * 中枢内角色文件与凭据的写入在调用方的同一条写入队列里串行执行，这里不另加锁；
 * 提交 `config/` 仓库沿用与其他配置写入相同的写锁。
 */

/** 新建或修改角色时可填的内容（标识另给）。 */
export interface PrincipalInput {
  name?: string | undefined
  kind?: string | undefined
  workspaces?: string[] | undefined
  can?: string[] | undefined
  claim_minutes?: number | undefined
}

/** 这个标识已有依据固定下来的类别；没有依据时为 null。 */
export type KindEvidence = (id: string) => PrincipalKind | null

const HEADER = '# 角色：能领任务的身份。改这个文件立即生效。\n'

const invalid = (id: string, problems: PrincipalProblem[]): Result<never> =>
  fail(
    'failure',
    'invalid_role',
    `角色 ${id} 写得不对：${problems.map((p) => (p.path ? `${p.path}：${p.message}` : p.message)).join('；')}`,
    { problems },
  )

const kindImmutable = (id: string, fixed: PrincipalKind): Result<never> =>
  fail(
    'failure',
    'role_kind_immutable',
    `角色 ${id} 已经按"${fixed === 'human' ? '人带着的 agent' : '自动化'}"签发过凭据或用凭据写过记录，类别不能再改`,
    { kind: fixed },
  )

const repoPath = (id: string) => `${PRINCIPALS_SUBDIR}/${id}.yaml`

/** 按顺序写出文件内容（键的顺序与文档示例一致）。 */
function render(principal: Principal): string {
  return (
    HEADER +
    stringify({
      name: principal.name,
      kind: principal.kind,
      owner: principal.owner,
      workspaces: principal.workspaces,
      can: principal.can,
      claim_minutes: principal.claim_minutes,
    })
  )
}

/**
 * 校验要写出的内容：标识 → 格式 → 项目存在 → 类别依据。通过时返回要写出的角色。
 * `base` 是修改时现有文件的内容（可能本身不合法），新建时为空。
 */
async function prepare(
  home: string,
  id: string,
  base: Record<string, unknown>,
  input: PrincipalInput,
  evidence: KindEvidence,
): Promise<Result<Principal>> {
  const idProblems = principalIdProblems(id)
  if (idProblems.length > 0) return invalid(id, idProblems)
  const raw: Record<string, unknown> = { owner: 'user', can: [], ...base }
  for (const [key, value] of Object.entries(input)) if (value !== undefined) raw[key] = value
  const parsed = principalFile.safeParse(raw)
  if (!parsed.success) {
    // 格式问题按字段逐条报告；项目是否存在另按 unknown_workspace 报。
    const checked = checkPrincipalFile(raw, [])
    return invalid(id, checked.ok ? [] : checked.problems)
  }
  const refs = await workspaceRefs(home)
  const missing = parsed.data.workspaces.filter((ref) => !refs.includes(ref))
  if (missing.length > 0) {
    return fail('failure', 'unknown_workspace', `项目不存在：${missing.join('、')}`, {
      workspaces: missing,
    })
  }
  const fixed = evidence(id)
  if (fixed !== null && fixed !== parsed.data.kind) return kindImmutable(id, fixed)
  return ok(principalOf(id, parsed.data))
}

/** 在 config 仓库提交一个角色文件的变化（新增、修改或删除）。 */
const commit = (home: string, id: string, message: string) =>
  gitCommit(raindownPaths(home).config, {
    paths: [repoPath(id)],
    author: raindownAuthor('user'),
    message,
  })

/** 撤下没提交成功的改动：恢复原文件（新建时删掉），并清掉暂存区里的这一项。 */
async function restore(home: string, id: string, abs: string, before: string | null) {
  if (before === null) await rm(abs, { force: true })
  else await writeFile(abs, before)
  await git(raindownPaths(home).config, ['reset', '-q', '--', repoPath(id)])
}

const commitFailed = (id: string): Result<never> =>
  fail(
    'failure',
    'config_commit_failed',
    `角色 ${id} 没能提交到 config 仓库，已恢复原文件；请运行 raindown doctor 检查后重试`,
  )

function dirReady(home: string): Result<string> {
  const dir = inspectPrincipalsDir(home)
  if (dir.state === 'unsafe') {
    return fail(
      'failure',
      'invalid_role',
      `角色目录不能用：${dir.reason}；请把 config/${PRINCIPALS_SUBDIR} 改回普通文件夹`,
      { problems: [{ path: '', message: dir.reason }] },
    )
  }
  return ok(dir.path)
}

/** 新建角色：同名文件已存在返回 `role_exists`。 */
export async function createPrincipal(
  home: string,
  id: string,
  input: PrincipalInput,
  evidence: KindEvidence,
): Promise<Result<Principal>> {
  const prepared = await prepare(home, id, {}, input, evidence)
  if (!prepared.ok) return prepared
  const dir = dirReady(home)
  if (!dir.ok) return dir
  return withWriteLock(home, async () => {
    await mkdir(dir.data, { recursive: true })
    const abs = join(dir.data, `${id}.yaml`)
    try {
      await writeFile(abs, render(prepared.data), { flag: 'wx' })
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code === 'EEXIST') {
        return fail('failure', 'role_exists', `角色 ${id} 已经存在（${principalFilePath(id)}）`)
      }
      return fail('failure', 'role_write_failed', `没能写入角色文件 ${principalFilePath(id)}`)
    }
    const committed = await commit(home, id, `role: 新建角色 ${id}`)
    if (committed.ok) return ok(prepared.data)
    await restore(home, id, abs, null)
    return commitFailed(id)
  })
}

/** 读现有文件的原始内容（YAML 对象）；文件本身不合法时也尽量取出，让修改能把它改对。 */
async function rawOf(
  abs: string,
): Promise<{ text: string; value: Record<string, unknown> } | null> {
  let text: string
  try {
    text = await readFile(abs, 'utf8')
  } catch {
    return null
  }
  const yaml = parseYaml(text, '角色文件')
  const value =
    yaml.ok && yaml.value !== null && typeof yaml.value === 'object' && !Array.isArray(yaml.value)
      ? (yaml.value as Record<string, unknown>)
      : {}
  return { text, value }
}

/** 修改角色：没有这个角色返回 `role_not_found`；返回修改前后的角色（修改前的文件不合法时为 null）。 */
export async function editPrincipal(
  home: string,
  id: string,
  input: PrincipalInput,
  evidence: KindEvidence,
): Promise<Result<{ before: Principal | null; after: Principal }>> {
  const dir = dirReady(home)
  if (!dir.ok) return dir
  const abs = join(dir.data, `${id}.yaml`)
  return withWriteLock(home, async () => {
    const current = principalIdProblems(id).length > 0 ? null : await rawOf(abs)
    if (!current) return fail('failure', 'role_not_found', `没有角色 ${id}`)
    const before = principalFile.safeParse(current.value)
    const prepared = await prepare(home, id, current.value, input, evidence)
    if (!prepared.ok) return prepared
    const tmp = join(dir.data, `.${id}.yaml.raindown-${randomUUID()}.tmp`)
    try {
      await writeFile(tmp, render(prepared.data), { flag: 'wx' })
      await rename(tmp, abs)
    } catch {
      await unlink(tmp).catch(() => {})
      return fail('failure', 'role_write_failed', `没能写入角色文件 ${principalFilePath(id)}`)
    }
    const committed = await commit(home, id, `role: 修改角色 ${id}`)
    if (!committed.ok) {
      await restore(home, id, abs, current.text)
      return commitFailed(id)
    }
    return ok({
      before: before.success ? principalOf(id, before.data) : null,
      after: prepared.data,
    })
  })
}

/**
 * 删除角色文件并提交。凭据必须已由调用方全部撤销并落盘（D2 的删除次序）；
 * 这里失败时如实说明"凭据已全部撤销，角色文件还在 / 没提交"。
 */
export async function removePrincipalFile(home: string, id: string): Promise<Result<void>> {
  const dir = dirReady(home)
  if (!dir.ok) return dir
  const abs = join(dir.data, `${id}.yaml`)
  return withWriteLock(home, async () => {
    // 手写进目录、从没提交过的角色文件删掉后没有可提交的变化，只删文件。
    const tracked =
      (await git(raindownPaths(home).config, ['ls-files', '--error-unmatch', '--', repoPath(id)]))
        .code === 0
    let gone = false
    try {
      await unlink(abs)
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code !== 'ENOENT') {
        return fail(
          'failure',
          'role_remove_failed',
          `凭据已全部撤销，但角色文件还在（${principalFilePath(id)}），没能删除；请重试删除`,
        )
      }
      gone = true
    }
    if (!tracked) return ok(undefined)
    const committed = await commit(home, id, `role: 删除角色 ${id}`)
    if (!committed.ok && !gone) {
      return fail(
        'failure',
        'config_commit_failed',
        `凭据已全部撤销，角色文件已删除，但没能提交到 config 仓库；请运行 raindown doctor 检查`,
      )
    }
    return ok(undefined)
  })
}
