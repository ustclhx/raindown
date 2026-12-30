import {
  type KbRevertView,
  NO_NEWLINE_MARK,
  type PlaybookImpact,
  REJECT_VERDICT_TEXT,
  REJECT_VERDICTS,
} from '@raindown/core'
import {
  Alert,
  Badge,
  Button,
  ButtonLink,
  DiffView,
  Disclosure,
  Field,
  KeyValue,
  MetaLine,
  PageBody,
  PageHeader,
  RadioGroup,
  Section,
  SignOffBar,
  StatusBadge,
  sectionCrumb,
  Textarea,
  TextLink,
} from '@raindown/ui'
import type { FC, ReactNode } from 'react'
import { KbShell, kbEditHref, proposedBy, Unverified } from './knowledge-views.tsx'
import { kbEntryHref, Time } from './page.tsx'
import { Impact } from './playbook-views.tsx'
import type { ProjectNames } from './project-names.ts'
import { type SuggestionState, suggestionHref } from './suggestion-views.tsx'
import { type PageError, taskHref } from './task-shared.tsx'

/**
 * 审一份知识修改（add-reviewed-knowledge D5、D16；task-board-web"审知识差异只批或驳"）。
 *
 * 给不懂技术的人：先看清改了哪里（完整差异：加上的行、删掉的行、没变的行各有记号，不只靠颜色；末尾没有换行也写出来），
 * 再决定。页面上没有能改正文的输入框；批准带页面所见的那份的指纹，批下去的就是看到的这一份。
 * 各种审阅状态各一句话，各配能点的东西；批准和驳回在底部同一条里。模型里的文字已在路由中经出口函数与遮蔽；这里只用 JSX 默认转义输出。
 */

export type KbReviewState =
  | 'ready'
  | 'base_changed'
  | 'approval_pending'
  | 'auto_pending'
  | 'history_mismatch'
  | 'unavailable'

/** 差异的一行：加上、删掉、没变；`noEol` 表示这一行后面没有换行（文件到这里就结束）。 */
export interface DiffRow {
  op: 'add' | 'del' | 'same'
  text: string
  noEol: boolean
}

/** 把完整差异（两行头 + 每行一个记号）拆成行；控制字符按码点写出，不改变批准用的字节。 */
export function diffRows(diff: string): DiffRow[] {
  const rows: DiffRow[] = []
  const lines = diff.split('\n')
  if (lines.at(-1) === '') lines.pop()
  for (const line of lines.slice(2)) {
    if (line === NO_NEWLINE_MARK) {
      const last = rows.at(-1)
      if (last) last.noEol = true
      continue
    }
    const op = line[0] === '+' ? 'add' : line[0] === '-' ? 'del' : 'same'
    rows.push({ op, text: visibleControls(line.slice(1)), noEol: false })
  }
  return rows
}

/**
 * 控制字符与不可见字符写成 `\u{…}`，让人看得出来。反斜线只在后面恰好跟着 `u{` 时也写成 `\u{5c}`（免得和上面的写法同形），
 * 其余原样显示：含路径、正则的正文要读得懂。
 */
