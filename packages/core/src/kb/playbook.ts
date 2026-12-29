import { isAlias, isMap, isScalar, isSeq, LineCounter, type Node, parseDocument, visit } from 'yaml'
import { z } from 'zod'
import { oneSchedule, scheduleShape } from '../automation/schema.ts'
import {
  checkDeliverableSpec,
  DELIVERABLE_FILE_MAX_BYTES,
  issuesToProblems,
} from '../deliverables/load.ts'
import {
  choiceFieldSpec,
  DELIVERABLE_FIELD_TYPES,
  DELIVERABLE_FIELDS_MAX,
  DELIVERABLE_NAME_RE,
  DELIVERABLE_TEXT_TOTAL_MAX,
  type DeliverableFieldType,
  DOC_FIELDS_MAX,
  deliverableFieldSpec,
  docFieldSpec,
  evidenceFieldSpec,
  IMPORTANT_ACTS,
  numberFieldSpec,
  textFieldSpec,
} from '../deliverables/schema.ts'
import { NO_REGISTERED_SECRETS } from '../deliverables/secrets.ts'
import type { DeliverableSpec } from '../deliverables/types.ts'
import { requiredCheck, specTitle } from '../flows/deliverable.ts'
import {
  FLOW_BACK_DEFAULT,
  FLOW_BACK_MAX,
  FLOW_GOAL_MAX,
  FLOW_NAME_MAX,
  FLOW_STEPS_MAX,
  FLOW_USE_WHEN_MAX,
} from '../flows/schema.ts'
import {
  type DraftStep,
  type GraphStep,
  type PlaybookEvery,
  STEP_MAIN,
  STEP_RESERVED,
  type StepGive,
  type StepGraph,
  stepProblems,
} from '../flows/steps.ts'
import { FLOW_SEATS_MAX, flowKey } from '../ledger/basis.ts'
import { redactSecrets } from '../ledger/redact.ts'
import { codePoints } from '../principals/types.ts'
import { GLOBAL_WORKSPACE_REF } from '../search/visibility.ts'
import { sourceId } from '../sources/schema.ts'
import { classifyEntryId, PLAYBOOK_FENCE, PLAYBOOK_READS_MAX } from './paths.ts'
import type { SkillHeader } from './schema.ts'
import { fitGraphemes, utf8Bytes } from './text.ts'

/**
 * 做法页的"怎么跑"（add-playbook-pages P1）：技能 `SKILL.md` 正文里信息串恰好是 `yaml raindown-run` 的围栏代码块。
 * 这里认出它、把问题一次列全、编成交付约定的全文。只看文字，不读文件；必读页对不对由调用方给出条目后再核
 * （`playbookRefProblems`），两处的问题用 `playbookIssues` 合成一份。
 */

const ONE_KEYS = ['kind', 'gives', 'reads', 'checks', 'acts', 'post', 'every', 'expect'] as const
const STEPS_KEYS = ['kind', 'reads', 'steps', 'result', 'checks', 'every', 'expect'] as const
const STEP_KEYS = [
  'id',
  'post',
  'do',
  'gives',
  'after',
  'reads',
  'kind',
  'copies',
  'at_least',
  'different_models',
  'not_by',
  'other_model',
  'back',
] as const
/** 有人会写、这里不支持的：写明用什么代替。 */
const UNSUPPORTED: Readonly<Record<string, string>> = {
  when: '不支持按结果决定做不做这一步：没通过用 back 退回，其余拆成另一页',
  each: '不支持按一份名单逐个做，拆成几次开始',
  links: '不支持自己接着开另一页',
}
const FOUND_MAX = 60

/** 一处问题：`line` 是在 `SKILL.md` 里的第几行，`found` 是那里现在写的，`message` 是该怎么改。 */
export interface PlaybookProblem {
  line: number
  found: string
  message: string
}
export interface PlaybookRead {
  id: string
  line: number
  found: string
}
export interface Playbook {
  /** 每开一次是一张普通任务，还是一次运行：写了 `steps` 或 `every` 的是运行。 */
  opens: 'task' | 'run'
  /** 开普通任务的页编好的交付约定名与全文；写法有问题、或开出来是运行时为 null。 */
  deliverable: { name: string; spec: DeliverableSpec } | null
  /** 开出来是运行的页编好的步骤图；写法有问题时为 null。 */
  graph: StepGraph | null
  /** 开普通任务的页写了由哪个岗位做；没写为 null。 */
  post: string | null
  /** 写法对的必读页，按写的次序，每一步另写的也在；存不存在另核。 */
  reads: PlaybookRead[]
  /** 由中枢去查的那个数据源；没写、写错的为 null。能不能查另核。 */
  probe: PlaybookRead | null
  problems: PlaybookProblem[]
}

