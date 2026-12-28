import { existsSync, readdirSync } from 'node:fs'
import { join, relative } from 'node:path'
import { type AutomationRule, automationRules } from '../automation/schema.ts'
import {
  type DeliverablesDirState,
  inspectConfigSubdir,
  issuesToProblems,
  parseYaml,
  readRegularFile,
} from '../deliverables/load.ts'
import type { SpecProblem } from '../deliverables/types.ts'
import { raindownPaths } from '../home.ts'
import { redactSecrets } from '../ledger/redact.ts'
import { fail, ok, type Result } from '../result.ts'
import { problemsText } from '../validation-issue.ts'
import {
  brokenFileText,
  brokenWorkspaceFile,
  loadWorkspaces,
  loadWorkspacesSync,
} from '../workspaces.ts'
import { type PrincipalFile, principalFile } from './file.ts'
import { roleFileConflicts } from './permits.ts'
import { hasActCapability, type Principal, principalId, wakeConfigOf } from './types.ts'

/**
 * 角色文件的读取（add-role-claims D2）：`config/principals/<标识>.yaml`。
 *
 * 读法照搬交付约定：`config/principals` 这一级不是符号链接、真实位置在本数据目录的 `config/` 下；
 * 文件用 lstat 判定，链接、目录、其他类型按"不存在"处理；不超过 16 KiB；YAML 禁用别名。
 * 每次都现读，不缓存：改文件下一次调用就生效。不合法时逐字段报告问题，说明里不带文件内容。
 */

export const PRINCIPALS_SUBDIR = 'principals'
export const PRINCIPAL_FILE_MAX_BYTES = 16 * 1024

/** 角色文件的一条问题：字段路径（整份文件的问题为空串）与中文说明。 */
export type PrincipalProblem = SpecProblem

/** `config/principals` 目录的状况。 */
export const inspectPrincipalsDir = (home: string): DeliverablesDirState =>
  inspectConfigSubdir(home, PRINCIPALS_SUBDIR)

/** 角色文件相对数据目录的路径（出错说明里用）。 */
export const principalFilePath = (id: string) => `config/${PRINCIPALS_SUBDIR}/${id}.yaml`

const problem = (path: string, message: string): PrincipalProblem => ({ path, message })

/** 标识本身能不能用；不能用时返回问题。 */
export function principalIdProblems(id: string): PrincipalProblem[] {
  const parsed = principalId.safeParse(id)
  return parsed.success ? [] : parsed.error.issues.map((i) => problem('id', i.message))
}

/**
 * 校验一份角色文件的内容（YAML 转出来的值）：格式按 `principalFile`（strict），
 * 再核对能力冲突（P1：能读外部内容的角色不能开动手类能力，add-observations-and-triage D11），
 * 另核对每个项目都存在（`workspaces` 是当前登记的项目引用；没登记的到 `home` 里看是不是设置文件写坏了）。通过时补齐领取时长与 `reads_external` 的缺省值。
 */
export function checkPrincipalFile(
  raw: unknown,
  workspaces: readonly string[],
  home: string,
):
  | { ok: true; file: PrincipalFile }
  /** `projects_gone`：别的都对，只是写着的项目真的没有了。 */
  | ({ ok: false; projects_gone?: true } & InvalidFile) {
  const parsed = principalFile.safeParse(raw)
  if (!parsed.success)
    return {
      ok: false,
      // 不认识的设置项要点名才知道改哪里；名字里像密钥的部分遮掉。
      problems: issuesToProblems(parsed.error.issues, raw, principalFile).map((p) =>
        problem(redactSecrets(p.path), redactSecrets(p.message)),
      ),
    }
  const conflicts = roleFileConflicts({
    ...parsed.data,
    automation_rules: parsed.data.automation?.length ?? 0,
  })
  if (conflicts.length > 0) return { ok: false, problems: conflicts }
  const known = new Set(workspaces)
  const missing = parsed.data.workspaces.flatMap((ref, i) =>
    known.has(ref) ? [] : [unusableWorkspace(home, `workspaces.${i}`, ref)],
  )
  if (missing.length > 0)
    return {
      ok: false,
      ...mergeInvalid(missing),
      ...(missing.some((m) => m.blocked_by) ? {} : { projects_gone: true as const }),
    }
  return { ok: true, file: parsed.data }
}