export const visibleControls = (text: string) =>
  text
    .replace(
      /(?:\\(?=u\{)|[\p{Cc}\p{Cf}\p{Co}\p{Cs}\p{Default_Ignorable_Code_Point}\p{Zl}\p{Zp}]|(?! )[\p{Zs}])/gu,
      (ch) => `\\u{${ch.codePointAt(0)?.toString(16)}}`,
    )
    .replace(/(?<! ) +$/u, (spaces) => '\\u{20}'.repeat(spaces.length))

export interface KbReviewModel {
  id: string
  state: SuggestionState
  /** 项目名称。 */
  project: string
  by: string
  by_in_scope: boolean
  created_at: string
  external: boolean
  tier: string
  /** 规范、内部知识、技能（批准的说法按它分）。 */
  tier_kind: 'norm' | 'internal' | 'skill'
  path: string
  /** 已有的规范与内部知识在知识库里现在的标题（本人确认过的内容）；新建、技能、读不到时为 null，写路径。 */
  title: string | null
  /** 这条知识现在在知识库里（"改哪一条"才链过去）。 */
  exists: boolean
  why: string
  from_task: string | null
  replaces: string | null
  superseded_by: string | null
  /** 引用的外部调研（未核实）。 */
  research: string[]
  /** 待批时：审阅状态、差异与指纹（只有 ready、approval_pending 有）。 */
  review: {
    state: KbReviewState
    rows: DiffRow[]
    masked?: boolean
    fingerprint: string | null
    created: boolean
  } | null
  /** 待批的是做法页时：批准后影响哪里（add-playbook-flows F3）；没有哪里在用为 null。 */
  impact: { shown: PlaybookImpact; projects: ProjectNames } | null
  /** 退回或接着恢复会影响哪里；退不了、没有哪里在用为 null。 */
  revert_impact: { shown: PlaybookImpact; projects: ProjectNames } | null
  /** 待批时：为什么要你来批（可以自动生效却还没写的，也在这里说）；旧记录没有判过为 null。 */
  held: string | null
  /** 由 Raindown 自动写进知识库的，没有经过本人确认。 */
  auto: boolean
  /** 已生效的：当时那次改了什么；知识库的历史对不上、读不到时为 null，改给全文。 */
  change: { rows: DiffRow[]; created: boolean } | null
  /** 本人退回过：判断、文件恢复了没有、没恢复的原因；这次退回让自动生效停用了时写原因。 */
  revert:
    | (Pick<KbRevertView, 'kind' | 'note' | 'file' | 'reason'> & {
        auto_off: { reason: string; on_now: boolean } | null
      })
    | null
  /** 按规则可以自动生效：驳回时要选原因。 */
  needs_verdict: boolean
  /** 上次提交时选的原因。 */
  verdict?: string | undefined
  /** 已处理时：角色当时提交的全文（不可见字符已写成 `\u{…}`）。 */
  after: string
  /**
   * 目标是决策、改动前后有成效目标时（add-decision-outcomes D8）：新旧各一句（没写为 null），以及批准后
   * 正在观察的那份会不会因此停止。
   */
  measure: { before: string | null; after: string | null; warn: boolean } | null
  /** 刚处理完、从它跳过来的那条（可能就是这一条），和同项目还有几条待批；不是跳过来的为 null。 */
  done: {
    id: string
    state: 'approved' | 'rejected'
    title: string
    left: number
    all_projects: boolean
  } | null
  /** 这次操作没成：页面顶部的说明（批准时内容已变等）。 */
  notice: PageError | null
  error: PageError | null
  /** 没处理成时填回去的驳回理由。 */
  note?: string | undefined
  now: number
}

/** 各种审阅状态的一句话（与命令行 `raindown suggestion show` 同一件事）。`ready` 是规范与技能的说法，内部知识另见下。 */
export const KB_REVIEW_TEXT: Record<KbReviewState, string> = {
  ready: '批准后立刻生效，之后新开的按新版做，正在跑的仍按原来的版本。',
  base_changed: '请先驳回。如果还需要改，让角色按现在的内容重新提一份。',
  approval_pending: '点“补记批准”只补上记录，不会再改内容。现在不能驳回。',
  auto_pending: 'Raindown 下次处理知识修改或重启时会补上记录，你不用做什么。现在不能批准或驳回。',
  history_mismatch:
    'Raindown 判断不了这份修改有没有写进去，所以不能批准也不能驳回。请找懂的人在知识库文件夹里核对。',
  unavailable: '看不到改了哪里，也不能批准。请稍后刷新。',
}

/** 内部知识可以批准时的一句：没有"已建任务"一说，角色查到的就是这份。 */
export const KB_REVIEW_READY_INTERNAL = '批准后立刻生效，之后角色查到的就是这份内容。'

/** 差异里遮住了内容：不给批准。 */
export const KB_REVIEW_MASKED = '看不全，所以不能在这里批准。请在本机核对原文件，或者驳回。'

/** 不能直接批准的几种情况，提示的第一句。 */
const BLOCKED_TITLE: Record<Exclude<KbReviewState, 'ready'>, string> = {
  base_changed: '这条知识后来又被改过，不能再直接批准',
  approval_pending: '这份修改已经写进知识库，只差补记批准',
  auto_pending: '这份修改已经自动写进知识库，只差补上记录',
  history_mismatch: '知识库的记录和这份修改对不上',
  unavailable: '现在读不到知识库',
}

const REASON_MAX = 2000

/** 能不能批、为什么：不能批时写在最上面。 */
const ReviewState: FC<{ model: KbReviewModel }> = ({ model }) => {
  const r = model.review
  if (!r) return null
  if (r.state === 'ready')
    return (
      <div data-review="ready" className="contents">
        {r.masked ? (
          <Alert variant="waiting" title="改动里有内容被遮住">
            {KB_REVIEW_MASKED}
          </Alert>
        ) : null}
      </div>
    )
  return (
    <div data-review={r.state}>
      <Alert
        variant={r.state === 'unavailable' ? 'danger' : 'waiting'}
        title={BLOCKED_TITLE[r.state]}
        action={
          r.state === 'unavailable' ? (
            <ButtonLink size="sm" href={suggestionHref(model.id)}>
              刷新
            </ButtonLink>
          ) : null
        }
      >
        {KB_REVIEW_TEXT[r.state]}
      </Alert>
    </div>
  )
}

const VerdictChoice: FC<{ legend: string; value: string | undefined }> = ({ legend, value }) => (
  <RadioGroup
    name="verdict"
    legend={legend}
    options={REJECT_VERDICTS.map((v) => ({ value: v, label: REJECT_VERDICT_TEXT[v] }))}
    defaultValue={value ?? ''}
  />
)

/** 底部的一条：按状态给批准、驳回，或都不给。 */
function footerOf(model: KbReviewModel): ReactNode {
  const r = model.review
  if (model.state !== 'pending' || !r) return null
  const approve = `${suggestionHref(model.id)}/approve`
  const reject = `${suggestionHref(model.id)}/reject`
  const bar = {
    returnLabel: '驳回',
    note: { limit: REASON_MAX, placeholder: '驳回理由（可不填）', defaultValue: model.note ?? '' },
    // 按规则可以自动生效的，驳回时要选原因（add-knowledge-evolution D5）；批准不用选。
    children: model.needs_verdict ? (
      <VerdictChoice legend="驳回的话，选一个原因" value={model.verdict} />
    ) : null,
  }
  const fields =
    r.fingerprint && !r.masked
      ? {
          fingerprint: r.fingerprint,
          ...(model.impact === null ? {} : { impact: model.impact.shown.seen }),
        }
      : null
  if (r.state === 'ready')
    return fields ? (
      <SignOffBar
        {...bar}
        submitLabel="批准"
        action={approve}
        returnAction={reject}
        fields={fields}
      />
    ) : (
      <SignOffBar {...bar} returnAction={reject} />
    )
  if (r.state === 'base_changed') return <SignOffBar {...bar} returnAction={reject} />
  return null
}

/** 已经写进知识库、只差一条记录：只有一个按钮，不用写字。 */
const RecordApproval: FC<{ model: KbReviewModel }> = ({ model }) =>
  model.review?.state === 'approval_pending' && model.review.fingerprint ? (
    <form
      method="post"
      action={`${suggestionHref(model.id)}/approve`}
      encType="multipart/form-data"
      data-form="kb-record"
    >
      <input type="hidden" name="fingerprint" value={model.review.fingerprint} />
      <Button variant="primary">补记批准</Button>
    </form>
  ) : null

/** 退回、接着恢复之前先写明会影响哪里，看过的编号跟着这张表单交。 */
const RevertImpact: FC<{ model: KbReviewModel }> = ({ model: { revert_impact: r } }) =>
  r === null ? null : (
    <>
      <input type="hidden" name="impact" value={r.shown.seen} />
      <Impact impact={r.shown} projects={r.projects} title="退回会影响这些地方" />
    </>
  )

/** 已生效的：不对就选原因退回，每份只能退一次。写法和任务页"退回这个结果"一样。 */
const Revert: FC<{ model: KbReviewModel }> = ({ model }) => (
  <Section title="不对就退回" data-section="revert">
    <p className="text-muted-foreground">
      退回后，知识库恢复成这次修改之前的样子；如果之后又改过，只记下你的判断，不动现在的内容。每份只能退一次。
    </p>
    <Disclosure summary="退回这份修改" open={model.notice !== null}>
      <form
        method="post"
        action={`${suggestionHref(model.id)}/revert`}
        encType="multipart/form-data"
        className="flex flex-col gap-4"
        data-form="kb-revert"
      >
        <VerdictChoice legend="为什么退回" value={model.verdict} />
        <Field id="f-revert-note" label="理由（可不填）" limit={REASON_MAX}>
          <Textarea name="_note" defaultValue={model.note ?? ''} />
        </Field>
        <RevertImpact model={model} />
        <Button variant="danger" className="self-start">
          退回
        </Button>
      </form>
    </Disclosure>
  </Section>
)

/** 退过的：判断是什么、文件恢复了没有、还要不要做什么。 */
const Reverted: FC<{ model: KbReviewModel; revert: NonNullable<KbReviewModel['revert']> }> = ({
  model,
  revert: r,
}) => {
  const said = `你退回了这份修改（${REJECT_VERDICT_TEXT[r.kind]}）`
  // 退回之后也写明当时是怎么写进去的，和恢复了没有分开说。
  const how = model.auto ? '当时是自动生效的，没有经过你确认。' : '当时是你批准的。'
  const text = {
    restored: `${said}，知识库已恢复成原来的样子`,
    not_restored: `${said}，但知识库里的内容没有动`,
    unfinished: `${said}，但知识库还没恢复完`,
  }[r.file]
  return (
    <div data-revert={r.file} className="flex flex-col items-start gap-3 *:w-full">
      <Alert
        variant={r.file === 'restored' ? 'info' : 'waiting'}
        title={text}
        action={
          r.file === 'not_restored' && model.exists ? (
            <ButtonLink size="sm" href={kbEditHref(model.path)}>
              去修改
            </ButtonLink>
          ) : null
        }
      >
        <p data-applied-by={model.auto ? 'auto' : 'user'}>{how}</p>
        {r.reason ? <p>{r.reason}。</p> : null}
        {r.file === 'unfinished' ? <p>点“接着恢复”，把它恢复成原来的样子。</p> : null}
        {r.note ? <p className="whitespace-pre-wrap">你写的理由：{r.note}</p> : null}
        {r.auto_off ? (
          <p data-auto-off="">
            这次退回后，自动生效停用了：{r.auto_off.reason}。
            {r.auto_off.on_now ? '后来你又开启了。' : '现在的知识修改都等你批。'}
          </p>
        ) : null}
      </Alert>
      {r.file === 'unfinished' ? (
        <form
          method="post"
          action={`${suggestionHref(model.id)}/revert`}
          encType="multipart/form-data"
          className="flex flex-col gap-4"
          data-form="kb-resume"
        >
          <input type="hidden" name="resume" value="true" />
          <RevertImpact model={model} />
          <Button variant="primary" className="self-start">
            接着恢复
          </Button>
        </form>
      ) : null}
    </div>
  )
}

/** 同项目还剩几条；都批完了也说一声。 */
const leftText = (d: NonNullable<KbReviewModel['done']>) => {
  const which = d.all_projects ? '适用所有项目的知识修改' : '这个项目的知识修改'
  return d.left === 0 ? `${which}都批完了。` : `${which}还有 ${d.left} 条待批。`
}

/** 批完一条直接到了下一条：最上面写明刚才那条的结果，能点回去看。 */
const JustDone: FC<{ model: KbReviewModel }> = ({ model: { id, done } }) =>
  done === null || done.id === id ? null : (
    <div role="status" data-done={done.id}>
      <Alert
        variant={done.state === 'approved' ? 'done' : 'info'}
        title={
          <>
            {done.state === 'approved' ? '已批准：' : '已驳回：'}
            <TextLink href={suggestionHref(done.id)}>{done.title}</TextLink>
          </>
        }
      >
        {leftText(done)}
      </Alert>
    </div>
  )

const Closed: FC<{ model: KbReviewModel }> = ({ model }) => {
  if (model.state === 'pending') return null
  if (model.revert) return <Reverted model={model} revert={model.revert} />
  const look = {
    approved: {
      variant: model.auto ? 'info' : 'done',
      title: model.auto ? '自动生效，没有经过你确认' : '你批准了，这份修改已写进知识库并生效',
      go: model.exists ? { href: kbEntryHref(model.path), text: '看现在的内容' } : null,
    },
    rejected: { variant: 'info', title: '这份修改没有采用，知识库没有变', go: null },
    superseded: {
      variant: 'info',
      title: '角色提了新的一份，这份不用再看',
      go: model.superseded_by
        ? { href: suggestionHref(model.superseded_by), text: '看新的一份' }
        : null,
    },
  } as const
  const { variant, title, go } = look[model.state]
  // 没有下一条、留在刚处理的这一条时，结果就是下面这句，只补一句都批完了。
  const finished = model.done?.id === model.id && model.done.left === 0 ? model.done : null
  return (
    <div data-suggestion-state={model.state}>
      <Alert
        variant={variant}
        title={title}
        action={
          go ? (
            <ButtonLink size="sm" href={go.href}>
              {go.text}
            </ButtonLink>
          ) : null
        }
      >
        {finished ? leftText(finished) : null}
      </Alert>
    </div>
  )
}

/** 批准后正在观察的那份会停止时的提醒（D8）。 */
export const MEASURE_CUT_WARNING =
  '批准后，如果下一次算日报时观察期还没结束，正在观察的那份会停止，判为证据不足。'

/** 审决策的修改：差异上方把新旧成效目标各写成一句；会让正在观察的那份停止时提醒。 */
const MeasureChange: FC<{ change: NonNullable<KbReviewModel['measure']> }> = ({ change }) => (
  <Section title="成效目标" data-section="measure-change">
    <KeyValue
      items={[
        {
          label: '原来',
          value: <span data-measure="before">{change.before ?? '没写成效目标'}</span>,
        },
        {
          label: '改成',
          value: <span data-measure="after">{change.after ?? '不写成效目标了'}</span>,
        },
      ]}
    />
    {change.warn ? (
      <div data-measure-warn="">
        <Alert variant="waiting" title={MEASURE_CUT_WARNING} />
      </div>
    ) : null}
  </Section>
)

/** 改了哪里；已生效的给当时那次改动，别的处理过的给角色当时提交的全文。 */
const Change: FC<{ model: KbReviewModel }> = ({ model }) => {
  const r = model.review
  if (model.change)
    return (
      <Section title={model.change.created ? '新写的全文' : '当时改了哪里'} data-section="change">
        <DiffView
          rows={model.change.rows}
          label={model.change.created ? '新写的全文' : '当时改了哪里'}
        />
      </Section>
    )
  if (model.state !== 'pending' || !r)
    return (
      <Section title="当时提交的全文">
        <pre
          data-section="after"
          className="min-w-0 rounded-card bg-card px-4 py-3 font-mono text-note wrap-anywhere whitespace-pre-wrap shadow-card"
        >
          {model.after}
        </pre>
      </Section>
    )
  if (r.state === 'unavailable') return null
  return (
    <Section title={r.created ? '新知识的全文' : '改了哪里'}>
      {r.rows.some((row) => row.text === '---') ? (
        <p className="text-note text-muted-foreground">
          两条横线（---）之间是标题、版本这类信息，下面是正文。
        </p>
      ) : null}
      <DiffView rows={r.rows} label={r.created ? '新知识的全文' : '改了哪里'} />
    </Section>
  )
}

const Details: FC<{ model: KbReviewModel }> = ({ model }) => (
  <Disclosure summary="详情">
    <KeyValue
      items={[
        {
          label: '哪一条',
          value: model.exists ? (
            <TextLink href={kbEntryHref(model.path)}>
              <span className="font-mono text-note">{model.path}</span>
            </TextLink>
          ) : (
            <span className="font-mono text-note">{model.path}</span>
          ),
        },
        {
          label: '参考的外部调研',
          value:
            model.research.length > 0 ? (
              <span data-research-refs="" className="flex flex-col items-start gap-1">
                {model.research.map((id) => (
                  <TextLink key={id} href={kbEntryHref(id)}>
                    <span className="font-mono text-note">{id}</span>
                  </TextLink>
                ))}
                <Unverified />
              </span>
            ) : null,
        },
        {
          label: '来自任务',
          value: model.from_task ? (
            <TextLink href={taskHref(model.from_task)}>
              <span className="font-mono text-note">{model.from_task}</span>
            </TextLink>
          ) : null,
        },
        {
          label: '取代了',
          value: model.replaces ? (
            <TextLink href={suggestionHref(model.replaces)}>
              <span className="font-mono text-note">{model.replaces}</span>
            </TextLink>
          ) : null,
        },
        { label: '编号', value: <span className="font-mono text-note">{model.id}</span> },
      ]}
    />
  </Disclosure>
)

export const KbReviewPage: FC<{ model: KbReviewModel }> = ({ model }) => {
  const pending = model.state === 'pending'
  const ready = pending && model.review?.state === 'ready' && !model.review.masked
  const failed = model.notice ?? model.error
  const name = model.title ?? model.path
  // 读不到知识库时不知道原来有没有这一条，不写成"新建"。
  const verb = model.change?.created
    ? '新建'
    : model.exists
      ? '修改'
      : model.review?.created && model.review.state !== 'unavailable'
        ? '新建'
        : '知识修改'
  return (
    <KbShell title="知识修改" tabTitle={`知识修改：${name}`} crumbs={[sectionCrumb('knowledge')]}>
      <PageBody footer={footerOf(model)}>
        <JustDone model={model} />
        {failed ? (
          <div data-error-code={failed.code} data-notice="">
            <Alert
              variant="danger"
              title={failed.message}
              action={
                <ButtonLink size="sm" href={suggestionHref(model.id)}>
                  重新打开本页
                </ButtonLink>
              }
            />
          </div>
        ) : null}
        <Closed model={model} />
        <ReviewState model={model} />
        <PageHeader
          title={`${verb}“${name}”`}
          status={
            <>
              {model.state === 'pending' ? null : (
                <StatusBadge
                  status={model.revert ? 'reverted' : model.auto ? 'auto_applied' : model.state}
                />
              )}
              <Badge>{model.tier}</Badge>
              {model.external ? (
                <span data-external="true">
                  <Badge>含外部内容</Badge>
                </span>
              ) : null}
            </>
          }
          meta={
            <MetaLine
              who={proposedBy(model.by)}
              project={model.project}
              time={<Time iso={model.created_at} now={model.now} />}
            />
          }
        />
        <RecordApproval model={model} />
        {!pending || model.by_in_scope ? null : (
          <div data-by-out-of-scope="">
            <Alert title="提的角色现在不能进这个项目了">你仍可以批准或驳回。</Alert>
          </div>
        )}
        {model.external ? (
          <div data-section="external">
            <Alert variant="waiting" title="理由和内容里可能有外部内容，没有人核实过">
              {ready ? '批准就等于你确认过，之后角色会照着做。请逐行看完再批准。' : null}
            </Alert>
          </div>
        ) : null}
        <Section title="理由" data-section="why">
          <p className="wrap-anywhere whitespace-pre-wrap">{model.why}</p>
        </Section>
        {pending && model.measure ? <MeasureChange change={model.measure} /> : null}
        <Change model={model} />
        {pending && model.impact ? (
          <Impact impact={model.impact.shown} projects={model.impact.projects} />
        ) : null}
        {ready && model.held ? <p data-held="">{model.held}</p> : null}
        {ready ? (
          <p className="text-muted-foreground" data-review-text="">
            {model.tier_kind === 'internal' ? KB_REVIEW_READY_INTERNAL : KB_REVIEW_TEXT.ready}
          </p>
        ) : null}
        {model.state === 'approved' && !model.revert ? <Revert model={model} /> : null}
        <Details model={model} />
      </PageBody>
    </KbShell>
  )
}