export const playbookProblemText = (p: PlaybookProblem): string =>
  `第 ${p.line} 行“${p.found}”：${p.message}`

const FIELD_KEYS: Readonly<Record<DeliverableFieldType, readonly string[]>> = {
  text: Object.keys(textFieldSpec.shape),
  choice: Object.keys(choiceFieldSpec.shape),
  number: Object.keys(numberFieldSpec.shape),
  evidence: Object.keys(evidenceFieldSpec.shape),
  doc: Object.keys(docFieldSpec.shape),
}
const isFieldType = (v: unknown): v is DeliverableFieldType =>
  (DELIVERABLE_FIELD_TYPES as readonly unknown[]).includes(v)

/** 一页里要核的几类活各必填什么，给规范那边核；写法有问题的页是空的。 */
export const playbookWorkKinds = (
  book: Pick<Playbook, 'deliverable' | 'graph'>,
): { step: GraphStep | null; kind: string; spec: Pick<DeliverableSpec, 'checks'> }[] =>
  book.deliverable !== null
    ? [{ step: null, kind: book.deliverable.name, spec: book.deliverable.spec }]
    : (book.graph?.steps ?? []).map((step) => ({
        step,
        kind: step.kind,
        spec: { checks: [requiredCheck(step.gives)] },
      }))

