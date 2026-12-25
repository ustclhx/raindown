import { randomUUID } from 'node:crypto'
import { linkSync, lstatSync, renameSync, unlinkSync, writeFileSync } from 'node:fs'
import { mkdir, readdir, unlink, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { isDeepStrictEqual } from 'node:util'
import { stringify } from 'yaml'
import { issuesToProblems, parseYaml, readRegularFile } from '../deliverables/load.ts'
import { git, gitCommit, raindownAuthor } from '../git.ts'
import { raindownPaths } from '../home.ts'
import { redactSecrets } from '../ledger/redact.ts'
import {
  inspectPrincipalsDir,
  PRINCIPAL_FILE_MAX_BYTES,
  principalFilePath,
  readPrincipal,
  workspaceRefs,
} from '../principals/load.ts'
import { readsExternalMatches, sourceWriterProblem } from '../principals/permits.ts'
import { fail, ok, type Result } from '../result.ts'
import { problemsText } from '../validation-issue.ts'
import { brokenFileText, unusableWorkspaceText } from '../workspaces.ts'
import { withWriteLock } from '../write/lock.ts'
import { UNRECORDED_CHECK, unrecorded, unrecordedOutcome, unstage } from '../write/unrecorded.ts'
import {
  inspectSourcesDir,
  SOURCES_SUBDIR,
  type SourceProblem,
  sourceFilePath,
  sourceIdProblems,
} from './load.ts'
import {
  type DataSource,
  dataSourceOf,
  SOURCE_FILE_MAX_BYTES,
  type SourceFile,
  sourceFile,
} from './schema.ts'

/**
 * 数据源文件的官方写入（add-observations-and-triage D2）：网页数据源页、`raindown source add|edit|remove`
 * 与本人专用接口都走这里，写法照 `principals/write.ts`：
 *
 * - 新建排他写入；改写先写临时文件再改名；写完在 `config/` 仓库只提交这一个路径，提交失败时恢复原文件和索引；
 * - 跨文件检查：项目存在；写入名单里的角色存在、能进这个项目、开了 `data_put`；外部数据源的写入者都能读外部内容、
 *   内部的都不能（P6、P7）；不满足返回 `invalid_data_source`，文件与 `config/` 提交都不变；
 * - `workspace`、`origin` 登记后不能改（要换请新登记一个数据源）；
 * - 删除：调用方先撤销全部接入密钥（中枢的写入队列里），再调 `removeSourceFile`；被规则引用时 `source_in_use`。
 *
 * 写入成功的返回值就是"官方写入完成"的时刻：中枢在这之后做配置核对（第 3 节接）。
 * 中枢里所有数据源与角色文件的写入排在登记表的同一条写入队列里串行，这里不另加锁；提交 `config/` 仓库沿用写锁。
 */

/** 跨文件检查要用的、文件里读不到的事实。 */
export interface SourceWriteChecks {
  /**
   * 这个角色第一次签发凭据时定下的"能不能读外部内容"（D11），由中枢的证据函数给出；还没签发过为 null。
   * 没有证据时按角色文件里的值判；有证据且与文件不一致时，这个写入者不合格。
   */
  readsExternal(roleId: string): boolean | null
}

const HEADER = '# 数据源：数据从哪来、归哪个项目、存多久、谁能写。只有使用者本人能改。\n'

const invalid = (message: string, problems: SourceProblem[]): Result<never> =>
  fail('failure', 'invalid_data_source', message, { problems })

const invalidFile = (id: string, problems: SourceProblem[]) =>
  invalid(`数据源 ${redactSecrets(id)} 写得不对：${problemsText(problems)}`, problems)

/** 换项目或来源的固定说明（D2）。 */
export const SOURCE_IDENTITY_FIXED = '要换项目或来源，请新登记一个数据源'

const repoPath = (id: string) => `${SOURCES_SUBDIR}/${id}.yaml`
const config = (home: string) => raindownPaths(home).config

/** 按固定的键顺序写出文件（与文档示例一致）。 */
function render(file: SourceFile): string {
  const probe = file.probe
  return (
    HEADER +
    stringify({
      name: file.name,
      workspace: file.workspace,
      origin: file.origin,
      retention_days: file.retention_days,
      max_samples: file.max_samples,
      ...(file.writers === undefined ? {} : { writers: file.writers }),
      ...(file.expect_every_minutes === undefined
        ? {}
        : { expect_every_minutes: file.expect_every_minutes }),
      ...(probe === undefined
        ? {}
        : {
            probe: {
              url: probe.url,
              every_minutes: probe.every_minutes,
              ...(probe.authorization === undefined ? {} : { authorization: probe.authorization }),
              ...(probe.expect_status === undefined ? {} : { expect_status: probe.expect_status }),
              ...(probe.expect_text === undefined ? {} : { expect_text: probe.expect_text }),
            },
          }),
    })
  )
}

/**
 * 校验要写出的内容：标识 → 格式 → 项目存在 → 写入名单 → 渲染后的字节数。通过时返回要写的文件与文字。
 * `raw` 是请求给出的整份内容（显示名里疑似密钥的部分先遮蔽）。
 */
async function prepare(
  home: string,
  id: string,
  raw: unknown,
  checks: SourceWriteChecks,
): Promise<Result<{ file: SourceFile; text: string }>> {
  const idProblems = sourceIdProblems(id)
  if (idProblems.length > 0) return invalidFile(id, idProblems)
  const value =
    raw !== null && typeof raw === 'object' && !Array.isArray(raw)
      ? { ...(raw as Record<string, unknown>) }
      : raw
  if (
    value !== null &&
    typeof value === 'object' &&
    typeof (value as { name?: unknown }).name === 'string'
  ) {
    const named = value as { name: string }
    named.name = redactSecrets(named.name)
  }
  const parsed = sourceFile.safeParse(value)
  if (!parsed.success)
    return invalidFile(id, issuesToProblems(parsed.error.issues, value, sourceFile))
  const file = parsed.data
  if (!(await workspaceRefs(home)).includes(file.workspace)) {
    return invalidFile(id, [
      { path: 'workspace', message: unusableWorkspaceText(home, [file.workspace]) },
    ])
  }
  const problems: SourceProblem[] = []
  for (const [i, writer] of (file.writers ?? []).entries()) {
    const read = await readPrincipal(home, writer)
    if (read.state === 'invalid') {
      problems.push({
        path: `writers.${i}`,
        message: brokenFileText(
          `写入者 ${writer} `,
          (read.blocked_by ?? [principalFilePath(writer)]).join('、'),
        ),
      })
      continue
    }
    const fixed = read.state === 'ok' ? checks.readsExternal(writer) : null
    if (read.state === 'ok' && !readsExternalMatches(read.principal.reads_external, fixed)) {
      problems.push({
        path: `writers.${i}`,
        message: `写入者 ${writer} 的角色文件里"能不能读外部内容"与第一次签发凭据时不一样，请把它改回去，要换就新建一个角色`,
      })
      continue
    }
    const why = sourceWriterProblem(
      file,
      writer,
      read.state === 'ok'
        ? {
            workspaces: read.principal.workspaces,
            can: read.principal.can,
            reads_external: read.principal.reads_external,
          }
        : null,
    )
    if (why) problems.push({ path: `writers.${i}`, message: why })
  }
  if (problems.length > 0) return invalidFile(id, problems)
  const text = render(file)
  if (Buffer.byteLength(text, 'utf8') > SOURCE_FILE_MAX_BYTES) {
    return invalidFile(id, [
      { path: '', message: `写出的数据源文件会超过 ${SOURCE_FILE_MAX_BYTES / 1024} KiB` },
    ])
  }
  return ok({ file, text })
}

const checkFailed = (id: string): Result<never> =>
  fail(
    'failure',
    'config_check_failed',
    `没能检查 config 仓库里数据源 ${id} 的状态，没有改动任何文件。${UNRECORDED_CHECK}`,
  )

const commitFailed = (id: string): Result<never> =>
  unrecorded('undone', `数据源 ${id} 没能记进 config 的历史，改动已撤回，和原来一样`)

/** 写入前的仓库核对：这个文件有已暂存的改动时停下，免得写入或失败后的恢复把暂存内容覆盖掉。 */
async function stagedGuard(home: string, id: string): Promise<Result<void>> {
  // config 自己的仓库不可用时 Git 会向上找到别的仓库：先确认工作目录就是仓库根。
  const root = await git(config(home), ['rev-parse', '--show-prefix'])
  if (root.code !== 0 || root.stdout.trim() !== '') return checkFailed(id)
  const r = await git(config(home), ['diff', '--cached', '--quiet', '--', repoPath(id)])
  if (r.code === 0) return ok(undefined)
  if (r.code === 1) {
    return fail(
      'failure',
      'source_file_staged',
      `这个数据源文件有已暂存的改动，请先提交或取消暂存后再试（${sourceFilePath(id)}）`,
    )
  }
  return checkFailed(id)
}

/** 这个文件在 HEAD 里的内容；HEAD 里没有为 null。仓库检查失败返回错误。 */
async function headContent(home: string, id: string): Promise<Result<string | null>> {
  const listed = await git(config(home), ['ls-tree', '--name-only', 'HEAD', '--', repoPath(id)])
  if (listed.code !== 0) return checkFailed(id)
  if (listed.stdout.trim() === '') return ok(null)
  const shown = await git(config(home), ['show', `HEAD:${repoPath(id)}`])
  if (shown.code !== 0) return checkFailed(id)
  return ok(shown.stdout)
}

const commit = (home: string, id: string, message: string) =>
  gitCommit(config(home), { paths: [repoPath(id)], author: raindownAuthor('user'), message })

const changed = (id: string): Result<never> =>
  fail(
    'failure',
    'source_write_failed',
    `数据源文件在操作期间有变化，已保留现场，请检查 ${sourceFilePath(id)} 后重试`,
  )

/** 提交失败时只撤下自己的改动。用户已经写入的新内容、目录和链接不能碰。 */
async function restore(
  home: string,
  id: string,
  abs: string,
  before: string | null,
  written: string | null,
): Promise<Result<never>> {
  const clean = await unstage(config(home), [repoPath(id)])
  const failed = () =>
    unrecorded(
      'partial',
      `数据源 ${id} 没能记进 config 的历史，也没能完整撤回；请先看一眼 ${sourceFilePath(id)} 对不对`,
    )
  if (!dirReady(home).ok) return failed()
  try {
    if (written === null) {
      if (lstatSync(abs, { throwIfNoEntry: false })) return failed()
      if (before !== null) writeFileSync(abs, before, { flag: 'wx' })
    } else {
      const current = readRegularFile(abs, SOURCE_FILE_MAX_BYTES)
      if (current.kind !== 'text' || current.text !== written) return failed()
      if (before === null) unlinkSync(abs)
      else {
        const tmp = `${abs}.${randomUUID()}.tmp`
        try {
          writeFileSync(tmp, before, { flag: 'wx' })
          renameSync(tmp, abs)
        } finally {
          await unlink(tmp).catch(() => {})
        }
      }
    }
  } catch {
    return failed()
  }
  return clean ? commitFailed(id) : failed()
}

function dirReady(home: string): Result<string> {
  const dir = inspectSourcesDir(home)
  if (dir.state === 'unsafe') {
    return invalid(
      `数据源目录不能用：${dir.reason}；请把 config/${SOURCES_SUBDIR} 改回普通文件夹`,
      [{ path: '', message: dir.reason }],
    )
  }
  return ok(dir.path)
}

/** 新建数据源：同名文件已存在返回 `invalid_data_source`。成功返回写进去的数据源。 */
export async function createSource(
  home: string,
  id: string,
  raw: unknown,
  checks: SourceWriteChecks,
): Promise<Result<DataSource>> {
  const prepared = await prepare(home, id, raw, checks)
  if (!prepared.ok) return prepared
  const dir = dirReady(home)
  if (!dir.ok) return dir
  return withWriteLock(home, () => writeNew(home, id, dir.data, prepared.data))
}

async function writeNew(
  home: string,
  id: string,
  dirPath: string,
  { file, text }: { file: SourceFile; text: string },
): Promise<Result<DataSource>> {
  const staged = await stagedGuard(home, id)
  if (!staged.ok) return staged
  const head = await headContent(home, id)
  if (!head.ok) return head
  const safe = dirReady(home)
  if (!safe.ok) return safe
  await mkdir(dirPath, { recursive: true })
  const abs = join(dirPath, `${id}.yaml`)
  // 先写完再排他发布，写到一半磁盘满也不会留下半份正式配置。
  const tmp = join(dirPath, `.${id}.yaml.raindown-${randomUUID()}.tmp`)
  try {
    await writeFile(tmp, text, { flag: 'wx' })
    if (!dirReady(home).ok) return changed(id)
    linkSync(tmp, abs)
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === 'EEXIST') {
      return invalid(`数据源 ${id} 已经存在（${sourceFilePath(id)}）；要改它请用修改`, [
        { path: 'id', message: '已经存在' },
      ])
    }
    return fail('failure', 'source_write_failed', `没能写入数据源文件 ${sourceFilePath(id)}`)
  } finally {
    await unlink(tmp).catch(() => {})
  }
  const source = dataSourceOf(id, file)
  if (head.data === text) return ok(source)
  const committed = await commit(home, id, `source: 新建数据源 ${id}`)
  if (committed.ok) return ok(source)
  return restore(home, id, abs, null, text)
}

