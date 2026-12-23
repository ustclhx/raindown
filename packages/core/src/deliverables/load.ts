import {
  closeSync,
  constants,
  fstatSync,
  lstatSync,
  openSync,
  readdirSync,
  readSync,
  realpathSync,
} from 'node:fs'
import { join } from 'node:path'
import { isAlias, LineCounter, parseDocument, visit } from 'yaml'
import type { z } from 'zod'
import { raindownPaths } from '../home.ts'
import { fail, ok, type Result } from '../result.ts'
import { problemsText, typeProblemText, unknownSettingHelp } from '../validation-issue.ts'
import { CHECKERS, type CheckerRegistry, findChecker } from './checkers.ts'
import { DELIVERABLE_NAME_RE, deliverableSpec } from './schema.ts'
import {
  containsSpecSecret,
  hideSecrets,
  type RegisteredSecrets,
  scanSpecSecrets,
} from './secrets.ts'
import type { DeliverableSpec, PinnedDeliverable, SpecProblem } from './types.ts'
import { deliverableVersion, withDeliverableDefaults } from './version.ts'

/**
 * 交付约定的加载（add-delivery-tasks D2）：`config/deliverables/<名字>.yaml`。
 *
 * 只读该目录下直接存在的普通文件。目录本身是链接、真实位置越出本数据目录的 `config/`，
 * 或文件是链接、目录、其他类型时，一律按"不存在"处理，不读取链接目标。
 * 校验顺序：大小与 YAML（禁用别名）→ schema → 检查器名 → 参数 → 交叉校验 →
 * 至少一条验收检查；另外整份文件做密钥检查。任何问题的路径和说明都不回显密钥。
 */

/** 约定文件的大小上限。 */
export const DELIVERABLE_FILE_MAX_BYTES = 16 * 1024

export interface DeliverableLoadOptions {
  /** 检查器登记表，缺省为 `CHECKERS`。 */
  registry?: CheckerRegistry
  /** 已登记密钥值的替换函数，与账本写入用的名单相同（中枢注入）。 */
  registeredSecrets: RegisteredSecrets
}

/** `config/deliverables` 目录的状况；`raindown init` 补写默认约定前也用它判断能不能写。 */
export type DeliverablesDirState =
  | { state: 'ok'; path: string }
  /** 目录不存在（上级 `config/` 正常或也不存在），可以创建。 */
  | { state: 'missing'; path: string }
  /** 是链接、不是目录，或真实位置不在本数据目录的 `config/` 下：不读、不写。 */
  | { state: 'unsafe'; path: string; reason: string }

const isMissing = (error: unknown): boolean =>
  (error as NodeJS.ErrnoException)?.code === 'ENOENT' ||
  (error as NodeJS.ErrnoException)?.code === 'ENOTDIR'

/** 约定目录的路径。 */
export const deliverablesDir = (home: string): string =>
  join(raindownPaths(home).config, 'deliverables')

/**
 * 检查 `config/deliverables` 能不能读写：这一级不是链接、是目录，且解析后的真实位置正好是
 * 本数据目录（真实位置）下的 `config/deliverables`——`config/` 本身是链接时同样不安全。
 */
export function inspectDeliverablesDir(home: string): DeliverablesDirState {
  return inspectConfigSubdir(home, 'deliverables')
}

/**
 * 检查数据目录 `config/<sub>` 能不能读写（交付约定与角色文件共用，add-role-claims D2）：
 * 这一级不是链接、是目录，且真实位置正好是本数据目录（真实位置）下的 `config/<sub>`。
 */
