import { z } from 'zod'
import { HubClient } from '../daemon/client.ts'
import { isBuiltinDeliverable, retiredSuggestionText } from '../deliverables/builtin.ts'
import { impactLines } from '../kb/impact.ts'
import {
  type KbRevertView,
  REJECT_VERDICT_TEXT,
  REJECT_VERDICTS,
  type suggestionsApproveData,
  type suggestionsCreateData,
  type suggestionsListData,
  type suggestionsRejectData,
  type suggestionsRevertData,
  type suggestionsShowData,
} from '../ledger/observation-protocol.ts'
import { CAPABILITY_TOOLS } from '../principals/types.ts'
import { AUTO_HELD_TEXT } from '../write/auto-apply.ts'
import { impactParam, withImpactHint } from './impact.ts'
import { defineOperation, type OpContext, requireUser } from './operation.ts'

/**
 * 建议（add-observations-and-triage D13）：开了 `task_propose` 的角色提，使用者本人看、批、驳。
 *
 * `task_propose` 只在开了这项能力的角色会话里出现（`ROLE_CAPABILITY_TOOLS`）；列、看按调用者的范围给
 * （接口是 scoped，只绑定项目的会话不列出）；批、驳只给本人（`userOnly`，MCP 不列出）。批准要带本人看详情时拿到的指纹：详情里的组合（执行人、交付约定版本、
 * 只读）变了，中枢就拒绝（`suggestion_changed`），先重新看一遍。
 */

const client = (ctx: OpContext) => new HubClient(ctx)

type CreateData = z.infer<typeof suggestionsCreateData>
type ListData = z.infer<typeof suggestionsListData>
type ShowData = z.infer<typeof suggestionsShowData>
type ApproveData = z.infer<typeof suggestionsApproveData>
type RejectData = z.infer<typeof suggestionsRejectData>
type RevertData = z.infer<typeof suggestionsRevertData>

const STATE_TEXT = {
  pending: '等你处理',
  approved: '已批准',
  rejected: '已驳回',
  superseded: '已被取代',
} as const

const TOUCH_TEXT: Record<string, string> = {
  code: '代码',
  config: '配置',
  spec: '规范',
  skill: '技能',
  other: '其他',
}

const summaryLine = (s: ListData['suggestions'][number]) =>
  `${s.id}  ${s.reverted ? '已退回' : s.auto ? '已自动生效' : STATE_TEXT[s.state]}  ${s.workspace}  ${s.by}  ${s.external ? '含外部内容，请查看详情' : s.title}`

export const taskProposeOp = defineOperation({
  name: 'task_propose',
  cli: 'suggestion propose',
  summary: CAPABILITY_TOOLS.task_propose.description,
  input: z.strictObject({
    workspace: z.string().max(200).meta({ description: '哪个项目（ws/<id>）' }),
    goal: z.string().max(4000).meta({ description: '要做成什么' }),
    assignee: z
      .string()
      .max(200)
      .optional()
      .meta({ description: '建议的执行人（角色标识）；不写表示不指派' }),
    owner_sign_off: z
      .literal(true)
      .optional()
      .meta({ description: '要使用者亲自看过结果才算完成时写 true；不需要就不写' }),
    why: z.string().max(4000).meta({ description: '理由' }),
    touches: z
      .array(z.string().max(16))
      .max(5)
      .meta({ description: '涉及什么：code、config、spec、skill、other 中 1–5 项' }),
    target: z.string().max(400).optional().meta({ description: '涉及哪里（文字）' }),
    from_task: z.string().max(200).optional().meta({ description: '出自哪张任务' }),
    replaces: z
      .string()
      .max(200)
      .optional()
      .meta({ description: '取代自己之前一条还没处理的建议（填它的编号）' }),
  }),
  roleParams: {
    workspace: '形如 ws/<id>',
    goal: '要做成什么',
    assignee: '建议由哪个角色做（角色标识）',
    owner_sign_off: '',
    why: '',
    touches: 'code、config、spec、skill、other 中 1–5 项',
    target: '涉及哪里',
    from_task: '出自哪张任务',
    replaces: '取代自己哪一条还没处理的建议（编号）',
  },
  // 建议只能由角色提（本人提返回 403），命令行不生成命令。
  roleOnly: true,
  positional: ['goal'],
  run: async (
    input: {
      workspace: string
      goal: string
      assignee?: string
      owner_sign_off?: true
      why: string
      touches: string[]
      target?: string
      from_task?: string
      replaces?: string
    },
    ctx,
  ) => {
    const { goal, assignee, owner_sign_off, ...rest } = input
    return client(ctx).request('suggestions-create', {
      ...rest,
      kind: 'task',
      task: {
        goal,
        ...(assignee === undefined ? {} : { assignee }),
        ...(owner_sign_off === undefined ? {} : { owner_sign_off }),
      },
    })
  },
  human: (d: CreateData) =>
    [`已提建议 ${d.suggestion.id}，等使用者处理。`, d.superseded ? `取代了 ${d.superseded}。` : '']
      .filter(Boolean)
      .join('\n'),
})

