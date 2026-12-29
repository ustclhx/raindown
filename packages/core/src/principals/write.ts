import { randomUUID } from 'node:crypto'
import { linkSync, unlinkSync } from 'node:fs'
import { mkdir, unlink, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { isDeepStrictEqual } from 'node:util'
import { stringify } from 'yaml'
import { rulesConfigProblems } from '../automation/config.ts'
import { parseYaml, readRegularFile } from '../deliverables/load.ts'
import { git, gitCommit, raindownAuthor } from '../git.ts'
import { raindownPaths } from '../home.ts'
import { EMPTY_KNOWLEDGE, knowledgeSnapshots } from '../kb/knowledge.ts'
import { redactSecrets } from '../ledger/redact.ts'
import { replaceFile } from '../replace-file.ts'
import { fail, ok, type Result } from '../result.ts'
import { UNRECORDED_CHECK, unrecorded, unstage } from '../unrecorded.ts'
import { problemsText } from '../validation-issue.ts'
import { unusableWorkspaceText } from '../workspaces.ts'
import { withWriteLock } from '../write/lock.ts'
import { principalFile } from './file.ts'
import {
  checkPrincipalFile,
  inspectPrincipalsDir,
  PRINCIPAL_FILE_MAX_BYTES,
  PRINCIPALS_SUBDIR,
  type PrincipalProblem,
  principalFilePath,
  principalIdProblems,
  principalOf,
  workspaceRefs,
} from './load.ts'
import { roleFileConflicts } from './permits.ts'
import {
  PRINCIPAL_NAME_MAX,
  type Principal,
  type PrincipalKind,
  type WakeConfig,
  wakeConfigOf,
} from './types.ts'
import {
  WAKE_KNOWN_SECRET_MESSAGE,
  wakeHasKnownSecret,
  wakeSecretMessage,
  wakeSecretRules,
} from './wake.ts'

/**
 * 角色文件的写入（add-role-claims D2）：只经中枢的角色管理（网页角色页与 `raindown role add|edit|remove`）。
 *
 * - 新建排他写入；改写先写临时文件再改名；写完在 `config/` 仓库提交（与 `raindown init` 相同的提交方式，
 *   提交失败时恢复原文件）；
 * - 校验项目都存在（`unknown_workspace`）；
 * - 类别只在与已有依据冲突时不能改（`role_kind_immutable`）；能不能读外部内容修改时一律不能改，与依据不一致时
 *   新建也拒绝（`invalid_role`，add-observations-and-triage D11）。依据由调用方给出：登记表里这个标识的签发记录
 *   （含已撤销的）与账本里用角色凭据写入的事实；不读今天的角色文件推断历史。
 *
 * 中枢内角色文件与凭据的写入在调用方的同一条写入队列里串行执行，这里不另加锁；
 * 提交 `config/` 仓库沿用与其他配置写入相同的写锁。
 *
 * 不动使用者在 config 仓库里自己的改动：写入前这个角色文件有已暂存的改动就停下（`role_file_staged`），
 * 提交只带这一个路径，其他文件的暂存内容保留；仓库检查不了时报 `config_check_failed`，不当成"没提交过"。
 */

const RULE_DELIVERABLE_TEXT =
  '规则不再收 deliverable，去掉它：别的要求写成一页做法，用 playbook 写那一页的名字'

/** 新建或修改角色时可填的内容（标识另给）。 */
export interface PrincipalInput {
  name?: string | undefined
  kind?: string | undefined
  workspaces?: string[] | undefined
  can?: string[] | undefined
  claim_minutes?: number | undefined
  /** 同时最多做几张（add-bot-connect D13）；不给就保持文件里的样子，没写的不补写。 */
  max_active?: number | undefined
  /** 用的是什么模型（add-flows D7）；不给就保持文件里的样子，空文字清除这一项。 */
  model?: string | undefined
  /**
   * 能不能读外部内容（add-observations-and-triage D11）：只在新建时定下；修改时给出与文件不同的值一律
   * `invalid_role`（要换就新建一个角色）。
   */
  reads_external?: boolean | undefined
  /**
   * 叫醒方式（add-bot-access D7），由 `applyWakeEdit` 算出：`undefined` 保持文件里原有的值，
   * `null` 清除（自己来），其余整体写入。
   */
  wake?: WakeConfig | null | undefined
  /**
   * 自动化规则（add-observations-and-triage D9）：整组替换；空数组清除。`undefined` 保持文件里原有的规则。
   * 写入时逐条核对引用的数据源、项目和交付约定。
   */
  automation?: unknown[] | undefined
}

/**
 * 这个标识已有依据固定下来的事实（类别与能不能读外部内容，add-role-claims D2；add-observations-and-triage D11）：
 * 登记表里的签发记录（含已撤销的）与账本里用角色凭据写入的事实；没有依据时为 null。
 */
export type RoleEvidence = (id: string) => { kind: PrincipalKind; reads_external: boolean } | null

/** 改 `reads_external` 或与已固定的值不一致时的说明（官方入口一律 `invalid_role`）。 */
export const READS_EXTERNAL_FIXED_MESSAGE =
  '能不能读外部内容在建角色时定下，之后不能改；要换就新建一个角色'

const HEADER = '# 角色：能领任务的身份。改这个文件立即生效。\n'

/** 显示名被遮蔽后长度不合格时的说明（不附原名）。 */
const REDACTED_NAME_MESSAGE =
  '显示名中疑似密钥的部分已被遮蔽，处理后须为 1–40 个字。请换一个不含密钥的名字。'

const invalid = (id: string, problems: PrincipalProblem[]): Result<never> =>
  fail('failure', 'invalid_role', `角色 ${redactSecrets(id)} 写得不对：${problemsText(problems)}`, {
    problems,
  })

const kindImmutable = (id: string, fixed: PrincipalKind): Result<never> =>
  fail(
    'failure',
    'role_kind_immutable',
    `角色 ${id} 已经按"${fixed === 'human' ? '人带着的 agent' : '自动化'}"签发过凭据或用凭据写过记录，类别不能再改`,
    { kind: fixed },
  )

const repoPath = (id: string) => `${PRINCIPALS_SUBDIR}/${id}.yaml`

/** 叫醒方式按固定的键顺序写出（与文档示例一致）。 */
const renderWake = (wake: WakeConfig) =>
  'url' in wake
    ? {
        url: wake.url,
        ...(wake.authorization === undefined ? {} : { authorization: wake.authorization }),
        ...(wake.headers === undefined ? {} : { headers: wake.headers }),
        ...(wake.body === undefined ? {} : { body: wake.body }),
        pickup_minutes: wake.pickup_minutes,
      }
    : { command: wake.command, pickup_minutes: wake.pickup_minutes }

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
      ...(principal.max_active === undefined ? {} : { max_active: principal.max_active }),
      ...(principal.model === undefined ? {} : { model: principal.model }),
      ...(principal.reads_external ? { reads_external: true } : {}),
      ...(principal.wake === undefined ? {} : { wake: renderWake(principal.wake) }),
      ...(principal.automation === undefined || principal.automation.length === 0
        ? {}
        : { automation: principal.automation }),
    })
  )
}

