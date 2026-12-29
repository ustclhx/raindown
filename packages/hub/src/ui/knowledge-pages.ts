import {
  boardColumn,
  type DeliverableSpec,
  hideSecrets,
  IMPORTANT_ACT_TEXT,
  type KnowledgeSkill,
  type KnowledgeSnapshot,
  type NormHeader,
  type PlaybookProblem,
  parsePlaybook,
  playbookIssues,
  playbookOf,
  playbookProblemText,
  playbookRefProblems,
  type RegisteredSecrets,
  type StepGraph,
  signOffReason,
  splitKbText,
  type TaskKnowledge,
  type TaskView,
  type TrustedEntry,
  trustedEntryOf,
} from '@raindown/core'
import type { Status } from '@raindown/ui'
import type { LedgerStore } from '../ledger/store.ts'
import { readTaskStage } from '../ledger/task-stage.ts'
import { canvasOfPage, versionText } from './canvas-model.ts'
import { EXTERNAL_TASK, foldTask } from './chat-shown.ts'
import { NORM_CHECK_CHOICES } from './knowledge-form.ts'
import {
  confirmField,
  flowLines,
  type PlaybookFlow,
  type PlaybookStep,
  stepOrder,
  stepRules,
  stepWho,
} from './playbook-steps.ts'
import { GLOBAL_REF } from './project-names.ts'
import { webWording } from './wording.tsx'

/** 知识页的取值（add-playbook-pages P10）：分到哪一组、做法页写什么、哪些任务用过一页。只算，不出页面。 */

// ---------- 分组 ----------

export const KB_GROUPS = ['must', 'reference', 'unverified'] as const
export type KbGroup = (typeof KB_GROUPS)[number]
export const GROUP_TEXT: Record<KbGroup, { name: string; help: string }> = {
  must: { name: '必须照做', help: '建任务时带上，角色要照着做' },
  reference: { name: '供参考', help: '角色需要时来查' },
  unverified: { name: '未核实', help: '从外面查来的，不能直接当真' },
}

type Knowledge = Extract<KnowledgeSnapshot, { state: 'ok' }>
const skillName = (id: string) => id.slice('skills/'.length)

/** 是不是做法页。写坏了的也算：它要在“必须照做”里等着改好。 */
export const isPlaybook = (know: KnowledgeSnapshot, id: string): boolean =>
  know.state === 'ok' && id.startsWith('skills/') && know.skills.get(skillName(id))?.run != null

/** 一条知识叫什么：做法用描述，其余技能用名字，别的用标题。 */
export function entryTitle(e: TrustedEntry, know: KnowledgeSnapshot): string {
  if (e.tier !== 'skill') return e.header.title
  return isPlaybook(know, e.id) ? e.header.description : e.header.name
}

// ---------- 规范怎么核 ----------

export function normCheckText(
  check: NormHeader['check'],
  roleName: (id: string) => string,
): string {
  if (check === undefined || typeof check === 'string') return NORM_CHECK_CHOICES.remind
  return 'reviewer' in check ? `由 ${roleName(check.reviewer)} 核` : '由程序核'
}

// ---------- 做法页 ----------

type Field = DeliverableSpec['fields'][number]

/** 要交的一项写成什么样。 */
export function giveText(f: Field): string {
  switch (f.type) {
    case 'text':
      return `短文，最多 ${f.max_length} 字`
    case 'choice':
      return `从“${f.options.join('、')}”里选一个`
    case 'number': {
      const kind = f.integer ? '整数' : '数字'
      if (f.min !== undefined && f.max !== undefined) return `${kind}，${f.min} 到 ${f.max}`
      if (f.min !== undefined) return `${kind}，不小于 ${f.min}`
      return f.max === undefined ? kind : `${kind}，不大于 ${f.max}`
    }
    case 'evidence':
      return `网址、文件位置这类线索，最多 ${f.max_items} 条`
    case 'doc':
      return '长文'
  }
}

/** 交付要求里必填的字段。 */
export const requiredFields = (spec: Pick<DeliverableSpec, 'checks'>): Set<string> =>
  new Set(
    spec.checks.flatMap((c) =>
      c.checker === 'required_fields' ? (c.params as { fields: string[] }).fields : [],
    ),
  )