export function inspectConfigSubdir(home: string, sub: string): DeliverablesDirState {
  const path = join(raindownPaths(home).config, sub)
  const configDir = raindownPaths(home).config
  let realHome: string
  try {
    realHome = realpathSync(home)
  } catch (error) {
    if (isMissing(error)) return { state: 'missing', path }
    throw error
  }
  const expectedConfig = join(realHome, 'config')
  const unsafe = (reason: string): DeliverablesDirState => ({ state: 'unsafe', path, reason })

  // 先看 config 自身：是链接（包括悬空的、指向自己的）一律不安全，不能报成可以创建的"缺失"。
  let configStat: ReturnType<typeof lstatSync>
  try {
    configStat = lstatSync(configDir)
  } catch (error) {
    if (isMissing(error)) return { state: 'missing', path }
    throw error
  }
  if (configStat.isSymbolicLink()) return unsafe(`${configDir} 是符号链接`)
  if (!configStat.isDirectory()) return unsafe(`${configDir} 不是目录`)
  try {
    if (realpathSync(configDir) !== expectedConfig) {
      return unsafe(`${configDir} 的真实位置不在数据目录里`)
    }
  } catch (error) {
    if (isMissing(error)) return { state: 'missing', path }
    throw error
  }

  let stat: ReturnType<typeof lstatSync>
  try {
    stat = lstatSync(path)
  } catch (error) {
    if (isMissing(error)) return { state: 'missing', path }
    throw error
  }
  if (stat.isSymbolicLink()) return unsafe(`${path} 是符号链接`)
  if (!stat.isDirectory()) return unsafe(`${path} 不是目录`)
  if (realpathSync(path) !== join(expectedConfig, sub)) {
    return unsafe(`${path} 的真实位置不在数据目录的 config/ 下`)
  }
  return { state: 'ok', path }
}

const problem = (path: string, message: string): SpecProblem => ({ path, message })

/** zod 问题的中文说明；不含输入值。schema 里自定义的说明本来就是中文，原样使用。 */
function issueMessage(issue: z.core.$ZodIssue, value: unknown): string {
  switch (issue.code) {
    case 'invalid_type':
      if (value === undefined) return '缺少这一项'
      return /[\u4e00-\u9fff]/.test(issue.message)
        ? issue.message
        : typeProblemText(issue.expected, true)
    case 'too_small':
      return issue.origin === 'string'
        ? `不能少于 ${issue.minimum} 个字`
        : issue.origin === 'array'
          ? `至少要有 ${issue.minimum} 项`
          : `不能小于 ${issue.minimum}`
    case 'too_big':
      return issue.origin === 'string'
        ? `不能超过 ${issue.maximum} 个字`
        : issue.origin === 'array'
          ? `最多 ${issue.maximum} 项`
          : `不能大于 ${issue.maximum}`
    case 'invalid_value':
      return `只能是 ${issue.values.map((v) => JSON.stringify(v)).join('、')}`
    case 'invalid_union':
      return 'note' in issue &&
        issue.note === 'No matching discriminator' &&
        issue.path.at(-1) === 'type'
        ? '字段类型只能是 text、choice、number、evidence'
        : // 模式自己写了中文说明的（例如规则条件"只能从列出的几种里选"）照原样给出。
          /[\u4e00-\u9fff]/.test(issue.message)
          ? issue.message
          : '写法不对'
    default:
      return /[\u4e00-\u9fff]/.test(issue.message) ? issue.message : '写法不对'
  }
}

const valueAt = (data: unknown, path: readonly PropertyKey[]): unknown => {
  let cur = data
  for (const key of path) {
    if (cur === null || typeof cur !== 'object' || !Object.hasOwn(cur, key)) return undefined
    cur = (cur as Record<PropertyKey, unknown>)[key]
  }
  return cur
}

/** zod 问题转成约定问题。未知键逐个列出路径，并写明这一层能写哪些（取自 `schema`）；说明不含输入值。 */
export function issuesToProblems(
  issues: readonly z.core.$ZodIssue[],
  data: unknown,
  schema: z.core.$ZodType,
  prefix: string[] = [],
): SpecProblem[] {
  const out: SpecProblem[] = []
  for (const issue of issues) {
    const base = [...prefix, ...issue.path.map(String)]
    if (issue.code === 'unrecognized_keys') {
      const message = `不认识的设置项，${unknownSettingHelp(schema, issue.path, data)}`
      for (const key of issue.keys) out.push(problem([...base, key].join('.'), message))
    } else {
      out.push(problem(base.join('.'), issueMessage(issue, valueAt(data, issue.path))))
    }
  }
  return out
}