/**
 * 渲染出要写的完整文件，并按最终字节数核对角色文件的上限（D7）：输入合法的叫醒命令转义后可能远大于输入，
 * 超限就拒绝，调用方此时还没动文件和 `config/` 提交。
 */
function renderChecked(id: string, principal: Principal): Result<string> {
  const text = render(principal)
  const bytes = Buffer.byteLength(text, 'utf8')
  if (bytes <= PRINCIPAL_FILE_MAX_BYTES) return ok(text)
  const command = principal.wake !== undefined && 'command' in principal.wake
  const rules = (principal.automation?.length ?? 0) > 0
  return invalid(id, [
    {
      path: command && !rules ? 'wake.command' : '',
      message: rules
        ? `写出的角色文件有 ${bytes} 字节，超过 ${PRINCIPAL_FILE_MAX_BYTES / 1024} KiB（${PRINCIPAL_FILE_MAX_BYTES} 字节）：请缩短规则的目标文字、减少规则，或缩短通知命令（控制字符写进文件时会被转义成好几倍长）`
        : command
          ? `通知命令转义后太长：写出的角色文件有 ${bytes} 字节，会超过 ${PRINCIPAL_FILE_MAX_BYTES / 1024} KiB，请缩短命令参数（控制字符写进文件时会被转义成好几倍长）`
          : `写出的角色文件有 ${bytes} 字节，会超过 ${PRINCIPAL_FILE_MAX_BYTES / 1024} KiB`,
    },
  ])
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
  evidence: RoleEvidence,
  mode: 'create' | 'edit',
): Promise<Result<Principal>> {
  const idProblems = principalIdProblems(id)
  if (idProblems.length > 0) return invalid(id, idProblems)
  const raw: Record<string, unknown> = { owner: 'user', can: [], ...base }
  // 修改时 reads_external 只能保持原值（D11）：给了不同的值直接拒绝，不看文件别处的问题。
  if (mode === 'edit' && input.reads_external !== undefined) {
    const current = base.reads_external === true
    if (input.reads_external !== current) {
      return invalid(id, [{ path: 'reads_external', message: READS_EXTERNAL_FIXED_MESSAGE }])
    }
  }
  for (const [key, value] of Object.entries(input)) {
    if (key !== 'wake' && key !== 'automation' && value !== undefined) raw[key] = value
  }
  if (input.model !== undefined && input.model.trim() === '') delete raw.model
  // 自动化规则整组替换；空数组清除这一项（写回时不写出）。
  if (input.automation !== undefined) {
    if (input.automation.length === 0) delete raw.automation
    else raw.automation = input.automation
  }
  // 叫醒方式：没给保持原文件里的值（改其他字段时原样保留），null 清除，其余整体替换。
  if (input.wake === null) delete raw.wake
  else if (input.wake !== undefined) raw.wake = input.wake
  // 显示名是自由文本：写进角色文件前遮蔽疑似密钥（与凭据备注同一套规则），再按长度核对。
  // 处理合并后的值：修改时没给名字，原文件里手写、还没遮蔽的名字也不会原样写回。
  let nameRedacted = false
  if (typeof raw.name === 'string') {
    const redacted = redactSecrets(raw.name)
    // 只有原名长度合格、遮蔽之后才不合格时，才换成说明遮蔽的提示（不附原名）。
    const before = Array.from(raw.name).length
    nameRedacted = redacted !== raw.name && before >= 1 && before <= PRINCIPAL_NAME_MAX
    raw.name = redacted
  }
  // 模型是要逐字比较的，不能像显示名那样遮蔽后写进去：疑似密钥就不收，说明不回显。
  if (typeof raw.model === 'string' && redactSecrets(raw.model) !== raw.model)
    return invalid(id, [{ path: 'model', message: '写的模型疑似含有密钥，请只写模型的名字' }])
  const parsed = principalFile.safeParse(raw)
  if (!parsed.success) {
    // 格式问题按字段逐条报告；项目是否存在另按 unknown_workspace 报。
    const checked = checkPrincipalFile(raw, [], home)
    const problems = checked.ok ? [] : checked.problems
    return invalid(
      id,
      nameRedacted
        ? problems.map((p) => (p.path === 'name' ? { ...p, message: REDACTED_NAME_MESSAGE } : p))
        : problems,
    )
  }
  // 能力冲突（P1、P8 的文件部分，add-observations-and-triage D11）：与手改文件的校验同一个判断。
  const conflicts = roleFileConflicts({
    ...parsed.data,
    automation_rules: parsed.data.automation?.length ?? 0,
  })
  if (conflicts.length > 0) return invalid(id, conflicts)
  // 地址与命令里不能有已登记的密钥值，也不能有疑似密钥（D7）：说明不回显命中的值。
  if (parsed.data.wake !== undefined) {
    const wake = wakeConfigOf(parsed.data.wake)
    if (wakeHasKnownSecret(wake)) {
      return invalid(id, [{ path: 'wake', message: WAKE_KNOWN_SECRET_MESSAGE }])
    }
    const rules = wakeSecretRules(wake)
    if (rules.length > 0) return invalid(id, [{ path: 'wake', message: wakeSecretMessage(rules) }])
  }
  const refs = await workspaceRefs(home)
  const missing = parsed.data.workspaces.filter((ref) => !refs.includes(ref))
  if (missing.length > 0) {
    return fail('failure', 'unknown_workspace', unusableWorkspaceText(home, missing), {
      workspaces: missing,
    })
  }
  // 自动化规则（D9）：逐条核对引用的数据源、项目与做法页。
  const rules = parsed.data.automation ?? []
  // 升级前留下的旧写法不执行，但不挡着改这个角色别的设置；这次重新写规则才拒绝（add-playbook-flows F10）。
  const kept = input.automation === undefined
  const old = rules.flatMap((r, i) =>
    kept || r.then.deliverable === undefined
      ? []
      : [{ path: `automation.${i}.then.deliverable`, message: RULE_DELIVERABLE_TEXT }],
  )
  const facts = {
    home,
    workspaces: refs,
    knowledge: rules.some((r) => r.then.playbook !== undefined)
      ? await knowledgeSnapshots(raindownPaths(home).brain).take()
      : EMPTY_KNOWLEDGE,
  }
  const ruleProblems = [
    ...old,
    ...rulesConfigProblems({ id, ...parsed.data }, rules, facts)
      .filter((p) => !(kept && (p.code === 'always_retired' || p.code === 'deliverable_missing')))
      .filter((p) => !old.some((o) => o.path === p.path))
      .map(({ path, message }) => ({ path, message })),
  ]
  if (ruleProblems.length > 0) return invalid(id, ruleProblems)
  const fixed = evidence(id)
  if (fixed !== null && fixed.kind !== parsed.data.kind) return kindImmutable(id, fixed.kind)
  // 从第一次签发凭据起固定（D11）：与依据不一致时，新建（同名重建）和修改都拒绝。
  if (fixed !== null && fixed.reads_external !== parsed.data.reads_external) {
    return invalid(id, [{ path: 'reads_external', message: READS_EXTERNAL_FIXED_MESSAGE }])
  }
  return ok(principalOf(id, parsed.data))
}