/** 不勾“我要亲自看”也要签收。 */
export const wantsOwner = (spec: Pick<DeliverableSpec, 'checks'>): boolean =>
  signOffReason({ owner_sign_off: false }, { spec }) !== null

export interface PlaybookNorm {
  id: string
  title: string
  /** 只在这个项目里适用；做法和规范属于同一个项目、或规范管所有项目时为 null。 */
  only: string | null
  /** 还没生效：从哪天起要守。已经生效为 null。 */
  from: string | null
}
export interface PlaybookView {
  gives: { label: string; how: string; required: boolean }[]
  reads: { id: string; title: string | null }[]
  /** 怎么核，一句一条。 */
  checks: string[]
  norms: PlaybookNorm[]
  /** 开出来是一次运行的：每一步写什么；这时上面几样是空的。 */
  flow: PlaybookFlow | null
  /** 这页连同必读页一共多少字；写坏了、有哪页读不到时为 null。 */
  words: number | null
  /** 为什么现在不能用它建任务；能用时是空的。 */
  problems: string[]
  /** 按这页新建任务的地址；不能用时为 null。 */
  open: string | null
}

/** 文件头部占了几行：表单里只看得到正文，行号要减去它。 */
export const headerLines = (text: string): number => {
  const parts = splitKbText(text)
  return parts === null ? 0 : text.slice(0, text.length - parts.body.length).split('\n').length - 1
}

/** 做法里的一处问题，行号按正文数。说明里给写程序的人看的词换掉。 */
const problemWords = (text: string): string =>
  webWording(
    text
      .replaceAll('不是合法的 YAML，', '写法不对，')
      .replaceAll('不能用 YAML 别名（*名字）', '不能用“*名字”这种写法')
      .replaceAll('不认识的键', '不认识这个名字')
      .replaceAll('同一个键', '同一个名字')
      .replaceAll('“键: 值”', '“名字: 内容”')
      // 列出能写哪几项的那句里，它是要照抄的字，不换。
      .replaceAll('短文本的 max_length 合计', '短文的字数上限合计'),
  )
export const playbookProblemLine = (p: PlaybookProblem, header: number): string =>
  `正文${problemWords(playbookProblemText({ ...p, line: p.line - header }))}`
/** 保存被拒时的说明（`playbookProblemText` 写的）换成按正文数的行号。 */
export const playbookIssueText = (message: string, header: number): string =>
  problemWords(message.replace(/^第 (\d+) 行/, (_, n) => `正文第 ${Number(n) - header} 行`))

export const newTaskHref = (playbook: string, workspace: string | null): string =>
  `/ui/tasks/new?${workspace === null || workspace === GLOBAL_REF ? '' : `workspace=${encodeURIComponent(workspace)}&`}playbook=${encodeURIComponent(playbook)}`

const FOLDER_BROKEN =
  '这个技能的文件夹里有用不了的文件（不是文字、太大、太多，或不是正常文件）。请在知识库文件夹里删掉或换掉它'

/** 适用这页做法的规范：按它写的这类活和项目，已经生效的在前。 */
const normsFor = (
  know: Knowledge,
  kind: string,
  workspace: string | null,
  today: string,
): PlaybookNorm[] =>
  know.norms
    .filter(
      ({ header: h }) =>
        (h.deliverables === undefined || h.deliverables.includes(kind)) &&
        (workspace === null || h.workspace === undefined || h.workspace === workspace),
    )
    .map(({ id, header: h }) => ({
      id,
      title: h.title,
      only: workspace === null ? (h.workspace ?? null) : null,
      from: h.effective_on > today ? h.effective_on : null,
    }))
    .sort((a, b) => ((a.from ?? '') < (b.from ?? '') ? -1 : a.from === b.from ? 0 : 1))

