import { isAlias, isMap, isScalar, isSeq, LineCounter, type Node, parseDocument, visit } from 'yaml'
import type { z } from 'zod'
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
  DELIVERABLE_TITLE_MAX,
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
import { redactSecrets } from '../ledger/redact.ts'
import { GLOBAL_WORKSPACE_REF } from '../search/visibility.ts'
import { classifyEntryId } from './paths.ts'
import { fitGraphemes, utf8Bytes } from './text.ts'

/**
 * 做法页的"怎么跑"（add-playbook-pages P1）：技能 `SKILL.md` 正文里信息串恰好是 `yaml raindown-run` 的围栏代码块。
 * 这里认出它、把问题一次列全、编成交付约定的全文。只看文字，不读文件；必读页对不对由调用方给出条目后再核
 * （`playbookRefProblems`），两处的问题用 `playbookIssues` 合成一份。
 */

export const PLAYBOOK_FENCE = 'yaml raindown-run'
export const PLAYBOOK_READS_MAX = 5
/** 做法和必读页合计最多几页。 */
export const PLAYBOOK_PAGES_MAX = PLAYBOOK_READS_MAX + 1

const KEYS = ['kind', 'gives', 'reads', 'checks', 'acts'] as const
/** 以后会有、现在写了要说清楚的键。 */
const LATER_KEYS: readonly string[] = ['steps', 'every']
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
  /** 编好的交付约定名与全文；写法有问题时为 null。 */
  deliverable: { name: string; spec: DeliverableSpec } | null
  /** 写法对的必读页，按写的次序；存不存在另核。 */
  reads: PlaybookRead[]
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

const show = (text: string): string =>
  fitGraphemes(redactSecrets(text.trim().split('\n')[0] ?? ''), (s) => s.length <= FOUND_MAX).text

/**
 * 读出一页技能的"怎么跑"；没有这个代码块为 null。`text` 是 `SKILL.md` 全文，`body` 是头部之后的正文，
 * `description` 用来编交付约定的标题。
 */