/** 现有文件的原文与（尽量取出的）YAML 值；文件不在为 null。 */
function rawOf(
  abs: string,
): { text: string; value: Record<string, unknown> } | null | 'unreadable' {
  const file = readRegularFile(abs, SOURCE_FILE_MAX_BYTES)
  if (file.kind === 'absent') return null
  if (file.kind !== 'text') return 'unreadable'
  const yaml = parseYaml(file.text, '数据源文件')
  const value =
    yaml.ok && yaml.value !== null && typeof yaml.value === 'object' && !Array.isArray(yaml.value)
      ? (yaml.value as Record<string, unknown>)
      : {}
  return { text: file.text, value }
}

/**
 * 修改数据源（整份新内容）：没有这个数据源返回 `not_found`；`workspace` 或 `origin` 与现有文件不同返回
 * `invalid_data_source`（说明"要换项目或来源，请新登记一个数据源"）。返回修改后的数据源。
 */
export async function editSource(
  home: string,
  id: string,
  raw: unknown,
  checks: SourceWriteChecks,
): Promise<Result<DataSource>> {
  const dir = dirReady(home)
  if (!dir.ok) return dir
  return withWriteLock(home, () => rewrite(home, id, dir.data, raw, checks))
}

async function rewrite(
  home: string,
  id: string,
  dirPath: string,
  raw: unknown,
  checks: SourceWriteChecks,
): Promise<Result<DataSource>> {
  const abs = join(dirPath, `${id}.yaml`)
  const current = sourceIdProblems(id).length > 0 ? null : rawOf(abs)
  if (current === null) return fail('failure', 'not_found', `没有数据源 ${redactSecrets(id)}`)
  if (current === 'unreadable') {
    return invalidFile(id, [
      { path: '', message: `文件太大或不是 UTF-8 文本，请手动修正 ${sourceFilePath(id)}` },
    ])
  }
  const next = raw !== null && typeof raw === 'object' ? (raw as Record<string, unknown>) : {}
  for (const key of ['workspace', 'origin'] as const) {
    const before = current.value[key]
    if (typeof before === 'string' && next[key] !== before) {
      return invalidFile(id, [{ path: key, message: SOURCE_IDENTITY_FIXED }])
    }
  }
  const prepared = await prepare(home, id, raw, checks)
  if (!prepared.ok) return prepared
  const { file, text } = prepared.data
  const source = dataSourceOf(id, file)
  const staged = await stagedGuard(home, id)
  if (!staged.ok) return staged
  // 值都没变就不写：重写一遍会丢掉手写的注释，还会把别人没存进历史的改动一起带走。
  const now = sourceFile.safeParse(current.value)
  if (now.success && isDeepStrictEqual(now.data, file)) return ok(source)
  const head = await headContent(home, id)
  if (!head.ok) return head
  if (text === current.text && head.data === text) return ok(source)
  const tmp = join(dirPath, `.${id}.yaml.raindown-${randomUUID()}.tmp`)
  try {
    await writeFile(tmp, text, { flag: 'wx' })
    const latest = dirReady(home).ok ? rawOf(abs) : null
    if (!latest || latest === 'unreadable' || latest.text !== current.text) {
      await unlink(tmp)
      return changed(id)
    }
    renameSync(tmp, abs)
  } catch {
    await unlink(tmp).catch(() => {})
    return fail('failure', 'source_write_failed', `没能写入数据源文件 ${sourceFilePath(id)}`)
  }
  if (head.data === text) return ok(source)
  const committed = await commit(home, id, `source: 修改数据源 ${id}`)
  if (!committed.ok) {
    return restore(home, id, abs, current.text, text)
  }
  return ok(source)
}