/** 交了以后按规范核的角色；`only` 是只在这个项目里核。所有项目都核的，不再按项目重写一遍。 */
export interface PlaybookReviewer {
  role: string
  only: string | null
}
function reviewersFor(
  know: Knowledge,
  o: { kind: string; today: string; applies: (workspace: string) => boolean },
): PlaybookReviewer[] {
  const all = know.norms.flatMap(({ header: h }) =>
    typeof h.check === 'object' &&
    'reviewer' in h.check &&
    h.effective_on <= o.today &&
    (h.deliverables === undefined || h.deliverables.includes(o.kind)) &&
    (h.workspace === undefined || o.applies(h.workspace))
      ? [{ role: h.check.reviewer, only: h.workspace ?? null }]
      : [],
  )
  return all.filter(
    (r, i) =>
      all.findIndex((x) => x.role === r.role && x.only === r.only) === i &&
      (r.only === null || !all.some((x) => x.role === r.role && x.only === null)),
  )
}
export const reviewerLine = (who: string, project: string | null): string =>
  `${project === null ? '' : `在项目“${project}”里，`}交了以后由 ${who} 按规范核一遍，没做到会退回去改。`
/** 交的时候程序核对什么：读过要读的几页没有；有必填项的，填齐没有。 */
export const programLine = (o: { reads: boolean; required: boolean }): string => {
  const read = `角色读过这一页${o.reads ? '和必读的几页' : ''}没有`
  return o.required
    ? `交的时候程序核对两样：${read}，必填项填齐没有。缺了就退回去补。`
    : `交的时候程序核对${read}。没读就退回去补。`
}
/** 做法里写了重要的事时的一句；没写为 null。 */
export const actsLine = (spec: Pick<DeliverableSpec, 'acts'>): string | null =>
  spec.acts?.length
    ? `会做重要的事：${spec.acts.map((a) => IMPORTANT_ACT_TEXT[a]).join('、')}。每一件动手前都先问你；你没点头就做了，或没写明是哪次点的头，做完等你签收。`
    : null
export const SIGN_OFF_LINE = '都没问题后要你签收才算完成。'

export interface PlaybookViewContext {
  today: string
  titleOf: (id: string) => string | null
  /** 正文多少字；读不到为 null。 */
  wordsOf: (id: string) => number | null
  roleOf: (id: string) => string
  projectOf: (workspace: string) => string
}
/** 看得见的字数，空白不算。 */
export const wordCount = (text: string): number => [...text.replace(/\s+/g, '')].length

/** 做法页另写的一块；不是做法页为 null。`header` 是头部占几行。 */
export function playbookView(
  know: KnowledgeSnapshot,
  id: string,
  o: PlaybookViewContext & { header: number },
): PlaybookView | null {
  if (know.state !== 'ok' || !isPlaybook(know, id)) return null
  const skill = know.skills.get(skillName(id)) as KnowledgeSkill
  const run = skill.run as NonNullable<KnowledgeSkill['run']>
  return viewOf(know, { id, workspace: skill.workspace, run }, o, [
    ...run.problems.map((p) => playbookProblemLine(p, o.header)),
    ...(skill.pin === null ? [FOLDER_BROKEN] : []),
  ])
}

/** 还没保存的一页：按此刻的知识库看它会怎么走；不是做法、头部写坏了为 null。 */
export function playbookDraft(
  know: KnowledgeSnapshot,
  id: string,
  text: string,
  o: PlaybookViewContext,
): PlaybookView | null {
  if (know.state !== 'ok') return null
  const read = trustedEntryOf(`${id}/SKILL.md`, new TextEncoder().encode(text))
  if (!read.ok || read.entry.tier !== 'skill') return null
  const { header, body, workspaces } = read.entry
  const book = parsePlaybook({ text, body, header })
  if (book === null) return null
  const workspace = workspaces[0] ?? GLOBAL_REF
  const pageOf = (page: string) => {
    if (!page.startsWith('skills/')) return know.notes.get(page) ?? null
    const skill = know.skills.get(skillName(page))
    return skill?.pin ? { workspace: skill.workspace ?? GLOBAL_REF, current: true } : null
  }
  const problems = playbookIssues(book, playbookRefProblems({ id, workspace }, book.reads, pageOf))
  const own = wordCount(body)
  return viewOf(
    know,
    {
      id,
      draft: true,
      title: header.description,
      workspace: workspace === GLOBAL_REF ? null : workspace,
      run: { ...book, reads: [...new Set(book.reads.map((r) => r.id))] },
    },
    { ...o, wordsOf: (page) => (page === id ? own : o.wordsOf(page)) },
    problems.map((p) => playbookProblemLine(p, headerLines(text))),
  )
}

