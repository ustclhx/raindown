import { readdirSync } from 'node:fs'
import { join } from 'node:path'
import {
  type DeliverablesDirState,
  inspectConfigSubdir,
  issuesToProblems,
  parseYaml,
  readRegularFile,
} from '../deliverables/load.ts'
import type { SpecProblem } from '../deliverables/types.ts'
import { redactSecrets } from '../ledger/redact.ts'
import { fail, ok, type Result } from '../result.ts'
import { loadWorkspaces } from '../workspaces.ts'
import { roleFileConflicts } from './permits.ts'
import {
  type Principal,
  type PrincipalFile,
  principalFile,
  principalId,
  wakeConfigOf,
} from './types.ts'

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
 * 另核对每个项目都存在（`workspaces` 是当前登记的项目引用）。通过时补齐领取时长与 `reads_external` 的缺省值。
 */
export function checkPrincipalFile(
  raw: unknown,
  workspaces: readonly string[],
): { ok: true; file: PrincipalFile } | { ok: false; problems: PrincipalProblem[] } {
  const parsed = principalFile.safeParse(raw)
  if (!parsed.success) return { ok: false, problems: issuesToProblems(parsed.error.issues, raw) }
  const conflicts = roleFileConflicts(parsed.data)
  if (conflicts.length > 0) return { ok: false, problems: conflicts }
  const known = new Set(workspaces)
  const missing = parsed.data.workspaces.flatMap((ref, i) =>
    known.has(ref) ? [] : [problem(`workspaces.${i}`, `项目 ${ref} 不存在`)],
  )
  if (missing.length > 0) return { ok: false, problems: missing }
  return { ok: true, file: parsed.data }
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
  ...(file.wake === undefined ? {} : { wake: wakeConfigOf(file.wake) }),
})

/** 一份角色文件的读取结果：不存在、不合法（逐条问题）或合法。 */
export type PrincipalRead =
  | { state: 'absent' }
  | { state: 'invalid'; problems: PrincipalProblem[] }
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
  const checked = checkPrincipalFile(yaml.value, workspaces ?? (await workspaceRefs(home)))
  if (!checked.ok) return { state: 'invalid', problems: checked.problems }
  return { state: 'ok', principal: principalOf(id, checked.file) }
}

const describe = (problems: readonly PrincipalProblem[]) =>
  problems.map((p) => (p.path ? `${p.path}：${p.message}` : p.message)).join('；')

/**
 * 读取并校验一个角色。不存在（含标识不合法、目录不安全）返回 `role_not_found`；
 * 不合法返回 `invalid_role`，`details.problems` 逐条给出字段与说明。
 */
export async function loadPrincipal(home: string, id: string): Promise<Result<Principal>> {
  // 等项目列表读完才取角色文件，避免等待期间权限变更后仍用旧文件。
  const read = await readPrincipal(home, id, await workspaceRefs(home))
  if (read.state === 'ok') return ok(read.principal)
  if (read.state === 'absent') {
    // 标识可能是请求里随手填的文字：错误说明按展示文本遮蔽（查询仍用原标识）。
    const shown = redactSecrets(id)
    return fail('failure', 'role_not_found', `没有角色 ${shown}（${principalFilePath(shown)}）`)
  }
  return fail(
    'failure',
    'invalid_role',
    `角色文件 ${principalFilePath(id)} 有问题：${describe(read.problems)}`,
    { problems: read.problems },
  )
}

/** 体检与角色列表用：目录里一个角色文件的加载结果。 */
export type PrincipalListEntry =
  | { file: string; id: string; ok: true; principal: Principal }
  | { file: string; id: string | null; ok: false; problems: PrincipalProblem[] }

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
        problems:
          read.state === 'invalid'
            ? read.problems
            : [problem('', '不是普通文件（链接、目录都不读取），已忽略')],
      })
  }
  return { dir, entries }
}