/** 在 config 仓库提交一个角色文件的变化（新增、修改或删除）。 */
const commit = (home: string, id: string, message: string) =>
  gitCommit(raindownPaths(home).config, {
    paths: [repoPath(id)],
    author: raindownAuthor('user'),
    message,
  })

const config = (home: string) => raindownPaths(home).config

const checkFailed = (id: string): Result<never> =>
  fail(
    'failure',
    'config_check_failed',
    `没能检查 config 仓库里角色 ${id} 的状态，没有改动任何文件。${UNRECORDED_CHECK}`,
  )

/**
 * 写入前的仓库核对：这个角色文件有已暂存的改动时停下，免得写入或失败后的恢复把暂存内容覆盖掉。
 * 写入后提交失败时用 `git reset -- <路径>` 恢复索引，正因为这里保证了写入前索引与 HEAD 一致。
 */
async function stagedGuard(home: string, id: string): Promise<Result<void>> {
  // config 自己的仓库不可用时 Git 会向上找到别的仓库：先确认工作目录就是仓库根。
  const root = await git(config(home), ['rev-parse', '--show-prefix'])
  if (root.code !== 0 || root.stdout.trim() !== '') return checkFailed(id)
  const r = await git(config(home), ['diff', '--cached', '--quiet', '--', repoPath(id)])
  if (r.code === 0) return ok(undefined)
  if (r.code === 1) {
    return fail(
      'failure',
      'role_file_staged',
      `这个角色文件有已暂存的改动，请先提交或取消暂存后再试（${principalFilePath(id)}）`,
    )
  }
  return checkFailed(id)
}