/**
 * 校验一份解析好的约定（YAML 转出来的值），返回补齐缺省值后的全文或全部问题。
 * 顺序：schema → 检查器名 → 参数 → 交叉校验 → 至少一条验收检查；前一步不过就不往下走。
 * 密钥检查对整份内容总是执行，问题附在最后。返回的路径与说明里的密钥都已换成标记。
 */
export function checkDeliverableSpec(
  raw: unknown,
  options: DeliverableLoadOptions,
): { ok: true; spec: DeliverableSpec } | { ok: false; problems: SpecProblem[] } {
  const registry = options.registry ?? CHECKERS
  const secretProblems = scanSpecSecrets(raw, options.registeredSecrets)
  const done = (problems: SpecProblem[]) => ({
    ok: false as const,
    problems: [...problems, ...secretProblems].map((p) => ({
      path: hideSecrets(p.path, options.registeredSecrets),
      message: hideSecrets(p.message, options.registeredSecrets),
    })),
  })

  const parsed = deliverableSpec.safeParse(raw)
  if (!parsed.success) return done(issuesToProblems(parsed.error.issues, raw, deliverableSpec))
  const spec = parsed.data

  // 检查器名：只认登记表的自有键。
  const unknown = spec.checks.flatMap((check, i) =>
    findChecker(registry, check.checker) === undefined
      ? [problem(`checks.${i}.checker`, `\`${check.checker}\` 不是登记过的检查器`)]
      : [],
  )
  if (unknown.length > 0) return done(unknown)

  // 参数：按各检查器的 schema 校验，补齐缺省值。
  const paramProblems: SpecProblem[] = []
  const checks = spec.checks.map((check, i) => {
    const def = findChecker(registry, check.checker) as NonNullable<ReturnType<typeof findChecker>>
    const params = def.params.safeParse(check.params)
    if (!params.success) {
      paramProblems.push(
        ...issuesToProblems(params.error.issues, check.params, def.params, [
          'checks',
          String(i),
          'params',
        ]),
      )
      return { def, check }
    }
    return { def, check: { ...check, params: params.data as Record<string, unknown> } }
  })
  if (paramProblems.length > 0) return done(paramProblems)
  const normalized: DeliverableSpec = { ...spec, checks: checks.map((c) => c.check) }

  // 交叉校验。
  const crossProblems = checks.flatMap(({ def, check }, i) =>
    (def.crossCheck?.(check.params, normalized) ?? []).map((p) =>
      problem(`checks.${i}.params${p.path ? `.${p.path}` : ''}`, p.message),
    ),
  )
  if (crossProblems.length > 0) return done(crossProblems)

  if (!checks.some(({ def }) => def.phase === 'review')) {
    return done([
      problem('checks', '缺少验收检查：至少要有一条结果单入账后执行的检查（例如 human_confirm）'),
    ])
  }
  if (secretProblems.length > 0) return done([])
  // 补齐缺省值后再查一遍：缺省提示语等补出来的文字也可能恰好是登记值，写入前的替换会让版本对不上。
  const full = withDeliverableDefaults(normalized)
  const late = scanSpecSecrets(full, options.registeredSecrets)
  if (late.length > 0) return done(late)
  return { ok: true, spec: full }
}