/**
 * 一份文件的问题。`blocked_by` 有值时，问题全都出在它引用的那几个文件上（相对数据目录的路径），
 * 这份文件自己不用改：体检据此只报那一处。
 */
export interface InvalidFile {
  problems: SpecProblem[]
  blocked_by?: string[]
}

/** 引用了用不了的项目：设置文件写坏了的说改哪个文件，真的没有的才说"不存在"。 */
export function unusableWorkspace(home: string, path: string, ref: string): InvalidFile {
  const file = brokenWorkspaceFile(home, ref)
  return file === null
    ? {
        problems: [
          problem(path, `项目 ${ref} 不存在，请改成已有的项目，或先用 raindown ws create 新建`),
        ],
      }
    : { problems: [problem(path, brokenFileText(`项目 ${ref} `, file))], blocked_by: [file] }
}

/** 读取结果里只留下问题这几项。 */
export const invalidOf = ({ problems, blocked_by }: InvalidFile): InvalidFile => ({
  problems,
  ...(blocked_by === undefined ? {} : { blocked_by }),
})

function mergeInvalid(items: readonly InvalidFile[]): InvalidFile {
  const problems = items.flatMap((i) => i.problems)
  return items.every((i) => i.blocked_by)
    ? { problems, blocked_by: [...new Set(items.flatMap((i) => i.blocked_by ?? []))] }
    : { problems }
}

export const principalOf = (id: string, file: PrincipalFile): Principal => ({
  id,
  name: file.name,
  kind: file.kind,
  owner: file.owner,
  workspaces: [...file.workspaces],
  can: [...file.can],
  reads_external: file.reads_external,
  claim_minutes: file.claim_minutes,
  ...(file.max_active === undefined ? {} : { max_active: file.max_active }),
  ...(file.model === undefined ? {} : { model: file.model }),
  ...(file.wake === undefined ? {} : { wake: wakeConfigOf(file.wake) }),
  ...(file.automation === undefined ? {} : { automation: structuredClone(file.automation) }),
})

/** 一份角色文件的读取结果：不存在、不合法（逐条问题）或合法。 */
export type PrincipalRead =
  | { state: 'absent' }
  | ({ state: 'invalid' } & InvalidFile)
  | { state: 'ok'; principal: Principal }

/** 当前登记的项目引用；读不出时为空（所有项目都按不存在处理）。 */
export async function workspaceRefs(home: string): Promise<string[]> {
  const loaded = await loadWorkspaces(home)
  return loaded.ok ? loaded.data.workspaces.map((w) => w.ref) : []
}

/** 读一份角色文件。`workspaces` 缺省时现读当前登记的项目。 */
export async function readPrincipal(
  home: string,
  id: string,
  workspaces?: readonly string[],
): Promise<PrincipalRead> {
  return readPrincipalSync(home, id, workspaces ?? (await workspaceRefs(home)))
}

/** 当前登记的项目引用（同步读）；读不出时为空。 */
export function workspaceRefsSync(home: string): string[] {
  const loaded = loadWorkspacesSync(home)
  return loaded.ok ? loaded.data.workspaces.map((w) => w.ref) : []
}

/**
 * 同步读一份角色文件（add-observations-and-triage D10：自动化判定在写采样与写账本之间的同一段同步代码里现读）。
 * 读法与结果和 `readPrincipal` 相同。
 */
export function readPrincipalSync(
  home: string,
  id: string,
  workspaces: readonly string[],
): PrincipalRead {
  const raw = readPrincipalRaw(home, id)
  if (raw.state !== 'yaml') return raw
  const checked = checkPrincipalFile(raw.value, workspaces, home)
  if (!checked.ok) return { state: 'invalid', ...invalidOf(checked) }
  return { state: 'ok', principal: principalOf(id, checked.file) }
}

