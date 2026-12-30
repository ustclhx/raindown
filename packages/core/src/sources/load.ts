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
import {
  type InvalidFile,
  invalidOf,
  unusableWorkspace,
  workspaceRefs,
} from '../principals/load.ts'
import { fail, ok, type Result } from '../result.ts'
import { problemsText } from '../validation-issue.ts'
import {
  type DataSource,
  dataSourceOf,
  SOURCE_FILE_MAX_BYTES,
  type SourceFile,
  sourceFile,
  sourceId,
} from './schema.ts'

/**
 * 数据源文件的读取（add-observations-and-triage D2）：`config/sources/<标识>.yaml`。
 *
 * 读法照搬角色文件：目录不是链接、真实位置在本数据目录的 `config/` 下；文件用 lstat 判定，链接、目录
 * 按"不存在"处理；不超过 16 KiB；YAML 禁用别名。每次现读，不缓存。不合法时报告文件与字段，说明里不带
 * 文件内容。跨文件检查（写入者存在、能进项目、开了 data_put 等）在第 2 节的官方写入里做；手改的文件
 * 在使用时现查。
 */

export const SOURCES_SUBDIR = 'sources'

export type SourceProblem = SpecProblem

export const inspectSourcesDir = (home: string): DeliverablesDirState =>
  inspectConfigSubdir(home, SOURCES_SUBDIR)

/** 数据源文件相对数据目录的路径（出错说明里用）。 */
export const sourceFilePath = (id: string) => `config/${SOURCES_SUBDIR}/${id}.yaml`

const problem = (path: string, message: string): SourceProblem => ({ path, message })

/** 标识本身能不能用；不能用时返回问题。 */
export function sourceIdProblems(id: string): SourceProblem[] {
  const parsed = sourceId.safeParse(id)
  return parsed.success ? [] : parsed.error.issues.map((i) => problem('id', i.message))
}

/**
 * 校验一份数据源文件的内容（YAML 转出来的值）：格式按 `sourceFile`（strict），另核对项目存在。
 * 通过时补齐缺省值。
 */
export function checkSourceFile(
  raw: unknown,
  workspaces: readonly string[],
  home: string,
): { ok: true; file: SourceFile } | ({ ok: false } & InvalidFile) {
  const parsed = sourceFile.safeParse(raw)
  if (!parsed.success)
    return { ok: false, problems: issuesToProblems(parsed.error.issues, raw, sourceFile) }
  if (!workspaces.includes(parsed.data.workspace)) {
    return { ok: false, ...unusableWorkspace(home, 'workspace', parsed.data.workspace) }
  }
  return { ok: true, file: parsed.data }
}

export type SourceRead =
  | { state: 'absent' }
  | ({ state: 'invalid' } & InvalidFile)
  | { state: 'ok'; source: DataSource }

/** 能由中枢取证的数据源：和任务同一个项目、是内部的、带探测；不能为 null。 */
export function probeableSource(
  read: SourceRead,
  workspace: string,
): (DataSource & { probe: NonNullable<DataSource['probe']> }) | null {
  if (read.state !== 'ok') return null
  const { probe, ...source } = read.source
  return probe !== undefined && source.origin === 'internal' && source.workspace === workspace
    ? { ...source, probe }
    : null
}

/** 读一份数据源文件。`workspaces` 缺省时现读当前登记的项目。 */
export async function readSource(
  home: string,
  id: string,
  workspaces?: readonly string[],
): Promise<SourceRead> {
  return readSourceSync(home, id, workspaces ?? (await workspaceRefs(home)))
}