/** 解析 YAML 文本：语法错误只报位置不带原文，出现别名直接拒绝。`what` 是出错说明里对文件的称呼。 */
export function parseYaml(
  text: string,
  what = '约定',
): { ok: true; value: unknown } | { ok: false; problems: SpecProblem[] } {
  const lineCounter = new LineCounter()
  const doc = parseDocument(text, { prettyErrors: false, lineCounter })
  if (doc.errors.length > 0) {
    return {
      ok: false,
      problems: doc.errors.map((e) => {
        const pos = e.pos[0] === undefined ? undefined : lineCounter.linePos(e.pos[0])
        return problem(
          '',
          pos ? `YAML 格式不对（第 ${pos.line} 行第 ${pos.col} 列）` : 'YAML 格式不对',
        )
      }),
    }
  }
  let aliases = 0
  visit(doc, {
    Alias() {
      aliases++
      return visit.BREAK
    },
    Pair(_, pair) {
      if (isAlias(pair.key)) aliases++
    },
  })
  if (aliases > 0) {
    return {
      ok: false,
      problems: [problem('', `${what}里不能使用 YAML 别名（*名字），请把内容直接写出来`)],
    }
  }
  return { ok: true, value: doc.toJS({ maxAliasCount: 0 }) }
}

export type FileRead =
  | { kind: 'absent' }
  | { kind: 'too_large'; bytes: number }
  | { kind: 'text'; text: string }
  | { kind: 'not_utf8' }

/** 只读普通文件：打开时不跟随链接，打开后再核对一次类型和大小（缺省上限 16 KiB）。 */
export function readRegularFile(path: string, max = DELIVERABLE_FILE_MAX_BYTES): FileRead {
  let stat: ReturnType<typeof lstatSync>
  try {
    stat = lstatSync(path)
  } catch (error) {
    if (isMissing(error)) return { kind: 'absent' }
    throw error
  }
  if (!stat.isFile()) return { kind: 'absent' }
  if (stat.size > max) return { kind: 'too_large', bytes: stat.size }
  let fd: number
  try {
    fd = openSync(path, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0))
  } catch (error) {
    const code = (error as NodeJS.ErrnoException)?.code
    if (isMissing(error) || code === 'ELOOP') return { kind: 'absent' }
    throw error
  }
  try {
    const opened = fstatSync(fd)
    if (!opened.isFile()) return { kind: 'absent' }
    // 不信任文件报告的大小：最多读上限加一个字节，多出即按超限处理（文件在 lstat 之后被加长也一样）。
    const buf = Buffer.alloc(max + 1)
    let length = 0
    while (length < buf.length) {
      const n = readSync(fd, buf, length, buf.length - length, null)
      if (n === 0) break
      length += n
    }
    if (length > max) return { kind: 'too_large', bytes: length }
    try {
      return {
        kind: 'text',
        text: new TextDecoder('utf-8', { fatal: true }).decode(buf.subarray(0, length)),
      }
    } catch {
      return { kind: 'not_utf8' }
    }
  } finally {
    closeSync(fd)
  }
}

/** 约定名里可能恰好有登记值（名字取自调用方或文件名），返回前一律遮蔽。 */
export const unknownDeliverable = (
  name: string,
  options: DeliverableLoadOptions,
): Result<never> => {
  const shown = hideSecrets(name, options.registeredSecrets)
  return fail(
    'failure',
    'unknown_deliverable',
    `找不到交付约定 ${shown}（config/deliverables/${shown}.yaml）`,
  )
}

const invalidDeliverable = (
  name: string,
  problems: SpecProblem[],
  options: DeliverableLoadOptions,
): Result<never> =>
  fail(
    'failure',
    'invalid_deliverable',
    `交付约定 ${hideSecrets(name, options.registeredSecrets)} 不合法：${problemsText(problems)}`,
    { problems },
  )

/**
 * 读取并校验一份约定，返回中枢要固定进任务的 `{ name, version, spec }`。每次都现读文件，不缓存。
 * 找不到（含名字不合法、目录或文件不安全）返回 `unknown_deliverable`；
 * 不合法返回 `invalid_deliverable`，`details.problems` 逐条给出路径与说明。
 */