export const suggestionListOp = defineOperation({
  name: 'suggestion_list',
  cli: 'suggestion list',
  summary: '列出建议：编号、状态、项目、提议的角色和目标。使用者本人看到全部；角色只看到自己提的',
  input: z.strictObject({
    workspace: z.string().max(200).optional().meta({ description: '只看这个项目（ws/<id>）' }),
    state: z
      .string()
      .max(16)
      .optional()
      .meta({ description: 'pending、approved、rejected、superseded 之一' }),
  }),
  access: 'read',
  run: async (input: { workspace?: string; state?: string }, ctx) =>
    client(ctx).request('suggestions-list', input),
  human: ({ suggestions }: ListData) =>
    suggestions.length === 0 ? '没有建议。' : suggestions.map(summaryLine).join('\n'),
})

/** 详情的人读格式：原文（外部来的仍带包裹标记）、候选组合与批准命令。 */
function describeSuggestion(d: ShowData): string {
  const c = d.content
  if (c.kind === 'kb_diff') return describeKbDiff(d, c)
  const candidate = d.candidate
  // 每行都标明引用范围，避免多行建议和下方的批准命令混在一起。
  const quote = (text: string) => (d.suggestion.external ? text.replace(/^/gmu, '│ ') : text)
  return [
    summaryLine(d.suggestion),
    d.by_in_scope ? '' : '提议的角色已不在这个项目。',
    d.suggestion.external ? '以下引用来自外部，请逐行核对。' : '',
    quote(`目标：${candidate?.goal ?? c.task.goal}`),
    quote(`理由：${c.why}`),
    quote(
      `涉及：${c.touches.map((t) => TOUCH_TEXT[t] ?? t).join('、')}${c.target ? `（${c.target}）` : ''}`,
    ),
    c.from_task ? `出自任务：${c.from_task}` : '',
    c.replaces ? `取代：${c.replaces}` : '',
    d.effect?.kind === 'task'
      ? `已建任务：${d.effect.task}${d.effect.readonly ? '（只读）' : ''}`
      : '',
    candidate
      ? [
          `批准后建的任务：执行人 ${candidate.assignee === 'none' ? '不指派' : candidate.assignee}；${candidate.readonly ? '只读' : '可改动'}；${candidate.owner_sign_off ? '交了之后要你亲自看' : '检查都通过就自动完成'}`,
          c.task.owner_sign_off ? '提议要求你亲自看，批准时不能去掉。' : '',
          d.suggestion.external
            ? '只有确认目标全文可信时才批准。新任务会以你的名义创建，目标不再标为外部内容。'
            : '',
          `批准：raindown suggestion approve ${d.suggestion.id} --fingerprint ${candidate.fingerprint} --assignee ${candidate.assignee}${candidate.readonly ? ' --readonly' : ''}${candidate.owner_sign_off ? ' --sign-off' : ''}`,
        ]
          .filter(Boolean)
          .join('\n')
      : d.suggestion.state === 'pending'
        ? c.task.deliverable !== undefined && !isBuiltinDeliverable(c.task.deliverable)
          ? retiredSuggestionText(c.task.deliverable)
          : '只有本人能批准。若本人看不到批准命令，请用 --assignee 换执行人再看。'
        : '',
  ]
    .filter(Boolean)
    .join('\n')
}

const TIER_TEXT = { norm: '规范', internal: '内部知识', skill: '技能' } as const

/** 审阅状态的说明（只给本人，D5）。 */
const REVIEW_TEXT = {
  ready: '',
  base_changed:
    '这条知识在角色提出修改之后又被改过，不能再直接批准。请驳回；还需要的话，让角色按现在的内容重新提一份。',
  approval_pending:
    '这份修改已经写进知识库，只差补记一条批准记录：用下面的批准命令补记（只补记录，不会再改知识内容）。这时不能驳回。',
  auto_pending:
    '这份修改已经自动写进知识库，只差补上记录，现在不能批准或驳回。中枢下次处理知识修改或重启时会补上。',
  history_mismatch:
    '知识库的记录和这条批准记录对不上，没法判断这份修改到底写进去没有，所以现在不能批准也不能驳回。请找懂的人在知识库文件夹里核对。',
  unavailable: '现在读不到知识库，稍后再看。',
} as const

const VERDICT_HINT = REJECT_VERDICTS.join('|')