/** 读到 YAML 这一步：不存在、文件本身不合法，或解析出的值。 */
function readPrincipalRaw(
  home: string,
  id: string,
):
  | { state: 'absent' }
  | { state: 'invalid'; problems: PrincipalProblem[] }
  | { state: 'yaml'; value: unknown } {
  if (principalIdProblems(id).length > 0) return { state: 'absent' }
  const dir = inspectPrincipalsDir(home)
  if (dir.state !== 'ok') return { state: 'absent' }
  const file = readRegularFile(join(dir.path, `${id}.yaml`), PRINCIPAL_FILE_MAX_BYTES)
  switch (file.kind) {
    case 'absent':
      return { state: 'absent' }
    case 'too_large':
      return {
        state: 'invalid',
        problems: [problem('', `角色文件不能超过 ${PRINCIPAL_FILE_MAX_BYTES / 1024} KiB`)],
      }
    case 'not_utf8':
      return { state: 'invalid', problems: [problem('', '角色文件不是 UTF-8 文本')] }
  }
  const yaml = parseYaml(file.text, '角色文件')
  if (!yaml.ok) return { state: 'invalid', problems: yaml.problems }
  return { state: 'yaml', value: yaml.value }
}

/**
 * 自动化判定用：全部角色文件的同步读取结果（按文件名排序）。文件不合法时仍尽量取出它写的规则
 * （`automation` 单独能通过规则模式时），判定据此记"配置有问题"（D9：手改的文件在触发时现查）。
 */
export type PrincipalAutomationEntry =
  | { id: string; ok: true; principal: Principal }
  | {
      id: string
      ok: false
      problems: PrincipalProblem[]
      /** 文件里能单独读出的规则；读不出为空。 */
      automation: AutomationRule[]
      /** 文件里写的能力里有没有动手类的（判定"配置有问题"的原因用）。 */
      act: boolean
    }

export function readPrincipalsForAutomation(
  home: string,
  workspaces: readonly string[],
): PrincipalAutomationEntry[] {
  const dir = inspectPrincipalsDir(home)
  if (dir.state !== 'ok') return []
  const out: PrincipalAutomationEntry[] = []
  for (const file of readdirSync(dir.path).sort()) {
    if (!file.endsWith('.yaml') || file.startsWith('.')) continue
    const id = file.slice(0, -'.yaml'.length)
    if (principalIdProblems(id).length > 0) continue
    const raw = readPrincipalRaw(home, id)
    if (raw.state === 'absent') continue
    if (raw.state === 'invalid') {
      out.push({ id, ok: false, problems: raw.problems, automation: [], act: false })
      continue
    }
    const checked = checkPrincipalFile(raw.value, workspaces, home)
    if (checked.ok) {
      out.push({ id, ok: true, principal: principalOf(id, checked.file) })
      continue
    }
    const value =
      raw.value !== null && typeof raw.value === 'object' && !Array.isArray(raw.value)
        ? (raw.value as Record<string, unknown>)
        : {}
    const rules = automationRules.safeParse(value.automation)
    out.push({
      id,
      ok: false,
      problems: checked.problems,
      automation: rules.success ? rules.data : [],
      act:
        Array.isArray(value.can) &&
        hasActCapability(value.can.filter((item): item is string => typeof item === 'string')),
    })
  }
  return out
}

/**
 * 全部角色此刻的样子，分得清"不在了"和"这一刻读不出来"（add-flows D3）。`unreadable` 是文件还在、却读不出或不合法的
 * 那几个，含引用的项目读不出的，各写着要修哪几处；项目确实删了的不在里面：那是真的用不了。
 * 目录、项目登记本身读不出时谁也说不准，`whole` 写着是哪个目录。
 */