/** 同步读一份数据源文件（自动化判定与配置核对用）；结果与 `readSource` 相同。 */
export function readSourceSync(
  home: string,
  id: string,
  workspaces: readonly string[],
): SourceRead {
  if (sourceIdProblems(id).length > 0) return { state: 'absent' }
  const dir = inspectSourcesDir(home)
  if (dir.state !== 'ok') return { state: 'absent' }
  const file = readRegularFile(join(dir.path, `${id}.yaml`), SOURCE_FILE_MAX_BYTES)
  switch (file.kind) {
    case 'absent':
      return { state: 'absent' }
    case 'too_large':
      return {
        state: 'invalid',
        problems: [problem('', `数据源文件不能超过 ${SOURCE_FILE_MAX_BYTES / 1024} KiB`)],
      }
    case 'not_utf8':
      return { state: 'invalid', problems: [problem('', '数据源文件不是 UTF-8 文本')] }
  }
  const yaml = parseYaml(file.text, '数据源文件')
  if (!yaml.ok) return { state: 'invalid', problems: yaml.problems }
  const checked = checkSourceFile(yaml.value, workspaces, home)
  if (!checked.ok) return { state: 'invalid', ...invalidOf(checked) }
  return { state: 'ok', source: dataSourceOf(id, checked.file) }
}

/**
 * 读取并校验一个数据源。不存在（含标识不合法、目录不安全）返回 `not_found`；
 * 不合法返回 `invalid_data_source`，说明写文件路径，`details.problems` 逐条给出字段与说明。
 */
export async function loadSource(home: string, id: string): Promise<Result<DataSource>> {
  const read = await readSource(home, id)
  if (read.state === 'ok') return ok(read.source)
  if (read.state === 'absent') {
    const shown = redactSecrets(id)
    return fail('failure', 'not_found', `没有数据源 ${shown}`)
  }
  return fail(
    'failure',
    'invalid_data_source',
    `数据源文件 ${sourceFilePath(id)} 有问题：${problemsText(read.problems)}`,
    { file: sourceFilePath(id), problems: read.problems },
  )
}

export type SourceListEntry =
  | { file: string; id: string; ok: true; source: DataSource }
  | ({ file: string; id: string | null; ok: false } & InvalidFile)

/** 列出 `config/sources/` 下每个 `.yaml` 文件是否合法（按文件名排序）。 */
export async function listSources(
  home: string,
): Promise<{ dir: DeliverablesDirState; entries: SourceListEntry[] }> {
  const dir = inspectSourcesDir(home)
  if (dir.state !== 'ok') return { dir, entries: [] }
  const workspaces = await workspaceRefs(home)
  const entries: SourceListEntry[] = []
  for (const file of readdirSync(dir.path).sort()) {
    if (!file.endsWith('.yaml') || file.startsWith('.')) continue
    const id = file.slice(0, -'.yaml'.length)
    const idProblems = sourceIdProblems(id)
    if (idProblems.length > 0) {
      entries.push({
        file,
        id: null,
        ok: false,
        problems: [problem('', '文件名不是合法的数据源标识'), ...idProblems],
      })
      continue
    }
    const read = await readSource(home, id, workspaces)
    if (read.state === 'ok') entries.push({ file, id, ok: true, source: read.source })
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

/** 一个探测数据源的计划：标识与间隔（配置核对用，tasks 3.6）。 */
export interface ProbeSchedule {
  id: string
  every_minutes: number
}

/**
 * 同步读出全部带探测的数据源的间隔（D8 配置核对：启动、官方写入后、30 秒清扫里同步读，
 * 不会有慢的旧读覆盖新的）。只按文件格式核对；项目是否存在等在每次探测出发时现读现查，
 * 不满足的那次不探。文件不合法、是链接或目录的都不登记。
 */
export function readProbeSchedulesSync(home: string): ProbeSchedule[] {
  const dir = inspectSourcesDir(home)
  if (dir.state !== 'ok') return []
  const out: ProbeSchedule[] = []
  for (const file of readdirSync(dir.path).sort()) {
    if (!file.endsWith('.yaml') || file.startsWith('.')) continue
    const id = file.slice(0, -'.yaml'.length)
    if (sourceIdProblems(id).length > 0) continue
    let read: ReturnType<typeof readRegularFile>
    try {
      read = readRegularFile(join(dir.path, file), SOURCE_FILE_MAX_BYTES)
    } catch {
      continue
    }
    if (read.kind !== 'text') continue
    const yaml = parseYaml(read.text, '数据源文件')
    if (!yaml.ok) continue
    const parsed = sourceFile.safeParse(yaml.value)
    if (!parsed.success || parsed.data.probe === undefined) continue
    out.push({ id, every_minutes: parsed.data.probe.every_minutes })
  }
  return out
}