/** 引用某个数据源的一条规则：角色与规则标识。 */
export interface SourceUser {
  role: string
  rule: string
}

/**
 * 引用这个数据源的自动化规则（D2 `source_in_use`）：直接读每份角色文件的原文，找 `automation` 里
 * `when.on: data` 且 `when.source` 等于它的规则。不要求角色文件整体合法（手改出来的规则同样挡住删除）。
 */
export async function sourceUsers(home: string, id: string): Promise<SourceUser[]> {
  const dir = inspectPrincipalsDir(home)
  if (dir.state !== 'ok') return []
  const users: SourceUser[] = []
  for (const name of (await readdir(dir.path)).sort()) {
    if (!name.endsWith('.yaml') || name.startsWith('.')) continue
    const file = readRegularFile(join(dir.path, name), PRINCIPAL_FILE_MAX_BYTES)
    if (file.kind !== 'text') continue
    const yaml = parseYaml(file.text, '角色文件')
    const rules = yaml.ok ? (yaml.value as { automation?: unknown } | null)?.automation : undefined
    if (!Array.isArray(rules)) continue
    rules.forEach((rule, i) => {
      const r = rule as { id?: unknown; when?: { on?: unknown; source?: unknown } } | null
      if (r?.when?.on !== 'data' || r.when.source !== id) return
      users.push({
        role: name.slice(0, -'.yaml'.length),
        rule: typeof r.id === 'string' ? r.id : `第 ${i + 1} 条`,
      })
    })
  }
  return users
}