function viewOf(
  know: Knowledge,
  page: {
    id: string
    workspace: string | null
    draft?: boolean
    /** 还没保存的那一页叫什么：表单里填的描述。 */
    title?: string | undefined
    run: Pick<NonNullable<KnowledgeSkill['run']>, 'deliverable' | 'graph' | 'reads'>
  },
  o: PlaybookViewContext,
  problems: string[],
): PlaybookView {
  const { workspace: own } = page
  const { deliverable, graph, reads } = page.run
  const spec = deliverable?.spec
  const required = spec ? requiredFields(spec) : new Set<string>()
  const titled = (ids: readonly string[]) => ids.map((id) => ({ id, title: o.titleOf(id) }))
  const reviewers = deliverable
    ? reviewersFor(know, {
        kind: deliverable.name,
        today: o.today,
        applies: (ws) => own === null || own === ws,
      })
    : []
  const norms = (kind: string) =>
    normsFor(know, kind, own, o.today).map((n) => ({ ...n, only: n.only && o.projectOf(n.only) }))
  const lengths = [page.id, ...reads].map(o.wordsOf)
  const ok = problems.length === 0
  const flowOf = (graph: StepGraph): PlaybookFlow => {
    const steps = stepOrder(graph).map(
      (s): PlaybookStep => ({
        id: s.id,
        title: s.goal,
        who: stepWho(s),
        rules: stepRules(graph, s),
        gives: s.gives.map((g) => ({
          label: g.label,
          how: giveText(g),
          required: g.required === true,
        })),
        reads: titled(s.reads),
        norms: norms(s.kind).map((n) => {
          const check = know.norms.find((x) => x.id === n.id)?.header.check
          return {
            ...n,
            reviewer:
              typeof check === 'object' && 'reviewer' in check ? o.roleOf(check.reviewer) : null,
          }
        }),
      }),
    )
    return {
      steps,
      lines: flowLines(graph),
      confirm: confirmField(graph),
      canvas: canvasOfPage(graph, {
        titleOf: (id) => (id === page.id && page.title ? page.title : o.titleOf(id)),
        versionOf: (id) =>
          page.draft === true && id === page.id
            ? '还没保存'
            : versionText(
                know.notes.get(id)?.version ??
                  (know.skills.get(skillName(id))?.pin?.version as number | null | undefined) ??
                  null,
              ),
        normsOf: (step) => steps.find((s) => s.id === step)?.norms.length ?? 0,
      }),
    }
  }
  return {
    gives: (spec?.fields ?? []).map((f) => ({
      label: f.label,
      how: giveText(f),
      required: required.has(f.name),
    })),
    reads: graph === null ? titled(reads) : [],
    checks: spec
      ? [
          programLine({ reads: reads.length > 0, required: required.size > 0 }),
          ...reviewers.map(({ role, only }) =>
            reviewerLine(o.roleOf(role), only === null || own !== null ? null : o.projectOf(only)),
          ),
          wantsOwner(spec) ? SIGN_OFF_LINE : '都没问题就自动完成，有问题再找你。',
          ...[actsLine(spec) ?? []].flat(),
        ]
      : [],
    norms: deliverable ? norms(deliverable.name) : [],
    flow: graph === null || !ok ? null : flowOf(graph),
    words: !ok || lengths.includes(null) ? null : lengths.reduce<number>((n, x) => n + (x ?? 0), 0),
    problems,
    open: ok ? newTaskHref(skillName(page.id), own) : null,
  }
}