export function loadDeliverable(
  home: string,
  name: string,
  options: DeliverableLoadOptions,
): Result<PinnedDeliverable> {
  if (!DELIVERABLE_NAME_RE.test(name)) return unknownDeliverable(name, options)
  const dir = inspectDeliverablesDir(home)
  if (dir.state !== 'ok') return unknownDeliverable(name, options)
  const file = readRegularFile(join(dir.path, `${name}.yaml`))
  switch (file.kind) {
    case 'absent':
      return unknownDeliverable(name, options)
    case 'too_large':
      return invalidDeliverable(
        name,
        [problem('', `约定文件不能超过 ${DELIVERABLE_FILE_MAX_BYTES / 1024} KiB`)],
        options,
      )
    case 'not_utf8':
      return invalidDeliverable(name, [problem('', '约定文件不是 UTF-8 文本')], options)
  }
  const yaml = parseYaml(file.text)
  if (!yaml.ok) return invalidDeliverable(name, yaml.problems, options)
  const checked = checkDeliverableSpec(yaml.value, options)
  if (!checked.ok) return invalidDeliverable(name, checked.problems, options)
  // 名字会随副本固定进任务，同样不能含登记值或疑似密钥。
  if (containsSpecSecret(name, options.registeredSecrets)) {
    return invalidDeliverable(name, [problem('', '约定名疑似含有密钥，请给文件换个名字')], options)
  }
  return ok({ name, version: deliverableVersion(checked.spec), spec: checked.spec })
}

/** 体检用：目录里一个约定文件的加载结果。 */
export type DeliverableListEntry =
  | { file: string; name: string; ok: true; version: string; title: string }
  | { file: string; name: string | null; ok: false; code: string; problems: SpecProblem[] }

/**
 * 列出 `config/deliverables/` 下每个 `.yaml` 文件是否合法（`raindown doctor` 用）。
 * 目录不安全或不存在时不列文件；链接、子目录等不是普通文件的条目标为未读取。
 */
export function listDeliverables(
  home: string,
  options: DeliverableLoadOptions,
): { dir: DeliverablesDirState; entries: DeliverableListEntry[] } {
  const dir = inspectDeliverablesDir(home)
  if (dir.state !== 'ok') return { dir, entries: [] }
  const entries: DeliverableListEntry[] = []
  for (const file of readdirSync(dir.path).sort()) {
    if (!file.endsWith('.yaml')) continue
    // 文件名与约定名都可能恰好含登记值：列出来的一律是遮蔽后的写法。
    const shown = hideSecrets(file, options.registeredSecrets)
    const name = file.slice(0, -'.yaml'.length)
    const shownName = hideSecrets(name, options.registeredSecrets)
    if (!DELIVERABLE_NAME_RE.test(name)) {
      entries.push({
        file: shown,
        name: null,
        ok: false,
        code: 'invalid_deliverable',
        problems: [
          problem('', '文件名不合法：只能由小写字母开头，包含小写字母、数字和 -，不超过 48 个字符'),
        ],
      })
      continue
    }
    const loaded = loadDeliverable(home, name, options)
    if (loaded.ok) {
      entries.push({
        file: shown,
        // 成功项返回真实约定名：建任务和重新加载都按它查找。名字已在加载时查过登记值与高置信密钥，
        // 只命中低置信规则的普通名字（例如 sk-learn-…）不能被遮蔽成查不回去的标记。
        name: loaded.data.name,
        ok: true,
        version: loaded.data.version,
        title: loaded.data.spec.title,
      })
    } else if (loaded.error.code === 'unknown_deliverable') {
      entries.push({
        file: shown,
        name: shownName,
        ok: false,
        code: 'unknown_deliverable',
        problems: [problem('', '不是普通文件（链接、目录都不读取），已忽略')],
      })
    } else {
      const details = loaded.error.details as { problems: SpecProblem[] }
      entries.push({
        file: shown,
        name: shownName,
        ok: false,
        code: loaded.error.code,
        problems: details.problems,
      })
    }
  }
  return { dir, entries }
}