/** 被规则引用时的拒绝（D2）：说明列出 `<角色>/<规则>`。 */
export const sourceInUse = (id: string, users: readonly SourceUser[]): Result<never> =>
  fail(
    'failure',
    'source_in_use',
    `数据源 ${id} 还被这些自动化规则引用，不能删除：${users.map((u) => `${u.role}/${u.rule}`).join('、')}。请先改掉或删掉这些规则`,
    { used_by: users },
  )

/**
 * 删除前能预先发现的问题（在撤销密钥之前）：没有这个数据源、被规则引用、目录不能用、文件有已暂存的改动。
 */
export async function checkSourceRemovable(home: string, id: string): Promise<Result<void>> {
  const dir = dirReady(home)
  if (!dir.ok) return dir
  const current =
    sourceIdProblems(id).length === 0
      ? readRegularFile(join(dir.data, `${id}.yaml`), SOURCE_FILE_MAX_BYTES)
      : { kind: 'absent' }
  if (current.kind === 'absent')
    return fail('failure', 'not_found', `没有数据源 ${redactSecrets(id)}`)
  if (current.kind !== 'text')
    return invalidFile(id, [
      {
        path: '',
        message: '文件太大或不是 UTF-8 文本，请先手动修正，避免删除失败时无法恢复原文件',
      },
    ])
  const users = await sourceUsers(home, id)
  if (users.length > 0) return sourceInUse(id, users)
  const staged = await stagedGuard(home, id)
  if (!staged.ok) return staged
  const head = await headContent(home, id)
  return head.ok ? ok(undefined) : head
}