/** 这个角色文件在 HEAD 里的内容；HEAD 里没有为 null。仓库检查失败返回错误，不当成"没提交过"。 */
async function headContent(home: string, id: string): Promise<Result<string | null>> {
  const listed = await git(config(home), ['ls-tree', '--name-only', 'HEAD', '--', repoPath(id)])
  if (listed.code !== 0) return checkFailed(id)
  if (listed.stdout.trim() === '') return ok(null)
  const shown = await git(config(home), ['show', `HEAD:${repoPath(id)}`])
  if (shown.code !== 0) return checkFailed(id)
  return ok(shown.stdout)
}

/**
 * 删除前能预先发现的冲突（D2：尽量在撤销凭据之前发现）：角色目录不能用、文件有已暂存的改动、仓库检查不了。
 * 不加锁，删除时在写锁里还会再核对一次。
 */
export async function checkPrincipalRemovable(home: string, id: string): Promise<Result<void>> {
  const dir = dirReady(home)
  if (!dir.ok) return dir
  const staged = await stagedGuard(home, id)
  if (!staged.ok) return staged
  const head = await headContent(home, id)
  return head.ok ? ok(undefined) : head
}

const changed = (id: string): Result<never> =>
  fail(
    'failure',
    'role_write_failed',
    `角色文件在操作期间有变化，已保留现场，请检查 ${principalFilePath(id)} 后重试`,
  )