/** 正文里的围栏代码块（CommonMark）：套在别的围栏或 HTML 注释里的不算。`line` 是第一行内容的下标，从 0 数。 */
function runFences(body: string): { line: number; text: string }[] {
  const lines = body.split(/\r?\n/)
  const out: { line: number; text: string }[] = []
  for (let i = 0; i < lines.length; i++) {
    if (/^ {0,3}<!--/.test(lines[i] as string)) {
      while (i < lines.length && !(lines[i] as string).includes('-->')) i++
      continue
    }
    const open = /^( {0,3})(`{3,}|~{3,})(.*)$/.exec(lines[i] as string)
    if (open === null) continue
    const [, indent = '', fence = '', info = ''] = open
    if (fence.startsWith('`') && info.includes('`')) continue
    const close = new RegExp(`^ {0,3}${fence[0]}{${fence.length},}[ \\t]*$`)
    const start = i + 1
    for (i = start; i < lines.length && !close.test(lines[i] as string); i++);
    if (info.trim() !== PLAYBOOK_FENCE) continue
    const inner = lines
      .slice(start, i)
      .map((l) => l.replace(new RegExp(`^ {0,${indent.length}}`), ''))
    out.push({ line: start, text: inner.join('\n') })
  }
  return out
}

const clip = (text: string, max: number): string =>
  fitGraphemes(text, (s) => codePoints(s) <= max).text.trim()
const show = (text: string): string =>
  fitGraphemes(redactSecrets(text.trim().split('\n')[0] ?? ''), (s) => s.length <= FOUND_MAX).text

/** 读出一页技能的"怎么跑"；没有这个代码块为 null。`text` 是 `SKILL.md` 全文，`body` 是头部之后的正文。 */
export function parsePlaybook(skill: {
  text: string
  body: string
  header: Pick<SkillHeader, 'name' | 'description' | 'metadata'>
}): Playbook | null {
  const [first, second] = runFences(skill.body)
  if (first === undefined) return null
  const bodyAt = skill.text.slice(0, skill.text.length - skill.body.length).split('\n').length
  const problems: PlaybookProblem[] = []
  const reads: PlaybookRead[] = []
  const description = skill.header.description.replace(/\s+/g, ' ').trim()
  /** 描述截短以后什么都不剩的，用技能名。 */
  const short = (max: number) => clip(description, max) || clip(skill.header.name, max)
  let opens: Playbook['opens'] = 'task'
  let probe: PlaybookRead | null = null
  const done = (): Playbook => ({
    opens,
    deliverable: null,
    graph: null,
    post: null,
    reads,
    probe,
    problems: problems.sort((a, b) => a.line - b.line),
  })
  if (second !== undefined) {
    problems.push({
      line: bodyAt + second.line - 1,
      found: PLAYBOOK_FENCE,
      message: '一页只能有一段“怎么跑”，请合成一段',
    })
    return done()
  }

  const source = first.text
  const counter = new LineCounter()
  const doc = parseDocument(source, { prettyErrors: false, lineCounter: counter })
  const lines = source.split('\n')
  /** 源文字里的一段 → 在文件里的第几行、那里写的是什么。 */
  const at = (from: number, to?: number) => {
    const row = counter.linePos(from).line
    return {
      line: bodyAt + first.line + row - 1,
      found: show(to === undefined ? (lines[row - 1] ?? '') : source.slice(from, to)),
    }
  }
  const whole = { line: bodyAt + first.line - 1, found: PLAYBOOK_FENCE }
  if (utf8Bytes(source) > DELIVERABLE_FILE_MAX_BYTES) {
    problems.push({
      ...whole,
      message: `“怎么跑”不能超过 ${DELIVERABLE_FILE_MAX_BYTES / 1024} KiB`,
    })
    return done()
  }
  for (const e of doc.errors)
    problems.push({
      ...at(Math.min(e.pos[0], source.length)),
      message:
        e.code === 'DUPLICATE_KEY'
          ? '同一个键写了两次，只留一个'
          : '不是合法的 YAML，请检查缩进、冒号和引号',
    })
  visit(doc, {
    Alias(_, node) {
      problems.push({
        ...at(node.range?.[0] ?? 0),
        message: '不能用 YAML 别名（*名字），请把内容直接写出来',
      })
    },
    Pair(_, pair) {
      if (isAlias(pair.key))
        problems.push({
          ...at(pair.key.range?.[0] ?? 0),
          message: '不能用 YAML 别名（*名字），请把内容直接写出来',
        })
    },
  })
  if (problems.length > 0) return done()
  if (!isMap(doc.contents)) {
    problems.push({ ...whole, message: '要写成“键: 值”，至少有 kind 和 gives（几步的写 steps）' })
    return done()
  }

  /** 按路径找到写它的地方；走不到底的（缺了这一项）停在最近的上一层。 */
  const place = (path: readonly PropertyKey[]) => {
    let node: Node | null = doc.contents
    let found: { line: number; found: string } = whole
    for (const key of path) {
      if (isMap(node)) {
        const pair = node.items.find((p) => isScalar(p.key) && String(p.key.value) === String(key))
        const start = (pair?.key as Node | undefined)?.range?.[0]
        if (pair === undefined || start === undefined) break
        node = pair.value as Node | null
        found = at(start, node?.range?.[1] ?? undefined)
      } else if (isSeq(node)) {
        const item = node.items[Number(key)] as Node | undefined
        if (item?.range == null) break
        node = item
        found = at(item.range[0], item.range[1])
      } else break
    }
    return found
  }
  const add = (path: readonly PropertyKey[], message: string) =>
    problems.push({ ...place(path), message })
  const addIssues = (schema: z.ZodType, value: unknown, base: readonly PropertyKey[]): boolean => {
    const parsed = schema.safeParse(value)
    if (parsed.success) return true
    for (const issue of parsed.error.issues) {
      for (const p of issuesToProblems([issue], value, schema)) {
        const name = String(issue.path.at(-1) ?? '')
        add(
          [...base, ...issue.path],
          p.message === '缺少这一项' ? `缺少 ${name}，请补上` : p.message,
        )
      }
    }
    return false
  }

  const raw = doc.toJS({ maxAliasCount: 0 }) as Record<string, unknown>
  const many = raw.steps !== undefined
  opens = many || raw.every !== undefined ? 'run' : 'task'
  const keys: readonly string[] = many ? STEPS_KEYS : ONE_KEYS
  for (const key of Object.keys(raw)) {
    if (keys.includes(key)) continue
    if (Object.hasOwn(UNSUPPORTED, key)) add([key], UNSUPPORTED[key] as string)
    else if (many && ['gives', 'post'].includes(key))
      add([key], `写了 steps 就不能再写 ${key}，写到每一步里`)
    else if (key === 'acts') add([key], ACTS_IN_RUN)
    else if (key === 'result') add([key], '只有写了 steps 的才写 result，去掉它')
    else add([key], `不认识的键；只能写 ${keys.join('、')}`)
  }

  const kindAt = (value: unknown, path: PropertyKey[]): string | null => {
    if (typeof value === 'string' && DELIVERABLE_NAME_RE.test(value) && !value.startsWith('flow-'))
      return value
    add(
      path,
      value === undefined
        ? '缺少 kind，写这类活的名字，例如 kind: weekly-report'
        : 'kind 要小写字母开头，只能有小写字母、数字和 -，不超过 48 个字符，不能以 flow- 开头',
    )
    return null
  }

  const list = (value: unknown, path: PropertyKey[], how: string): unknown[] => {
    if (value === undefined) return []
    if (Array.isArray(value)) return value
    add(path, `${String(path.at(-1))} 要写成列表，${how}`)
    return []
  }
  /** 一份列表里同一个只能写一次。 */
  const once = (path: PropertyKey[]) => {
    const seen = new Set<unknown>()
    return (i: number, v: unknown): boolean => {
      if (seen.has(v)) {
        add([...path, i], '写了两次，去掉一个')
        return false
      }
      seen.add(v)
      return true
    }
  }

  /** 顶层或一步的 `gives`；`draft` 是写错的也在内的几项，给步骤之间的核对用。 */
  const givesAt = (value: unknown, base: PropertyKey[]) => {
    const gives: StepGive[] = []
    const draft: DraftStep['gives'] = []
    const names = new Set<string>()
    let docs = 0
    if (!Array.isArray(value) || value.length === 0) {
      add(base, '缺少要交的东西：gives 是列表，至少写一项')
      return { gives, draft }
    }
    if (value.length > DELIVERABLE_FIELDS_MAX)
      add(
        [...base, DELIVERABLE_FIELDS_MAX],
        `gives 最多 ${DELIVERABLE_FIELDS_MAX} 项，现在 ${value.length} 项`,
      )
    value.forEach((item: unknown, i) => {
      const path = [...base, i]
      if (item === null || typeof item !== 'object' || Array.isArray(item)) {
        add(path, '每一项要写 name、label、type，例如 { name: report, label: 正文, type: doc }')
        return
      }
      const { required: must, ...field } = item as Record<string, unknown>
      if (must !== undefined && typeof must !== 'boolean')
        add([...path, 'required'], 'required 只能写 true 或 false')
      const known = isFieldType(field.type)
        ? FIELD_KEYS[field.type]
        : [...new Set(Object.values(FIELD_KEYS).flat())]
      for (const key of Object.keys(field))
        if (!known.includes(key))
          add([...path, key], `不认识的键；这一项可以写 ${[...known, 'required'].join('、')}`)
      const kept = Object.fromEntries(Object.entries(field).filter(([k]) => known.includes(k)))
      if (isFieldType(field.type)) {
        const parsed = deliverableFieldSpec.safeParse(kept)
        if (parsed.success) {
          const f = parsed.data
          gives.push({ ...f, ...(must === true ? { required: true as const } : {}) })
          if (
            must === true &&
            f.type === 'number' &&
            f.integer &&
            f.min !== undefined &&
            f.max !== undefined &&
            Math.ceil(f.min) > f.max
          )
            add(
              path,
              `${f.min} 到 ${f.max} 之间没有整数，这一项必填却填不了：改 min、max，或去掉 integer`,
            )
        } else addIssues(deliverableFieldSpec, kept, path)
        if (field.type === 'doc' && ++docs === DOC_FIELDS_MAX + 1)
          add(path, `长文（doc）最多 ${DOC_FIELDS_MAX} 项`)
      } else {
        add(
          [...path, 'type'],
          `类型只能写 ${DELIVERABLE_FIELD_TYPES.join('、')}；从几个选项里选用 choice，并写 options`,
        )
        const { name, label, help } = kept
        addIssues(docFieldSpec, { name, label, help, type: 'doc' }, path)
      }
      const { name, type, options } = field
      if (typeof name === 'string') {
        if (names.has(name)) add([...path, 'name'], '字段名重复了，换一个')
        names.add(name)
        draft.push({ name, type, options, required: must === true })
      }
    })
    const total = gives.reduce((n, f) => n + (f.type === 'text' ? f.max_length : 0), 0)
    if (total > DELIVERABLE_TEXT_TOTAL_MAX)
      add(
        base,
        `短文本的 max_length 合计 ${total}，不能超过 ${DELIVERABLE_TEXT_TOTAL_MAX}；调小几项，或改用 doc`,
      )
    if (opens === 'run' && !draft.some((g) => g.required))
      add(base, '至少一项要必填：给最要紧的那一项加上 required: true')
    return { gives, draft }
  }

  const readsAt = (value: unknown, base: PropertyKey[], above: readonly string[]): string[] => {
    const pages = list(value, base, '例如 [internal/report-terms]')
    const max = PLAYBOOK_READS_MAX - above.length
    if (pages.length > max)
      add(
        [...base, max],
        above.length === 0
          ? `必读页最多 ${PLAYBOOK_READS_MAX} 页，现在 ${pages.length} 页`
          : `一步的必读页连同顶层的最多 ${PLAYBOOK_READS_MAX} 页，现在 ${pages.length + above.length} 页`,
      )
    const first = once(base)
    return pages.flatMap((page, i): string[] => {
      const path = [...base, i]
      const tier = typeof page === 'string' ? classifyEntryId(page)?.kind : undefined
      if (tier === 'norm') add(path, '规范会自动随任务带上，不用写进 reads')
      else if (tier === 'research') add(path, '外部调研没有核实过，不能当必读页')
      else if (tier !== 'internal' && tier !== 'skill')
        add(path, '必读页要写成 internal/<名> 或 skills/<名>')
      else if (above.includes(page as string))
        add(path, '顶层已经写了这一页，每一步都会读，去掉这个')
      else if (first(i, page)) {
        reads.push({ id: page as string, ...place(path) })
        return [page as string]
      }
      return []
    })
  }

  const kind = kindAt(raw.kind, ['kind'])
  const one = many ? null : givesAt(raw.gives, ['gives'])
  const topReads = readsAt(raw.reads, ['reads'], [])

  let confirm = false
  const firstCheck = once(['checks'])
  list(raw.checks, ['checks'], '例如 [human_confirm]').forEach((check, i) => {
    const path = ['checks', i]
    if (check === 'human_confirm') {
      if (firstCheck(i, check)) confirm = true
      return
    }
    const entries = check !== null && typeof check === 'object' ? Object.entries(check) : []
    if (entries.length !== 1 || entries[0]?.[0] !== 'hub_probe') {
      add(
        path,
        '只能写 human_confirm，或 { hub_probe: 数据源标识 }；必填项给字段加 required: true，不用写在这里',
      )
      return
    }
    if (opens === 'run')
      add(path, '运行里不能由中枢取证，去掉这一项；要取证的另写成一页开普通任务的做法')
    else if ((skill.header.metadata?.workspace ?? GLOBAL_WORKSPACE_REF) === GLOBAL_WORKSPACE_REF)
      add(path, '只有属于某个项目的页能由中枢取证；全局的做法去掉这一项')
    else if (addIssues(sourceId, entries[0][1], [...path, 'hub_probe'])) {
      if (firstCheck(i, 'hub_probe'))
        probe = { id: entries[0][1] as string, ...place([...path, 'hub_probe']) }
    }
  })
  const firstAct = once(['acts'])
  const acts = many
    ? []
    : list(raw.acts, ['acts'], '例如 [publish]').filter((act, i) => {
        if ((IMPORTANT_ACTS as readonly unknown[]).includes(act)) return firstAct(i, act)
        add(['acts', i], `重要动作只能写 ${IMPORTANT_ACTS.join('、')}`)
        return false
      })

  const nameAt = (value: unknown, path: PropertyKey[], what: string): string | null => {
    if (value === undefined)
      add(
        path,
        `缺少 ${String(path.at(-1))}，写${what}，例如 ${String(path.at(-1))}: ${path.at(-1) === 'id' ? 'draft' : 'writer'}`,
      )
    else if (!flowKey.safeParse(value).success)
      add(path, `${what}要小写字母开头，只能有小写字母、数字和 -，最多 20 个字符`)
    else if (STEP_RESERVED.includes(value as string))
      add(path, `${String(value)} 留给程序用，换一个名字`)
    else return value as string
    return null
  }
  const post = many || raw.post === undefined ? null : nameAt(raw.post, ['post'], '哪个岗位做')

  let every: PlaybookEvery | null = null
  if (raw.every !== undefined && addIssues(everySpec, raw.every, ['every']))
    every = raw.every as PlaybookEvery
  /** 只有一项的"字段: 选项"。 */
  const pairAt = (value: unknown, path: PropertyKey[], how: string) => {
    const entries =
      value !== null && typeof value === 'object' && !Array.isArray(value)
        ? Object.entries(value)
        : []
    const [field, option] = entries[0] ?? []
    if (entries.length === 1 && field !== undefined && typeof option === 'string')
      return { field, value: option }
    add(path, `要恰好写一项“字段: 选项”，例如 ${how}`)
    return null
  }
  let expect: StepGraph['expect'] = null
  if (raw.expect !== undefined) {
    if (opens === 'task')
      add(['expect'], '每次开出来是一张普通任务的页不写 expect；写了 every 或 steps 的才有')
    else expect = pairAt(raw.expect, ['expect'], '{ state: 正常 }')
  }

  if (opens === 'task') {
    const { gives } = one as NonNullable<typeof one>
    const required = (one as NonNullable<typeof one>).draft.filter((g) => g.required)
    if (problems.length === 0 && required.length === 0 && !confirm)
      add(['gives'], '没有东西可查：给至少一项加上 required: true，或写 checks: [human_confirm]')
    if (problems.length > 0) return done()
    const asked = done().probe
    const spec = specOf(description, kind as string, gives, {
      ...(asked === null ? {} : { probe: asked.id }),
      confirm,
      acts,
    })
    if (!spec.ok) {
      for (const message of spec.problems) problems.push({ ...whole, message })
      return done()
    }
    return { ...done(), deliverable: { name: kind as string, spec: spec.spec }, post }
  }

  if (!many) {
    if (raw.acts !== undefined) add(['acts'], ACTS_IN_RUN)
    if (raw.post === undefined)
      add(['every'], '自己开始的页要写由哪个岗位做：加一行 post，例如 post: writer')
  }
  /** 每一步，连同写错的：核对时剩下的照样看，好一次列全。 */
  const drafts: DraftStep[] = []
  const steps: GraphStep[] = []
  if (one !== null) {
    drafts.push({ ...EMPTY_DRAFT, id: STEP_MAIN, post, gives: one.draft })
    steps.push({
      id: STEP_MAIN,
      post: post ?? '',
      goal: short(FLOW_GOAL_MAX),
      kind: kind ?? '',
      gives: one.gives,
      reads: topReads,
      copies: 1,
      after: [],
    })
  }
  const max = FLOW_STEPS_MAX - (confirm ? 1 : 0)
  const rawSteps = many ? list(raw.steps, ['steps'], '每一项是一步') : []
  if (many && rawSteps.length === 0 && Array.isArray(raw.steps)) add(['steps'], '至少写一步')
  if (rawSteps.length > max)
    add(
      ['steps', max],
      confirm
        ? `给你看一次算一步，写了 human_confirm 的最多 ${max} 步，现在 ${rawSteps.length} 步`
        : `最多 ${max} 步，现在 ${rawSteps.length} 步`,
    )
  rawSteps.forEach((value, i) => {
    const at = (...rest: PropertyKey[]): PropertyKey[] => ['steps', i, ...rest]
    if (value === null || typeof value !== 'object' || Array.isArray(value)) {
      add(at(), '每一步要写 id、post、do、gives')
      return
    }
    const s = value as Record<string, unknown>
    for (const key of Object.keys(s)) {
      if ((STEP_KEYS as readonly string[]).includes(key)) continue
      if (Object.hasOwn(UNSUPPORTED, key)) add(at(key), UNSUPPORTED[key] as string)
      else if (key === 'checks') add(at(key), '给你看一次写在顶层：checks: [human_confirm]')
      else if (key === 'acts') add(at(key), ACTS_IN_RUN)
      else add(at(key), `不认识的键；一步只能写 ${STEP_KEYS.join('、')}`)
    }
    const id = nameAt(s.id, at('id'), '这一步的标识')
    const by = nameAt(s.post, at('post'), '哪个岗位做')
    const goal = typeof s.do === 'string' ? s.do.trim() : ''
    if (goal === '') add(at('do'), '缺少 do，用一句话写这一步做什么')
    else if (codePoints(goal) > FLOW_GOAL_MAX)
      add(
        at('do'),
        `最多 ${FLOW_GOAL_MAX} 个字，现在 ${codePoints(goal)} 个；细节写在正文或必读页里`,
      )
    const { gives, draft } = givesAt(s.gives, at('gives'))
    const own = s.kind === undefined ? kind : kindAt(s.kind, at('kind'))
    const more = readsAt(s.reads, at('reads'), topReads)
    const int = (key: string, low: number, high: number): number | null => {
      const n = s[key]
      if (n === undefined) return null
      if (Number.isInteger(n) && (n as number) >= low && (n as number) <= high) return n as number
      add(at(key), `要写 ${low} 到 ${high} 的整数`)
      return null
    }
    const copies = int('copies', 1, FLOW_SEATS_MAX) ?? 1
    const at_least = int('at_least', 1, FLOW_SEATS_MAX)
    if (s.different_models !== undefined && s.different_models !== true)
      add(at('different_models'), '只能写 true；不要求就去掉这一行')
    const ids = (key: 'after' | 'not_by' | 'other_model'): string[] => {
      const first = once(at(key))
      return list(s[key], at(key), '例如 [draft]').flatMap((v, n): string[] => {
        if (typeof v === 'string') return first(n, v) ? [v] : []
        add(at(key, n), '这里写步骤的 id')
        return []
      })
    }
    const [after, not_by, other_model] = [ids('after'), ids('not_by'), ids('other_model')]
    let back: { field: string; value: string } | null = null
    let times: number = FLOW_BACK_DEFAULT
    if (s.back !== undefined) {
      const how = 'back: { when: { verdict: 要改 }, max: 2 }'
      if (s.back === null || typeof s.back !== 'object' || Array.isArray(s.back))
        add(at('back'), `要写成 ${how}`)
      else {
        const { when, max: most, ...rest } = s.back as Record<string, unknown>
        for (const key of Object.keys(rest))
          add(
            at('back', key),
            key === 'to' ? '不用写退回给谁，就是它接着的那一步' : `不认识的键；要写成 ${how}`,
          )
        back = pairAt(when, at('back', 'when'), '{ verdict: 要改 }')
        if (most !== undefined) {
          if (Number.isInteger(most) && (most as number) >= 1 && (most as number) <= FLOW_BACK_MAX)
            times = most as number
          else add(at('back', 'max'), `最多退几次要写 1 到 ${FLOW_BACK_MAX} 的整数`)
        }
      }
    }
    const different_models = s.different_models === true
    drafts.push({
      id,
      post: by,
      gives: draft,
      copies,
      after,
      at_least,
      different_models,
      not_by,
      other_model,
      back,
    })
    steps.push({
      id: id ?? '',
      post: by ?? '',
      goal,
      kind: own ?? '',
      gives,
      reads: [...topReads, ...more],
      copies,
      after,
      ...(at_least === null ? {} : { at_least }),
      ...(different_models ? { different_models } : {}),
      ...(not_by.length === 0 ? {} : { not_by }),
      ...(other_model.length === 0 ? {} : { other_model }),
      ...(back === null ? {} : { back: { when: { [back.field]: back.value }, max: times } }),
    })
  })
  let chosen: string | null = null
  if (many && raw.result !== undefined) {
    if (typeof raw.result === 'string') chosen = raw.result
    else add(['result'], '写哪一步的结果是最后结果，例如 result: merge')
  }
  const checked = stepProblems({ steps: drafts, result: chosen, expect, confirm })
  for (const p of checked.problems)
    add(one !== null && p.path[0] === 'steps' ? ['gives'] : p.path, p.message)
  if (problems.length > 0) return done()
  steps.forEach((s, i) => {
    const spec = specOf(s.goal, s.kind, s.gives, { confirm: false, acts: [] })
    if (!spec.ok)
      for (const message of spec.problems) add(one !== null ? ['gives'] : ['steps', i], message)
  })
  if (problems.length > 0) return done()
  const result = checked.result as string
  const field = steps
    .find((s) => s.id === result)
    ?.gives.find((g) => g.type === 'doc' && g.required)?.name
  const last = steps.find((s) => !steps.some((x) => x.after.includes(s.id))) as GraphStep
  return {
    ...done(),
    graph: {
      id: skill.header.name,
      name: short(FLOW_NAME_MAX),
      use_when: short(FLOW_USE_WHEN_MAX),
      steps,
      confirm: confirm ? { after: last.id, field: field as string } : null,
      result,
      expect,
      every,
    },
  }
}

const ACTS_IN_RUN =
  '运行里的每一步都是只读的，不能写 acts；要发布、花钱这类动作，走完后按结果另建一张普通任务'
const EMPTY_DRAFT: DraftStep = {
  id: null,
  post: null,
  gives: [],
  copies: 1,
  after: [],
  at_least: null,
  different_models: false,
  not_by: [],
  other_model: [],
  back: null,
}
const everySpec = z.strictObject(scheduleShape).superRefine(oneSchedule)

/** 编成一份交付约定的全文；`title` 太长照字数截短。 */
function specOf(
  title: string,
  kind: string,
  gives: readonly StepGive[],
  o: { probe?: string; confirm: boolean; acts: unknown[] },
): { ok: true; spec: DeliverableSpec } | { ok: false; problems: string[] } {
  const checked = checkDeliverableSpec(
    {
      title: specTitle(title, kind),
      fields: gives.map(({ required: _required, ...field }) => field),
      checks: [
        ...(gives.some((g) => g.required) ? [requiredCheck(gives)] : []),
        ...(o.probe === undefined ? [] : [{ checker: 'hub_probe', params: { source: o.probe } }]),
        ...(o.confirm ? [{ checker: 'human_confirm' }] : []),
      ],
      ...(o.acts.length > 0 ? { acts: o.acts } : {}),
    },
    { registeredSecrets: NO_REGISTERED_SECRETS },
  )
  return checked.ok ? checked : { ok: false, problems: checked.problems.map((p) => p.message) }
}

/** 核对必读页要用到的部分；`workspace` 全局是 `ws/global`。 */
export interface PlaybookPageFact {
  workspace: string
  current: boolean
}

/** 角色写的必读页不存在和它看不到，都是这一句。 */
export const PLAYBOOK_READ_MISSING_TEXT = '这一页不存在，或者你看不到它；检查标识有没有写错'

/** 必读页指得对不对。`find` 对不存在的、这位读者看不到的都返回 null。 */
export function playbookRefProblems(
  self: { id: string; workspace: string },
  reads: readonly PlaybookRead[],
  find: (id: string) => PlaybookPageFact | null,
  owner = true,
): PlaybookProblem[] {
  return reads.flatMap(({ id, ...where }) => {
    const wrong = (message: string) => [{ ...where, message }]
    if (id === self.id) return wrong('不用写这页自己，它本来就要读')
    const page = find(id)
    if (page === null)
      return wrong(owner ? '这一页不存在，检查标识有没有写错' : PLAYBOOK_READ_MISSING_TEXT)
    if (page.workspace !== GLOBAL_WORKSPACE_REF && page.workspace !== self.workspace)
      return wrong(
        self.workspace === GLOBAL_WORKSPACE_REF
          ? '这一页属于某个项目；全局的做法只能写全局的页'
          : '这一页属于别的项目；只能写同一个项目或全局的页',
      )
    return page.current ? [] : wrong('这一页已经被取代，换成新的那一页')
  })
}

/** 两处的问题合成一份，按行排。 */
export const playbookIssues = (
  book: Pick<Playbook, 'problems'>,
  refs: readonly PlaybookProblem[],
): PlaybookProblem[] => [...book.problems, ...refs].sort((a, b) => a.line - b.line)