/** 能用来建任务的一页做法，和选中它时要写明的几样。 */
export interface PlaybookChoice {
  name: string
  description: string
  /** 哪些项目能用。 */
  workspaces: string[]
  gives: { label: string; required: boolean }[]
  reads: { id: string; title: string }[]
  reviewers: PlaybookReviewer[]
  /** 会做重要的事时的一句。 */
  acts: string | null
  /** 要本人签收。 */
  human_confirm: boolean
}
export function playbooksFor(
  know: KnowledgeSnapshot,
  o: { workspaces: readonly string[]; today: string; titleOf: (id: string) => string | null },
): PlaybookChoice[] {
  if (know.state !== 'ok') return []
  return [...know.skills.values()].flatMap((skill) => {
    if (skill.run === null) return []
    const usable = o.workspaces.flatMap((ws) => {
      const book = playbookOf(know, skill.name, ws)
      return book.ok && book.data.opens === 'task' ? [{ ws, book: book.data }] : []
    })
    const book = usable[0]?.book
    if (book === undefined) return []
    const { name, spec } = book.deliverable
    const required = requiredFields(spec)
    return [
      {
        name: skill.name,
        description: skill.pin?.description ?? skill.name,
        workspaces: usable.map((u) => u.ws),
        gives: spec.fields.map((f) => ({ label: f.label, required: required.has(f.name) })),
        reads: book.reads.map((r) => ({ id: r.id, title: o.titleOf(r.id) ?? r.id })),
        reviewers: reviewersFor(know, {
          kind: name,
          today: o.today,
          applies: (workspace) => usable.some((u) => u.ws === workspace),
        }),
        acts: actsLine(spec),
        human_confirm: wantsOwner(spec),
      },
    ]
  })
}
/** 这个项目里开得出普通任务的做法页，按名字认；总入口派活只能选这几页。 */
export const taskPlaybooks = (
  know: KnowledgeSnapshot,
  workspace: string,
): { name: string; title: string }[] =>
  know.state !== 'ok'
    ? []
    : [...know.skills.values()].flatMap((s) => {
        const book = s.run === null ? null : playbookOf(know, s.name, workspace)
        return book?.ok && book.data.opens === 'task'
          ? [{ name: s.name, title: s.pin?.description ?? s.name }]
          : []
      })
const usable = (s: KnowledgeSkill) =>
  s.run === null || (s.pin !== null && s.run.problems.length === 0)
/** 这个技能能照常用；只有写坏了的做法不能。 */
export const playbookOk = (know: KnowledgeSnapshot, id: string): boolean => {
  const skill = know.state === 'ok' ? know.skills.get(skillName(id)) : undefined
  return skill === undefined || usable(skill)
}
/** 写坏了、列不出来的做法页。 */
export const brokenPlaybooks = (know: KnowledgeSnapshot): { id: string; title: string }[] =>
  know.state !== 'ok'
    ? []
    : [...know.skills.values()].flatMap((s) =>
        usable(s) ? [] : [{ id: `skills/${s.name}`, title: s.pin?.description ?? s.name }],
      )

// ---------- 哪些任务用过一页 ----------

const USED_MAX = 20

/** 这张任务按这一页的第几版：没固定它为 null；`version` 为 null 是算不出第几版。 */
export function pinnedVersion(
  k: TaskKnowledge | undefined,
  id: string,
): { version: string | number | null } | null {
  if (k?.state !== 'ok') return null
  const page = [
    ...k.norms,
    ...(k.playbook ? [k.playbook] : []),
    ...(k.reads ?? []),
    ...k.skills,
  ].find((p) => p.id === id)
  return page === undefined ? null : { version: page.version }
}

export interface UsedBy {
  id: string
  goal: string
  version: string | number | null
  status: Status
}
export type UsedByLedger = Pick<
  LedgerStore,
  | 'tasksPinning'
  | 'latestTaskEvent'
  | 'getTask'
  | 'taskEvents'
  | 'taskObservation'
  | 'pendingSubmission'
  | 'submissionSettlement'
>

const shownStatus = (ledger: UsedByLedger, task: TaskView): Status => {
  const column = boardColumn(task, readTaskStage(ledger, task))
  if (column === 'done') return task.status as Status
  return column === 'waiting_you' ? 'waiting' : column
}

/** 最近固定过这一页的任务：没结束的在前，各自新的在前。 */
export const tasksUsing = (
  ledger: UsedByLedger,
  id: string,
  secrets: RegisteredSecrets,
): UsedBy[] =>
  ledger.tasksPinning(id, USED_MAX).flatMap((ref) => {
    const task = ledger.getTask(ref)
    const created = ledger.latestTaskEvent(ref, 'task.created')
    if (task === null || created?.type !== 'task.created') return []
    const external = ledger.taskObservation(task.id)?.external != null
    const folded = foldTask(task, { external, secrets })
    const { title, goal } = task.contract
    return [
      {
        id: task.id,
        goal: folded ? EXTERNAL_TASK : hideSecrets(title ?? goal, secrets),
        version: pinnedVersion(created.payload.knowledge, id)?.version ?? null,
        status: shownStatus(ledger, task),
      },
    ]
  })
