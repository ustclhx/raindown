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
import { typeProblemText, unknownSettingHelp } from '../validation-issue.ts'
import { BUILTIN_DELIVERABLES, builtinDeliverable, isBuiltinDeliverable } from './builtin.ts'
import { CHECKERS, type CheckerRegistry, findChecker } from './checkers.ts'
import { DELIVERABLE_FIELD_TYPES, deliverableSpec } from './schema.ts'
import {
  hideSecrets,
  NO_REGISTERED_SECRETS,
  type RegisteredSecrets,
  scanSpecSecrets,
} from './secrets.ts'
import type { DeliverableSpec, PinnedDeliverable, SpecProblem } from './types.ts'
import { deliverableVersion, withDeliverableDefaults } from './version.ts'

/**
 * 交付约定（add-delivery-tasks D2、add-playbook-flows F10）：自带三份，别的由做法页编成同一种格式。
 *
 * 校验顺序：schema → 检查器名 → 参数 → 交叉校验；另外整份做密钥检查。任何问题的路径和说明都不回显密钥。
 * 这里也有别的配置目录共用的安全读法：目录是链接、真实位置越出 `config/`，或文件是链接、目录、其他类型时，
 * 不读取链接目标。
 */

/** 约定文件的大小上限。 */
export const DELIVERABLE_FILE_MAX_BYTES = 16 * 1024

export interface DeliverableLoadOptions {
  /** 检查器登记表，缺省为 `CHECKERS`。 */
  registry?: CheckerRegistry
  /** 已登记密钥值的替换函数，与账本写入用的名单相同（中枢注入）。 */
  registeredSecrets: RegisteredSecrets
}

/** `config/` 下一个子目录的状况。 */
export type DeliverablesDirState =
  | { state: 'ok'; path: string }
  /** 目录不存在（上级 `config/` 正常或也不存在），可以创建。 */
  | { state: 'missing'; path: string }
  /** 是链接、不是目录，或真实位置不在本数据目录的 `config/` 下：不读、不写。 */
  | { state: 'unsafe'; path: string; reason: string }

const isMissing = (error: unknown): boolean =>
  (error as NodeJS.ErrnoException)?.code === 'ENOENT' ||
  (error as NodeJS.ErrnoException)?.code === 'ENOTDIR'

/**
 * 检查数据目录 `config/<sub>` 能不能读写（add-role-claims D2）：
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
        ? `字段类型只能是 ${DELIVERABLE_FIELD_TYPES.join('、')}`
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
 * 顺序：schema → 检查器名 → 参数 → 交叉校验；前一步不过就不往下走。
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

/** 约定名里可能恰好有登记值，返回前一律遮蔽。 */
export const unknownDeliverable = (name: string, options: DeliverableLoadOptions): Result<never> =>
  fail(
    'failure',
    'unknown_deliverable',
    `没有交付约定 ${hideSecrets(name, options.registeredSecrets)}：只有自带的 ${BUILTIN_DELIVERABLES.join('、')}，别的要求写成一页做法`,
  )

/** 自带的一份；`home` 不再用到，留着参数是因为页面和对话那几处还照旧调用。 */
export const loadDeliverable = (
  _home: string,
  name: string,
  options: DeliverableLoadOptions,
): Result<PinnedDeliverable> =>
  isBuiltinDeliverable(name) ? ok(builtinDeliverable(name)) : unknownDeliverable(name, options)

export type DeliverableListEntry = {
  name: string
  ok: true
  version: string
  title: string
  spec: DeliverableSpec
}

/** 自带的三份。 */
export const listDeliverables = (
  _home: string,
  _options: DeliverableLoadOptions,
): { entries: DeliverableListEntry[] } => ({
  entries: BUILTIN_DELIVERABLES.map((name) => {
    const { version, spec } = builtinDeliverable(name)
    return { name, ok: true, version, title: spec.title, spec }
  }),
})

/**
 * 体检用：`config/deliverables/` 里升级前改过的、自定义的，都不再生效；内容和随程序发的一样的不算。链接不读，也算一份。
 */
export function leftoverDeliverables(home: string): { dir: DeliverablesDirState; files: string[] } {
  const dir = inspectConfigSubdir(home, 'deliverables')
  if (dir.state !== 'ok') return { dir, files: [] }
  const files = readdirSync(dir.path)
    .filter((file) => file.endsWith('.yaml') && !file.startsWith('.'))
    .sort()
  return { dir, files: files.filter((file) => !sameAsBuiltin(join(dir.path, file), file)) }
}

/** 2026-12-23 随程序写进数据目录的 `review`：后来只改了两处措辞，没动过它的人不该被说"改过"。 */
const SHIPPED_REVIEW = '36a8e436c4dfd9c0'

function sameAsBuiltin(path: string, file: string): boolean {
  const name = file.slice(0, -'.yaml'.length)
  if (!isBuiltinDeliverable(name)) return false
  const read = readRegularFile(path)
  const yaml = read.kind === 'text' ? parseYaml(read.text) : null
  if (!yaml?.ok) return false
  const checked = checkDeliverableSpec(yaml.value, { registeredSecrets: NO_REGISTERED_SECRETS })
  if (!checked.ok) return false
  const version = deliverableVersion(checked.spec)
  return (
    version === builtinDeliverable(name).version ||
    (name === 'review' && version === SHIPPED_REVIEW)
  )
}