/** 退回的判断与文件恢复了没有（add-knowledge-evolution D7）。 */
function describeRevert(id: string, r: KbRevertView): string {
  const file = {
    restored: `文件已经恢复成之前的样子${r.commit ? `（提交 ${r.commit.slice(0, 12)}）` : ''}。`,
    not_restored: `文件没有恢复${r.reason ? `：${r.reason}` : ''}。`,
    unfinished: `已记下，文件还没恢复完。接着恢复：raindown kb revert ${id} --resume`,
  }[r.file]
  return [
    `已退回 ${id}，原因：${REJECT_VERDICT_TEXT[r.kind]}${r.note ? `（${r.note}）` : ''}。`,
    file,
  ].join('\n')
}

/** 知识差异的人读格式：目标、完整差异、理由、来源提示；本人另看到批准命令（只带编号与指纹）。 */
function describeKbDiff(d: ShowData, c: Extract<ShowData['content'], { kind: 'kb_diff' }>): string {
  const quote = (text: string) => (d.suggestion.external ? text.replace(/^/gmu, '│ ') : text)
  const review = d.kb_review
  // 基线是本人可能手改过的原文。控制符按码点显示，不改变批准所用的字节。
  const diff = (review ? review.diff : (c.kb_diff.after ?? '')).replace(
    /(?![\n\t])[\p{Cc}\p{Cf}\p{Co}\p{Cs}]/gu,
    (ch) => `\\u{${ch.codePointAt(0)?.toString(16)}}`,
  )
  return [
    summaryLine(d.suggestion),
    d.by_in_scope ? '' : '提议的角色已不在这个项目。',
    `知识修改：${TIER_TEXT[c.kb_diff.tier]} ${c.kb_diff.path}`,
    d.suggestion.external ? '以下引用来自外部，请逐行核对。' : '',
    quote(`理由：${c.why}`),
    review && review.research.length > 0
      ? `引用了 ${review.research.length} 条外部调研（未核实）：${review.research.join('、')}`
      : '',
    c.from_task ? `出自任务：${c.from_task}` : '',
    c.replaces ? `取代：${c.replaces}` : '',
    ...(review === undefined && c.kb_diff.after === undefined
      ? ['提的时候只写了改哪几处，这里不显示全文。']
      : [
          review ? '从当前知识库到这份修改的完整差异：' : '改完后的全文：',
          quote(diff.replace(/\n$/, '')),
        ]),
    d.effect?.kind === 'kb_diff' ? `已写进知识库：提交 ${d.effect.commit.slice(0, 12)}` : '',
    d.revert ? describeRevert(d.suggestion.id, d.revert) : '',
    d.revert_impact
      ? [
          '这一页有地方在用，退回以后：',
          ...impactLines(d.revert_impact),
          `退回时带上 --impact ${d.revert_impact.seen}`,
        ].join('\n')
      : '',
    review ? REVIEW_TEXT[review.state] : '',
    review?.impact
      ? ['这一页有地方在用，批准以后：', ...impactLines(review.impact)].join('\n')
      : '',
    review?.auto ? `${AUTO_HELD_TEXT[review.auto]}。` : '',
    review?.fingerprint && d.suggestion.state === 'pending'
      ? [
          d.suggestion.external ? '只有确认全文可信时才批准。写进知识库的文件不带外部标记。' : '',
          `批准：raindown suggestion approve ${d.suggestion.id} --fingerprint ${review.fingerprint}${review.impact ? ` --impact ${review.impact.seen}` : ''}`,
        ]
          .filter(Boolean)
          .join('\n')
      : '',
    review?.auto
      ? `驳回要选原因：raindown suggestion reject ${d.suggestion.id} --verdict <${VERDICT_HINT}>`
      : '',
  ]
    .filter(Boolean)
    .join('\n')
}

export const suggestionShowOp = defineOperation({
  name: 'suggestion_show',
  cli: 'suggestion show',
  summary:
    '查看一条建议的全文；使用者本人另看到批准后要建的任务和指纹，可换执行人、只读、要不要亲自看，看另一种组合，批准时带上这里给的指纹',
  input: z.strictObject({
    id: z.string().max(200),
    assignee: z
      .string()
      .max(200)
      .optional()
      .meta({ description: '换一个执行人（角色标识，none 表示不指派）' }),
    readonly: z.boolean().optional().meta({ description: '按只读任务看' }),
    owner_sign_off: z.boolean().optional().meta({ description: '按"要你亲自看"看' }),
  }),
  positional: ['id'],
  cliFlags: { owner_sign_off: 'sign-off' },
  access: 'read',
  run: async (
    input: {
      id: string
      assignee?: string
      readonly?: boolean
      owner_sign_off?: boolean
    },
    ctx,
  ) => {
    const { id, readonly, owner_sign_off, ...rest } = input
    return client(ctx).request(
      'suggestions-show',
      {
        ...rest,
        ...(readonly === undefined ? {} : { readonly: String(readonly) }),
        ...(owner_sign_off === undefined ? {} : { owner_sign_off: String(owner_sign_off) }),
      },
      { id },
    )
  },
  human: describeSuggestion,
})