/**
 * 撤下没提交成功的改动：只还原自己写下的内容（新建时删掉、修改时放回原文），并把这一项的索引恢复成 HEAD
 * （写入前已核对两者一致）。文件已经不是这次写下的内容（使用者或别的编辑器在这期间改过）时不碰它，
 * 如实说明保留了现场。
 */
async function restore(
  home: string,
  id: string,
  abs: string,
  before: string | null,
  written: string,
): Promise<Result<never>> {
  const clean = await unstage(config(home), [repoPath(id)])
  const failed = () =>
    unrecorded(
      'partial',
      `角色 ${id} 没能记进 config 的历史，也没能完整撤回；请先看一眼 ${principalFilePath(id)} 对不对`,
    )
  if (!dirReady(home).ok) return failed()
  try {
    const current = readRegularFile(abs, PRINCIPAL_FILE_MAX_BYTES)
    if (current.kind !== 'text' || current.text !== written) return failed()
    if (before === null) unlinkSync(abs)
    else replaceFile(abs, before)
  } catch {
    return failed()
  }
  return clean ? commitFailed(id) : failed()
}

const commitFailed = (id: string): Result<never> =>
  unrecorded('undone', `角色 ${id} 没能记进 config 的历史，改动已撤回，和原来一样`)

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
  evidence: RoleEvidence,
): Promise<Result<Principal>> {
  const prepared = await prepare(home, id, {}, input, evidence, 'create')
  if (!prepared.ok) return prepared
  const dir = dirReady(home)
  if (!dir.ok) return dir
  return withWriteLock(home, async () => {
    const staged = await stagedGuard(home, id)
    if (!staged.ok) return staged
    const head = await headContent(home, id)
    if (!head.ok) return head
    const rendered = renderChecked(id, prepared.data)
    if (!rendered.ok) return rendered
    const text = rendered.data
    await mkdir(dir.data, { recursive: true })
    const abs = join(dir.data, `${id}.yaml`)
    // 先写完临时文件再用硬链接排他发布：写到一半出错也不会留下半份角色文件，已有同名文件时不覆盖。
    const tmp = join(dir.data, `.${id}.yaml.raindown-${randomUUID()}.tmp`)
    try {
      await writeFile(tmp, text, { flag: 'wx' })
      if (!dirReady(home).ok) return changed(id)
      linkSync(tmp, abs)
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code === 'EEXIST') {
        return fail('failure', 'role_exists', `角色 ${id} 已经存在（${principalFilePath(id)}）`)
      }
      return fail('failure', 'role_write_failed', `没能写入角色文件 ${principalFilePath(id)}`)
    } finally {
      await unlink(tmp).catch(() => {})
    }
    // 写入后与 HEAD 一致（例如恢复手动移走的原角色）：没有可提交的变化，直接成功。
    if (head.data === text) return ok(prepared.data)
    const committed = await commit(home, id, `role: 新建角色 ${id}`)
    if (committed.ok) return ok(prepared.data)
    return restore(home, id, abs, null, text)
  })
}

/**
 * 读现有文件的原始内容（YAML 对象）。与加载用同一套读法（普通文件、16 KiB 上限、UTF-8）；
 * 能读出文本但 YAML 本身不合法时也尽量取出，让修改能把它改对。
 */
function rawOf(
  id: string,
  abs: string,
): Result<{ text: string; value: Record<string, unknown> } | null> {
  const file = readRegularFile(abs, PRINCIPAL_FILE_MAX_BYTES)
  if (file.kind === 'absent') return ok(null)
  if (file.kind !== 'text') {
    const message =
      file.kind === 'too_large'
        ? `文件超过 ${PRINCIPAL_FILE_MAX_BYTES} 字节`
        : '文件不是 UTF-8 文本'
    return invalid(id, [{ path: '', message: `${message}，请手动修正 ${principalFilePath(id)}` }])
  }
  const text = file.text
  const yaml = parseYaml(text, '角色文件')
  const value =
    yaml.ok && yaml.value !== null && typeof yaml.value === 'object' && !Array.isArray(yaml.value)
      ? (yaml.value as Record<string, unknown>)
      : {}
  return ok({ text, value })
}