export function parsePlaybook(skill: {
  text: string
  body: string
  description: string
}): Playbook | null {
  const [first, second] = runFences(skill.body)
  if (first === undefined) return null
  const bodyAt = skill.text.slice(0, skill.text.length - skill.body.length).split('\n').length
  const problems: PlaybookProblem[] = []
  const reads: PlaybookRead[] = []
  const done = (): Playbook => ({
    deliverable: null,
    reads,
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
    problems.push({ ...whole, message: '要写成“键: 值”，至少有 kind 和 gives' })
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
  for (const key of Object.keys(raw)) {
    if (LATER_KEYS.includes(key)) add([key], `${key} 这一版还不支持，请先去掉`)
    else if (!(KEYS as readonly string[]).includes(key))
      add([key], `不认识的键；只能写 ${KEYS.join('、')}`)
  }

  const { kind } = raw
  const kindOk =
    typeof kind === 'string' && DELIVERABLE_NAME_RE.test(kind) && !kind.startsWith('flow-')
  if (!kindOk)
    add(
      ['kind'],
      kind === undefined
        ? '缺少 kind，写这类活的名字，例如 kind: weekly-report'
        : 'kind 要小写字母开头，只能有小写字母、数字和 -，不超过 48 个字符，不能以 flow- 开头',
    )

  const fields: z.output<typeof deliverableFieldSpec>[] = []
  const required: string[] = []
  const names = new Set<string>()
  let docs = 0
  if (!Array.isArray(raw.gives) || raw.gives.length === 0) {
    add(['gives'], '缺少要交的东西：gives 是列表，至少写一项')
  } else {
    if (raw.gives.length > DELIVERABLE_FIELDS_MAX)
      add(
        ['gives', DELIVERABLE_FIELDS_MAX],
        `gives 最多 ${DELIVERABLE_FIELDS_MAX} 项，现在 ${raw.gives.length} 项`,
      )
    raw.gives.forEach((item: unknown, i) => {
      const path = ['gives', i]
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
        if (parsed.success) fields.push(parsed.data)
        else addIssues(deliverableFieldSpec, kept, path)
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
      const { name } = field
      if (typeof name === 'string') {
        if (names.has(name)) add([...path, 'name'], '字段名重复了，换一个')
        names.add(name)
        if (must === true) required.push(name)
      }
    })
    const total = fields.reduce((n, f) => n + (f.type === 'text' ? f.max_length : 0), 0)
    if (total > DELIVERABLE_TEXT_TOTAL_MAX)
      add(
        ['gives'],
        `短文本的 max_length 合计 ${total}，不能超过 ${DELIVERABLE_TEXT_TOTAL_MAX}；调小几项，或改用 doc`,
      )
  }

  const list = (key: 'reads' | 'checks' | 'acts', how: string): unknown[] => {
    const v = raw[key]
    if (v === undefined) return []
    if (Array.isArray(v)) return v
    add([key], `${key} 要写成列表，${how}`)
    return []
  }
  const seen = new Set<unknown>()
  const once = (key: string, i: number, v: unknown): boolean => {
    const tag = `${key}:${String(v)}`
    if (seen.has(tag)) {
      add([key, i], '写了两次，去掉一个')
      return false
    }
    seen.add(tag)
    return true
  }
  const pages = list('reads', '例如 [internal/report-terms]')
  if (pages.length > PLAYBOOK_READS_MAX)
    add(
      ['reads', PLAYBOOK_READS_MAX],
      `必读页最多 ${PLAYBOOK_READS_MAX} 页，现在 ${pages.length} 页`,
    )
  pages.forEach((page, i) => {
    const tier = typeof page === 'string' ? classifyEntryId(page)?.kind : undefined
    if (tier === 'norm') add(['reads', i], '规范会自动随任务带上，不用写进 reads')
    else if (tier === 'research') add(['reads', i], '外部调研没有核实过，不能当必读页')
    else if (tier !== 'internal' && tier !== 'skill')
      add(['reads', i], '必读页要写成 internal/<名> 或 skills/<名>')
    else if (once('reads', i, page)) reads.push({ id: page as string, ...place(['reads', i]) })
  })
  let confirm = false
  list('checks', '例如 [human_confirm]').forEach((check, i) => {
    if (check !== 'human_confirm')
      add(['checks', i], '这一版只能写 human_confirm；必填项给字段加 required: true，不用写在这里')
    else if (once('checks', i, check)) confirm = true
  })
  const acts = list('acts', '例如 [publish]').filter((act, i) => {
    if ((IMPORTANT_ACTS as readonly unknown[]).includes(act)) return once('acts', i, act)
    add(['acts', i], `重要动作只能写 ${IMPORTANT_ACTS.join('、')}`)
    return false
  })
  if (problems.length === 0 && required.length === 0 && !confirm)
    add(['gives'], '没有东西可查：给至少一项加上 required: true，或写 checks: [human_confirm]')
  if (problems.length > 0) return done()

  const title = fitGraphemes(
    skill.description.replace(/\s+/g, ' ').trim(),
    (s) => s.length <= DELIVERABLE_TITLE_MAX,
  ).text.trim()
  const checked = checkDeliverableSpec(
    {
      title: title || kind,
      fields,
      checks: [
        ...(required.length > 0
          ? [{ checker: 'required_fields', params: { fields: required } }]
          : []),
        ...(confirm ? [{ checker: 'human_confirm' }] : []),
      ],
      ...(acts.length > 0 ? { acts } : {}),
    },
    { registeredSecrets: NO_REGISTERED_SECRETS },
  )
  if (!checked.ok) {
    for (const p of checked.problems) problems.push({ ...whole, message: p.message })
    return done()
  }
  return { deliverable: { name: kind as string, spec: checked.spec }, reads, problems: [] }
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