/**
 * 删除数据源文件并提交。接入密钥必须已由调用方全部撤销并落盘（D2 的删除次序）；
 * 这里失败时如实说明"密钥已全部撤销，文件还在 / 没提交"。已存的采样不动，按保留期清掉。
 */
export async function removeSourceFile(home: string, id: string): Promise<Result<void>> {
  const dir = dirReady(home)
  if (!dir.ok) return dir
  const abs = join(dir.data, `${id}.yaml`)
  const keptAfterRevoke = (why: string): Result<never> =>
    fail(
      'failure',
      'source_remove_failed',
      `接入密钥已全部撤销，但数据源文件还在（${sourceFilePath(id)}）：${why}；处理后请重试删除`,
    )
  return withWriteLock(home, async () => {
    const staged = await stagedGuard(home, id)
    if (!staged.ok) return keptAfterRevoke(staged.error.message)
    const head = await headContent(home, id)
    if (!head.ok) return keptAfterRevoke(head.error.message)
    const users = await sourceUsers(home, id)
    if (users.length) return keptAfterRevoke('有规则正在使用，请先移除引用')
    if (!dirReady(home).ok) return changed(id)
    const before = readRegularFile(abs, SOURCE_FILE_MAX_BYTES)
    if (before.kind !== 'text') return changed(id)
    try {
      unlinkSync(abs)
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code !== 'ENOENT') return keptAfterRevoke('没能删除')
    }
    if (head.data === null) return ok(undefined)
    const committed = await commit(home, id, `source: 删除数据源 ${id}`)
    if (committed.ok) return ok(undefined)
    // 没提交成功：放回原文件，config 的提交保持不变（密钥已撤销，不恢复）。
    const restored = await restore(home, id, abs, before.text, null)
    const undone = !restored.ok && unrecordedOutcome(restored.error.details) === 'undone'
    return unrecorded(
      undone ? 'undone' : 'partial',
      undone
        ? '接入密钥已全部撤销，但这次删除没能记进 config 的历史，数据源已放回原处，还在'
        : `接入密钥已全部撤销，但这次删除没能记进 config 的历史，也没能完整撤回；请先看一眼 ${sourceFilePath(id)} 还在不在`,
      'source_remove_failed',
    )
  })
}