/** 修改角色：没有这个角色返回 `role_not_found`；返回修改前后的角色（修改前的文件不合法时为 null）。 */
export async function editPrincipal(
  home: string,
  id: string,
  input: PrincipalInput,
  evidence: RoleEvidence,
  /** 只核能不能改，什么都不写：几个角色要一起改时先全部核过。 */
  checkOnly = false,
): Promise<Result<{ before: Principal | null; after: Principal }>> {
  const dir = dirReady(home)
  if (!dir.ok) return dir
  const abs = join(dir.data, `${id}.yaml`)
  return withWriteLock(home, async () => {
    const read = principalIdProblems(id).length > 0 ? ok(null) : rawOf(id, abs)
    if (!read.ok) return read
    const current = read.data
    if (!current) return fail('failure', 'role_not_found', `没有角色 ${redactSecrets(id)}`)
    const before = principalFile.safeParse(current.value)
    const prepared = await prepare(home, id, current.value, input, evidence, 'edit')
    if (!prepared.ok) return prepared
    const result = {
      before: before.success ? principalOf(id, before.data) : null,
      after: prepared.data,
    }
    const staged = await stagedGuard(home, id)
    if (!staged.ok) return staged
    // 值都没变就不写：重写一遍会丢掉手写的注释，还会把别人没存进历史的改动一起带走。
    if (isDeepStrictEqual(result.before, result.after)) return ok(result)
    const rendered = renderChecked(id, prepared.data)
    if (!rendered.ok) return rendered
    if (checkOnly) return ok(result)
    const text = rendered.data
    // 区分"要不要写文件"和"要不要提交"：工作区和 HEAD 都已是目标内容时什么都不做；
    // 目标等于 HEAD、工作区被手改过时写回文件，不提交（没有可提交的变化）。
    const head = await headContent(home, id)
    if (!head.ok) return head
    if (text === current.text && head.data === text) return ok(result)
    try {
      // 发布前再核一次原文件：读取之后被手改了就不覆盖。
      const same = () => {
        const latest = dirReady(home).ok ? readRegularFile(abs, PRINCIPAL_FILE_MAX_BYTES) : null
        return latest?.kind === 'text' && latest.text === current.text
      }
      if (!replaceFile(abs, text, same)) return changed(id)
    } catch {
      return fail('failure', 'role_write_failed', `没能写入角色文件 ${principalFilePath(id)}`)
    }
    if (head.data === text) return ok(result)
    const committed = await commit(home, id, `role: 修改角色 ${id}`)
    if (!committed.ok) return restore(home, id, abs, current.text, text)
    return ok(result)
  })
}

/**
 * 删除角色文件并提交。凭据必须已由调用方全部撤销并落盘（D2 的删除次序）；
 * 这里失败时如实说明"凭据已全部撤销，角色文件还在 / 没提交"。
 * HEAD 里没有、也没暂存的手写文件删掉后没有可提交的变化，只删文件；文件原本就不在但 HEAD 里有时照常提交删除。
 */
export async function removePrincipalFile(home: string, id: string): Promise<Result<void>> {
  const dir = dirReady(home)
  if (!dir.ok) return dir
  const abs = join(dir.data, `${id}.yaml`)
  const revokedButKept = (why: string): Result<never> =>
    fail(
      'failure',
      'role_remove_failed',
      `凭据已全部撤销，但角色文件还在（${principalFilePath(id)}）：${why}；处理后请重试删除`,
    )
  return withWriteLock(home, async () => {
    const staged = await stagedGuard(home, id)
    if (!staged.ok) return revokedButKept(staged.error.message)
    const head = await headContent(home, id)
    if (!head.ok) return revokedButKept(head.error.message)
    try {
      await unlink(abs)
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code !== 'ENOENT') return revokedButKept('没能删除')
    }
    if (head.data === null) return ok(undefined)
    const committed = await commit(home, id, `role: 删除角色 ${id}`)
    if (!committed.ok) {
      return unrecorded(
        'applied',
        '凭据已全部撤销，角色文件也已删除，只是这次删除没能记进 config 的历史',
      )
    }
    return ok(undefined)
  })
}