export const suggestionApproveOp = defineOperation({
  name: 'suggestion_approve',
  cli: 'suggestion approve',
  summary:
    '批准一条建议（只限使用者本人）：任务建议按详情里的组合建任务，知识修改把显示的那份写进知识库；要带 suggestion show 给的指纹，内容变了就要重新看',
  input: z.strictObject({
    id: z.string().max(200),
    fingerprint: z.string().max(64).meta({ description: 'suggestion show 给的指纹' }),
    assignee: z
      .string()
      .max(200)
      .optional()
      .meta({ description: '执行人（角色标识）；不写或写 none 表示不指派' }),
    readonly: z.boolean().optional().meta({ description: '建只读任务' }),
    owner_sign_off: z
      .boolean()
      .optional()
      .meta({ description: '你要亲自看过才算完成；提议里已经要求的不能去掉' }),
    impact: impactParam,
  }),
  positional: ['id'],
  cliFlags: { owner_sign_off: 'sign-off' },
  userOnly: true,
  run: async (
    input: {
      id: string
      fingerprint: string
      assignee?: string
      readonly?: boolean
      owner_sign_off?: boolean
      impact?: string
    },
    ctx,
  ) => {
    const denied = requireUser(ctx)
    if (!denied.ok) return denied
    // 只带写了的项：知识修改只收指纹（批的就是显示的那份）；任务建议没写的执行人、只读由中枢按不指派、可改动处理。
    const { id, ...rest } = input
    return withImpactHint(await client(ctx).request('suggestions-approve', rest, { id }))
  },
  human: (d: ApproveData) =>
    d.effect.kind === 'kb_diff'
      ? `已批准 ${d.id}，${d.effect.path} 已写进知识库（提交 ${d.effect.commit.slice(0, 12)}）。`
      : `已批准 ${d.id}，建了任务 ${d.effect.task}${d.effect.readonly ? '（只读）' : ''}。`,
})

export const suggestionRejectOp = defineOperation({
  name: 'suggestion_reject',
  cli: 'suggestion reject',
  summary: '驳回一条建议（只限使用者本人）',
  input: z.strictObject({
    id: z.string().max(200),
    reason: z.string().max(4000).optional().meta({ description: '驳回理由' }),
    verdict: z
      .string()
      .max(16)
      .optional()
      .meta({
        description: `按规则可以自动生效的知识修改必须选一个原因：${REJECT_VERDICTS.map((v) => `${v}（${REJECT_VERDICT_TEXT[v]}）`).join('、')}；其余的不用写`,
      }),
  }),
  positional: ['id'],
  userOnly: true,
  run: async (input: { id: string; reason?: string; verdict?: string }, ctx) => {
    const denied = requireUser(ctx)
    if (!denied.ok) return denied
    const { id, ...rest } = input
    return client(ctx).request('suggestions-reject', rest, { id })
  },
  human: (d: RejectData) => `已驳回 ${d.id}。`,
})

export const kbRevertOp = defineOperation({
  name: 'kb_revert',
  cli: 'kb revert',
  summary:
    '退回一份已经写进知识库的修改（只限使用者本人）：文件恢复成那次之前的样子，后来又改过的只记下判断、不动文件；每份只能退一次',
  input: z.strictObject({
    id: z.string().max(200).meta({ description: '建议编号（sg- 开头）' }),
    kind: z
      .string()
      .max(16)
      .optional()
      .meta({
        description: `为什么退回，必须选一个：${REJECT_VERDICTS.map((v) => `${v}（${REJECT_VERDICT_TEXT[v]}）`).join('、')}`,
      }),
    note: z.string().max(4000).optional().meta({ description: '附一句理由，提的角色看得到' }),
    resume: z
      .boolean()
      .optional()
      .meta({ description: '上次退回记下了、文件没恢复完时，接着恢复；不用再选原因' }),
    impact: impactParam,
  }),
  positional: ['id'],
  userOnly: true,
  run: async (
    input: { id: string; kind?: string; note?: string; resume?: boolean; impact?: string },
    ctx,
  ) => {
    const denied = requireUser(ctx)
    if (!denied.ok) return denied
    const { id, ...rest } = input
    return withImpactHint(await client(ctx).request('suggestions-revert', rest, { id }))
  },
  human: (d: RevertData) =>
    [
      describeRevert(d.id, d.revert),
      d.auto_apply_off ? `${d.auto_apply_off}，自动生效已停用，之后的知识修改都等你批。` : '',
    ]
      .filter(Boolean)
      .join('\n'),
})