export function readPrincipalsNow(home: string): {
  principals: Principal[]
  unreadable: ReadonlyMap<string, readonly string[]>
  whole: string | null
} {
  const { workspaces } = raindownPaths(home)
  const unknown = (whole: string) => ({ principals: [], unreadable: new Map(), whole })
  const noRoles = '整个角色目录（config/principals）'
  try {
    const loaded = existsSync(workspaces) ? loadWorkspacesSync(home) : null
    if (!loaded?.ok) return unknown(`整个项目目录（${relative(home, workspaces)}）`)
    const dir = inspectPrincipalsDir(home)
    if (dir.state !== 'ok') return unknown(noRoles)
    const refs = loaded.data.workspaces.map((w) => w.ref)
    const principals: Principal[] = []
    const unreadable = new Map<string, readonly string[]>()
    for (const file of readdirSync(dir.path).sort()) {
      if (!file.endsWith('.yaml') || file.startsWith('.')) continue
      const id = file.slice(0, -'.yaml'.length)
      if (principalIdProblems(id).length > 0) continue
      const raw = readPrincipalRaw(home, id)
      if (raw.state === 'absent') continue
      const checked = raw.state === 'yaml' ? checkPrincipalFile(raw.value, refs, home) : null
      if (checked?.ok) principals.push(principalOf(id, checked.file))
      else if (!checked?.projects_gone)
        unreadable.set(
          id,
          checked?.blocked_by?.map((file) => `项目文件 ${file}`) ?? [
            `角色文件 ${principalFilePath(id)}`,
          ],
        )
    }
    return { principals, unreadable, whole: null }
  } catch {
    return unknown(noRoles)
  }
}

/**
 * 读取并校验一个角色。不存在（含标识不合法、目录不安全）返回 `role_not_found`；
 * 不合法返回 `invalid_role`，`details.problems` 逐条给出字段与说明。
 */
export async function loadPrincipal(home: string, id: string): Promise<Result<Principal>> {
  // 等项目列表读完才取角色文件，避免等待期间权限变更后仍用旧文件。
  return loadedOf(id, await readPrincipal(home, id, await workspaceRefs(home)))
}

/** 与 `loadPrincipal` 相同的结果，同步读：等待都结束之后、写之前再核一次用（add-task-sharing-rules D8）。 */
export const loadPrincipalSync = (home: string, id: string): Result<Principal> =>
  loadedOf(id, readPrincipalSync(home, id, workspaceRefsSync(home)))

function loadedOf(id: string, read: PrincipalRead): Result<Principal> {
  if (read.state === 'ok') return ok(read.principal)
  if (read.state === 'absent') {
    // 标识可能是请求里随手填的文字：错误说明按展示文本遮蔽（查询仍用原标识）。
    const shown = redactSecrets(id)
    return fail('failure', 'role_not_found', `没有角色 ${shown}（${principalFilePath(shown)}）`)
  }
  return fail(
    'failure',
    'invalid_role',
    `角色文件 ${principalFilePath(id)} 有问题：${problemsText(read.problems)}`,
    { problems: read.problems },
  )
}

/** 体检与角色列表用：目录里一个角色文件的加载结果。 */
export type PrincipalListEntry =
  | { file: string; id: string; ok: true; principal: Principal }
  | ({ file: string; id: string | null; ok: false } & InvalidFile)

/**
 * 列出 `config/principals/` 下每个 `.yaml` 文件是否合法（按文件名排序）。
 * 目录不安全或不存在时不列文件；链接、子目录等不是普通文件的条目标为未读取。
 */
export async function listPrincipals(
  home: string,
): Promise<{ dir: DeliverablesDirState; entries: PrincipalListEntry[] }> {
  const dir = inspectPrincipalsDir(home)
  if (dir.state !== 'ok') return { dir, entries: [] }
  const workspaces = await workspaceRefs(home)
  const entries: PrincipalListEntry[] = []
  for (const file of readdirSync(dir.path).sort()) {
    if (!file.endsWith('.yaml') || file.startsWith('.')) continue
    const id = file.slice(0, -'.yaml'.length)
    const idProblems = principalIdProblems(id)
    if (idProblems.length > 0) {
      entries.push({
        file,
        id: null,
        ok: false,
        problems: [problem('', '文件名不是合法的角色标识'), ...idProblems],
      })
      continue
    }
    const read = await readPrincipal(home, id, workspaces)
    if (read.state === 'ok') entries.push({ file, id, ok: true, principal: read.principal })
    else
      entries.push({
        file,
        id,
        ok: false,
        ...(read.state === 'invalid'
          ? invalidOf(read)
          : { problems: [problem('', '不是普通文件（链接、目录都不读取），已忽略')] }),
      })
  }
  return { dir, entries }
}
