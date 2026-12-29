import { FLOW_HOURS, FLOW_HOURS_MAX, FLOW_NOTE_MAX, type FlowOp } from '@raindown/core'
import {
  Alert,
  AlertDialog,
  Badge,
  Button,
  ButtonLink,
  Card,
  CardContent,
  CardHeader,
  Checkbox,
  cn,
  Disclosure,
  Field,
  FlowCanvas,
  Input,
  ItemRow,
  ItemRows,
  KeyValue,
  MetaLine,
  PageBody,
  PageHeader,
  Section,
  Select,
  SignOffBar,
  type Status,
  StatusBadge,
  sectionCrumb,
  Textarea,
  TextLink,
} from '@raindown/ui'
import type { FC, ReactNode } from 'react'
import type {
  LegacyRunView,
  RunDocView,
  RunFinalView,
  RunOffer,
  RunPauseView,
  RunPerson,
  RunSeatView,
  RunStepView,
  RunSummary,
  RunTurnView,
  RunView,
} from '../flows/types.ts'
import { canvasOfRun, isActive, stepAnchor, versionText } from './canvas-model.ts'
import { CONNECT_HREF } from './connect-parts.tsx'
import { fieldText, fieldValue, headline, RUN_BADGE, runHref, seatBadge } from './flow-words.ts'
import { KnowledgeBody } from './knowledge-body.tsx'
import { AbsoluteTime, kbEntryHref, Time } from './page.tsx'
import { projectHref } from './project-names.ts'
import { textareaValue } from './render.ts'
import type { RunEditView, RunPages } from './run-facts.ts'
import { SitePage } from './shell.tsx'
import type { PinNow } from './task-knowledge.ts'
import { mutedNote } from './task-parts.tsx'
import { ErrorBanner, type PageError, taskHref } from './task-shared.tsx'

/**
 * 一次运行的页面（add-flows D12）：要使用者做的在最上面，下面从上到下是每一步。能点什么、为什么不能点都是服务给的，
 * 这里只负责摆出来；每个决定一张普通表单，带着这一页看到的序号。
 */

/** 上次点了没成的那个决定：写过、选过的原样放回去。 */
export interface TriedDecision {
  op: string
  step: string
  seat: number | null
  note: string
  to: string
  hours: string
  /** 写在退回那句话下面的错误。 */
  noteError?: string | undefined
}

export interface RunPageModel {
  run: RunView | LegacyRunView
  /** 流程图上的几页，和这次运行提议改的。 */
  pages: RunPages
  edits: RunEditView[]
  showPages: boolean
  project: string
  now: number
  error: PageError | null
  tried: TriedDecision | null
}

/** 按钮和它的说明：说明一律放在按钮下面，手机和电脑一样。 */
const Noted: FC<{ note: ReactNode; children: ReactNode }> = ({ note, children }) => (
  <div className="flex min-w-0 flex-col items-start gap-1">
    {children}
    {note === null ? null : <span className={cn(mutedNote, 'min-w-0')}>{note}</span>}
  </div>
)

/** 没用上的字，原样给回去。 */
const KeptText: FC<{ title: string; children: ReactNode }> = ({ title, children }) => (
  <div data-kept="">
    <Alert title={title}>
      <p className="whitespace-pre-wrap text-foreground">{children}</p>
    </Alert>
  </div>
)

/** 项目页上的最近几次运行。 */
export const RunRows: FC<{ runs: RunSummary[]; now: number }> = ({ runs, now }) => (
  <ItemRows>
    {runs.map((r) => (
      <ItemRow
        key={r.run_id}
        data-run={r.run_id}
        href={runHref(r.run_id)}
        title={headline(r.ask)}
        status={
          <>
            {r.verdict === 'as_expected' || r.verdict === 'differs' ? (
              <StatusBadge status={r.verdict} />
            ) : null}
            <StatusBadge status={RUN_BADGE[r.status]} />
          </>
        }
        meta={
          <MetaLine
            who={r.name}
            time={<Time iso={r.started_at} now={now} />}
            more={[r.at === null ? null : `做到“${r.at}”`]}
          />
        }
      />
    ))}
  </ItemRows>
)

interface At {
  run: RunView
  tried: TriedDecision | null
}

const decideHref = (
  run: Pick<RunView, 'run_id'>,
  op: FlowOp,
  at: { step?: string | undefined; seat?: number | undefined } = {},
) => {
  const q = new URLSearchParams({ op })
  if (at.step !== undefined) q.set('step', at.step)
  if (at.seat !== undefined) q.set('seat', String(at.seat))
  return `${runHref(run.run_id)}/decide?${q}`
}
const seenField = (run: Pick<RunView, 'seq'>) => ({ seen: String(run.seq) })

const DecideForm: FC<{
  at: At
  op: FlowOp
  step?: string | undefined
  seat?: number | undefined
  children: ReactNode
}> = ({ at: { run }, op, step, seat, children }) => (
  <form
    method="post"
    action={decideHref(run, op, { step, seat })}
    encType="multipart/form-data"
    data-decide={op}
    className="flex min-w-0 flex-col items-start gap-3"
  >
    <input type="hidden" name="seen" value={run.seq} />
    {children}
  </form>
)

/** 现在不能点的：按钮留着，旁边写为什么。 */
const Blocked: FC<{ op: FlowOp; label: string; why: string }> = ({ op, label, why }) => (
  <div data-blocked={op}>
    <Noted note={why}>
      <Button type="button" size="sm" disabled>
        {label}
      </Button>
    </Noted>
  </div>
)

type Placed = RunOffer & { step?: string; seat?: number }
const sameSpot = (t: TriedDecision | null, o: { op: string; step?: string; seat?: number }) =>
  t !== null &&
  t.op === o.op &&
  t.step === (o.step ?? '') &&
  (o.seat === undefined || t.seat === o.seat)

// ---------- 几种决定 ----------

/** 换成谁：能换的列在下拉里，不能换的写明为什么。 */
const SwapFields: FC<{ at: At; offer: Placed; who: RunPerson }> = ({ at, offer, who }) => {
  const others = (offer.people ?? []).filter((p) => p.id !== who.id)
  const can = others.filter((p) => p.blocked === null)
  const cannot = others.filter((p) => p.blocked !== null)
  const tried = sameSpot(at.tried, offer) ? at.tried : null
  const stopped = offer.confirm_stopped
  return (
    <DecideForm at={at} op="swap" step={offer.step} seat={offer.seat}>
      <Field id={`swap-${offer.step}-${offer.seat}`} label={`这一份不让${who.name}做了，换成`}>
        <Select
          name="to"
          options={can.map((p) => ({ value: p.id, label: p.name }))}
          defaultValue={
            can.find((p) => p.id === tried?.to)?.id ?? (can.length === 1 ? can[0]?.id : undefined)
          }
          placeholder="选一个 bot"
        />
      </Field>
      {stopped ? (
        <Checkbox
          name="stopped_claim"
          value={stopped.claim_id}
          label={`${stopped.who.name} 已经停手了`}
          help="Raindown 停不了它。先去它那边看一眼，确认它没有还在做。"
        />
      ) : null}
      <Button size="sm">换人</Button>
      {cannot.length === 0 ? null : (
        <Disclosure summary={`另外 ${cannot.length} 个为什么不能选`}>
          <ul className="flex flex-col gap-1">
            {cannot.map((p) => (
              <li key={p.id}>{p.blocked}</li>
            ))}
          </ul>
        </Disclosure>
      )}
    </DecideForm>
  )
}

const NoOne: FC<{ why: string }> = ({ why }) => (
  <div className="flex flex-col items-start gap-2" data-blocked="swap">
    <span className="min-w-0">{why}</span>
    <ButtonLink href={CONNECT_HREF} size="sm">
      接入 bot
    </ButtonLink>
  </div>
)

const REWORK_LABEL = '哪里要改'
const noteProps = (tried: TriedDecision | null) =>
  tried?.note ? { defaultValue: textareaValue(tried.note) } : {}

/** 一格上的一个决定：默认收着，不抢上面要处理的。 */
const SeatOffer: FC<{ at: At; offer: Placed; who: RunPerson }> = ({ at, offer, who }) => {
  const tried = sameSpot(at.tried, offer) ? at.tried : null
  const { op, step, seat, blocked } = offer
  if (op === 'swap')
    return blocked === null ? (
      <Disclosure summary="换人" open={tried !== null}>
        <SwapFields at={at} offer={offer} who={who} />
      </Disclosure>
    ) : (
      <Blocked op={op} label="换人" why={blocked} />
    )
  if (op === 'rework')
    return blocked === null ? (
      <Disclosure summary="退回重做" open={tried !== null}>
        <DecideForm at={at} op={op} step={step} seat={seat}>
          <Field
            id={`rework-${step}-${seat}`}
            label={REWORK_LABEL}
            limit={FLOW_NOTE_MAX}
            help={`${who.name} 会照着重做这一份，后面已经做过的步骤也要重来。`}
            error={tried?.noteError}
          >
            <Textarea name="_note" {...noteProps(tried)} />
          </Field>
          <Button size="sm">退回重做</Button>
        </DecideForm>
      </Disclosure>
    ) : (
      <Blocked op={op} label="退回重做" why={blocked} />
    )
  if (op === 'drop')
    return blocked === null ? (
      <AlertDialog
        trigger="不要这一份"
        triggerSize="sm"
        title={`不要${who.name}这一份了？`}
        description="后面的步骤不再等它，少一份继续做。点了不能恢复。"
        action={decideHref(at.run, op, { step, seat })}
        fields={seenField(at.run)}
        confirm="不要这一份"
      />
    ) : (
      <Blocked op={op} label="不要这一份" why={blocked} />
    )
  return null
}

// ---------- 停下的原因 ----------

const PauseOffer: FC<{ at: At; offer: Placed }> = ({ at, offer }) => {
  const { op, step, seat, blocked } = offer
  if (op === 'swap') {
    const who = at.run.rows
      .flat()
      .find((s) => s.id === step)
      ?.seats.find((s) => s.seat === seat)?.who
    if (who === undefined) return null
    return blocked === null ? (
      <SwapFields at={at} offer={offer} who={who} />
    ) : (
      <NoOne why={blocked} />
    )
  }
  if (op === 'more_time') {
    const label = '再给它们一些时间'
    const tried = sameSpot(at.tried, offer) ? at.tried : null
    return blocked === null ? (
      <DecideForm at={at} op={op}>
        <Field
          id="more-hours"
          label="从现在起再给几小时"
          help={`可填 1 到 ${FLOW_HOURS_MAX}。`}
          error={tried?.noteError}
        >
          <Input
            name="hours"
            type="number"
            min="1"
            max={String(FLOW_HOURS_MAX)}
            step="1"
            defaultValue={tried?.hours || String(FLOW_HOURS)}
          />
        </Field>
        <Button variant="primary">{label}</Button>
      </DecideForm>
    ) : (
      <Blocked op={op} label={label} why={blocked} />
    )
  }
  const known: Partial<Record<FlowOp, { label: string; after: string }>> = {
    once_more: { label: '再改一次', after: '照上面的意见再改一稿，改完再核一遍。' },
    use_as_is: { label: '就用这一版', after: '不改了，用现在这一稿往下走。' },
  }
  const it = known[op]
  if (it === undefined) return null
  return blocked === null ? (
    <DecideForm at={at} op={op} step={step}>
      <Noted note={it.after}>
        <Button>{it.label}</Button>
      </Noted>
    </DecideForm>
  ) : (
    <Blocked op={op} label={it.label} why={blocked} />
  )
}

const pauseKey = (p: RunPauseView) =>
  [p.pause.reason, 'step' in p.pause && p.pause.step, 'seat' in p.pause && p.pause.seat].join('/')

/** 有几个原因就写几个，每个下面是能解除它的按钮。 */
const Pauses: FC<{ at: At }> = ({ at }) => {
  const { pauses } = at.run
  if (pauses.length === 0) return null
  return (
    <Section
      title={pauses.length > 1 ? `停下了，有 ${pauses.length} 件事等你定` : '停下了，等你定'}
      data-section="pauses"
    >
      {pauses.length > 1 ? <p>都处理完才会接着做。</p> : null}
      {pauses.map((p) => (
        <div key={pauseKey(p)} data-pause={p.pause.reason}>
          <Alert variant="waiting" title={p.message}>
            <div className="flex flex-col gap-6 pt-3 text-foreground">
              {p.offers.map((o) => (
                <PauseOffer key={`${o.op}/${o.step}/${o.seat}`} at={at} offer={o} />
              ))}
            </div>
          </Alert>
        </div>
      ))}
    </Section>
  )
}

// ---------- 长文 ----------

const roundText = (round: number) => (round > 1 ? `第 ${round} 轮` : null)

const Doc: FC<{ doc: RunDocView }> = ({ doc }) => (
  <Card>
    <CardContent className="flex flex-col gap-3">
      <MetaLine who={`${doc.who.name} 写的${fieldText(doc.field)}`} more={[roundText(doc.round)]} />
      <KnowledgeBody text={doc.text} title="" links={{ from: '', titles: {} }} />
    </CardContent>
  </Card>
)

const TURN_LABEL: Partial<Record<FlowOp, string>> = { seen: '可以', rework: '退回并写一句' }

/** 这一稿此刻能点哪几个，写到哪；写过没交成的原样放回去。 */
function turnWays({ run, tried }: At, turn: RunTurnView) {
  const can = (op: FlowOp) => turn.offers.some((o) => o.op === op && o.blocked === null)
  const { step, seat } = turn.doc
  return {
    seen: can('seen') ? decideHref(run, 'seen', { step: turn.step }) : null,
    rework: can('rework') ? decideHref(run, 'rework', { step, seat }) : null,
    mine: sameSpot(tried, { op: 'rework', step, seat }) ? tried : null,
  }
}

const Turn: FC<{ at: At; turn: RunTurnView; title?: string }> = ({ at, turn, title }) => (
  <Section title={title ?? '轮到你看'} data-section="turn">
    {at.run.pauses.length > 0 ? <p>先处理上面停下的原因，再来定这一稿行不行。</p> : null}
    {turn.offers
      .filter((o) => o.blocked !== null)
      .map((o) => (
        <Blocked key={o.op} op={o.op} label={TURN_LABEL[o.op] ?? ''} why={o.blocked ?? ''} />
      ))}
    <Doc doc={turn.doc} />
    {title === undefined || at.run.pauses.length > 0 ? null : <TurnForm at={at} turn={turn} />}
  </Section>
)

/** 同时有几稿等他看时，按钮跟在各自那一稿下面，不会点错。 */
const TurnForm: FC<{ at: At; turn: RunTurnView }> = ({ at, turn }) => {
  const { seen, rework, mine } = turnWays(at, turn)
  const main = seen ?? rework
  if (main === null) return null
  return (
    <form
      method="post"
      action={main}
      encType="multipart/form-data"
      data-turn={turn.step}
      className="flex min-w-0 flex-col gap-3"
    >
      <input type="hidden" name="seen" value={at.run.seq} />
      {rework === null ? null : (
        <Field
          id={`turn-${turn.step}`}
          label={`${REWORK_LABEL}（退回时要写）`}
          limit={FLOW_NOTE_MAX}
          error={mine?.noteError}
        >
          <Textarea name="_note" {...noteProps(mine)} />
        </Field>
      )}
      <div className="flex gap-2">
        {rework === null ? null : <Button formAction={rework}>{TURN_LABEL.rework}</Button>}
        {seen === null ? null : <Button variant="primary">{TURN_LABEL.seen}</Button>}
      </div>
    </form>
  )
}

/** 轮到他看的，有几份列几份。 */
const Turns: FC<{ at: At }> = ({ at }) => {
  const { turns } = at.run
  const [only] = turns
  if (only === undefined) return null
  if (turns.length === 1) return <Turn at={at} turn={only} />
  return turns.map((t, i) => {
    const next = turns[i + 1]
    return (
      <div key={t.step} id={turnId(t)} className="flex min-w-0 scroll-mt-12 flex-col gap-3">
        <Turn at={at} turn={t} title={`轮到你看：第 ${i + 1} 份，共 ${turns.length} 份`} />
        {next === undefined ? null : (
          <p>
            还有{turns.length - i - 1 === 1 ? '一' : ` ${turns.length - i - 1} `}份等你看，
            <TextLink href={`#${turnId(next)}`}>看下一份</TextLink>
          </p>
        )}
      </div>
    )
  })
}
const turnId = (t: RunTurnView) => `turn-doc-${t.step}`

/** 只有一稿时，两个按钮吸在底部，长文翻到哪都点得到。 */
function turnBar(at: At): ReactNode {
  const { run } = at
  const [turn] = run.turns
  if (turn === undefined || run.turns.length > 1 || run.pauses.length > 0) return undefined
  const { seen, rework, mine } = turnWays(at, turn)
  const rest = {
    submitLabel: '可以',
    returnLabel: '退回并写一句',
    fields: seenField(run),
    note: {
      limit: FLOW_NOTE_MAX,
      placeholder: `${REWORK_LABEL}（退回时要写）`,
      ...noteProps(mine),
      ...(mine?.noteError ? { error: mine.noteError } : {}),
    },
  }
  if (seen !== null)
    return <SignOffBar action={seen} {...(rework ? { returnAction: rework } : {})} {...rest} />
  return rework ? <SignOffBar returnAction={rework} {...rest} /> : undefined
}

// ---------- 每一步 ----------

/** 模型是使用者填的，还是它自己报的：分开写，都没有核实过。 */
export function modelText(model: RunSeatView['model']): string | null {
  if (model === null) return null
  const { registered, reported } = model
  if (registered && reported)
    return registered.trim().toLowerCase() === reported.trim().toLowerCase()
      ? `模型：${registered}（你填的，它自己报的也是）`
      : `模型：你填的是 ${registered}，它自己报的是 ${reported}`
  if (registered) return `模型：${registered}（你填的，Raindown 没有核实）`
  return reported ? `模型：${reported}（它自己报的，Raindown 没有核实）` : null
}

const seatId = (step: string, seat: number) => `seat-${step}-${seat}`

const SeatCard: FC<{ at: At; step: RunStepView; seat: RunSeatView; hidden: Set<string> }> = ({
  at,
  step,
  seat,
  hidden,
}) => {
  const badge = seatBadge(at.run, seat)
  const model = modelText(seat.model)
  const offers = seat.offers
    .map((o): Placed => ({ ...o, step: step.id, seat: seat.seat }))
    .filter((o) => !hidden.has(offerKey(o)))
  const notes = [
    roundText(seat.round),
    seat.instead_of === null ? null : `接替 ${seat.instead_of.name}`,
  ].filter((x) => x !== null)
  return (
    <div id={seatId(step.id, seat.seat)} data-seat={seat.state} className="min-w-0 scroll-mt-12">
      <Card className="h-full">
        <CardHeader level={4} title={seat.who.name} />
        <CardContent className="flex flex-1 flex-col items-start gap-3 pt-2">
          <div className="flex flex-wrap items-center gap-2">
            <StatusBadge {...badge} />
            {notes.map((n) => (
              <Badge key={n}>{n}</Badge>
            ))}
          </div>
          {model === null ? null : <p className={mutedNote}>{model}</p>}
          {seat.why === null ? null : <p className="wrap-anywhere">{seat.why}</p>}
          {seat.result === null ? null : (
            <Result seat={seat} result={seat.result} asIs={step.as_is} />
          )}
          {seat.back === null ? null : (
            <div className="min-w-0 wrap-anywhere" data-back="">
              <p className="font-medium">
                上次{seat.back.by === 'user' ? '你' : ` ${seat.back.by.name} `}说要改：
              </p>
              <p className="whitespace-pre-wrap">{seat.back.text}</p>
            </div>
          )}
          {offers.map((o) => (
            <SeatOffer key={o.op} at={at} offer={o} who={seat.who} />
          ))}
        </CardContent>
      </Card>
    </div>
  )
}

/** 走完了的最后结果：有长文的给长文，没有的给它写的一句话和各项。 */
const Final: FC<{ final: RunFinalView }> = ({ final }) => (
  <Section title="最后的结果" data-section="final">
    {final.doc === null ? (
      <Card>
        <CardContent className="flex flex-col gap-3">
          <MetaLine who={`${final.who.name} 交的`} more={[roundText(final.round)]} />
          <p className="wrap-anywhere whitespace-pre-wrap">{final.summary}</p>
          <Fields fields={final.fields} />
        </CardContent>
      </Card>
    ) : (
      <Doc doc={{ ...final, ...final.doc }} />
    )}
  </Section>
)

const Fields: FC<{ fields: { name: string; text: string }[] }> = ({ fields }) => (
  <KeyValue
    items={fields.map((f) => ({
      label: fieldText(f.name),
      value: <span className="whitespace-pre-wrap">{fieldValue(f.name, f.text)}</span>,
    }))}
  />
)

/** 它交的照实写；使用者没照它说的改，就在旁边注明是使用者定的。 */
const Result: FC<{
  seat: RunSeatView
  result: NonNullable<RunSeatView['result']>
  asIs: boolean
}> = ({ seat, result, asIs }) => (
  <>
    <p className="wrap-anywhere whitespace-pre-wrap">{result.summary}</p>
    {asIs ? (
      <p className="font-medium" data-as-is="">
        你决定就用这一版
      </p>
    ) : null}
    <Disclosure summary="它交了什么">
      <div className="flex flex-col gap-3">
        <Fields fields={result.fields} />
        {seat.task_id === null ? null : (
          <p>
            <TextLink href={taskHref(seat.task_id)}>看全文</TextLink>
          </p>
        )}
      </div>
    </Disclosure>
  </>
)

const Step: FC<{ at: At; n: number; step: RunStepView; hidden: Set<string> }> = ({
  at,
  n,
  step,
  hidden,
}) => {
  const lines = step.missing.map((m) => `少了 ${m.who.name} 这一份：${m.why}`)
  const wide = step.seats.length > 1
  return (
    <li
      id={stepAnchor(step.id)}
      className="flex min-w-0 scroll-mt-12 flex-col gap-3"
      data-step={step.id}
      data-state={step.state}
    >
      <h3 className="flex flex-wrap items-center gap-2 text-body font-semibold wrap-anywhere">
        <span className="text-muted-foreground">第 {n} 步</span>
        <span className="min-w-0">{step.goal}</span>
        {step.owner ? <OwnerBadge run={at.run} state={step.state} /> : null}
      </h3>
      {lines.map((l) => (
        <p key={l} className="wrap-anywhere">
          {l}
        </p>
      ))}
      {step.seats.length === 0 ? null : (
        <div className={cn('grid gap-3', wide && 'sm:grid-cols-2', wide && 'lg:grid-cols-3')}>
          {step.seats.map((s) => (
            <SeatCard key={s.seat} at={at} step={step} seat={s} hidden={hidden} />
          ))}
        </div>
      )}
    </li>
  )
}

const OwnerBadge: FC<{ run: RunView; state: RunStepView['state'] }> = ({ run, state }) => {
  if (state === 'owner_turn') return <StatusBadge status="waiting" />
  if (state === 'done') return <StatusBadge status="done" />
  return <StatusBadge status={run.status === 'stopped' ? 'cancelled' : 'not_yet'} />
}

const offerKey = (o: { op: string; step?: string; seat?: number }) =>
  `${o.op}/${o.step ?? ''}/${o.seat ?? ''}`

// ---------- 整页 ----------

/** 现在做到哪一步、还等谁：一句话写在最上面，点了跳到那一步。 */
const NowAt: FC<{ run: RunView }> = ({ run }) => {
  const at = run.rows
    .flat()
    .map((step, i) => ({ step, n: i + 1 }))
    .filter(({ step }) => step.seats.some(isActive))
  if (at.length === 0) return null
  return (
    <div className="flex flex-col gap-1" data-now="">
      {at.map(({ step, n }) => {
        const left = step.seats.filter(isActive)
        const names = left.map((s) => s.who.name).join('、')
        return (
          <p key={step.id} className="wrap-anywhere">
            现在做到第 {n} 步<TextLink href={`#${stepAnchor(step.id)}`}>{step.goal}</TextLink>，
            {left.every((s) => s.state === 'open') ? `在等 ${names} 开始。` : `还差 ${names}。`}
          </p>
        )
      })}
    </div>
  )
}

/** 有人在问、有人到时间没交：这两种不算停下，也要他处理，写在最上面。 */
const Asks: FC<{ run: RunView }> = ({ run }) =>
  run.rows
    .flat()
    .flatMap((step) => step.seats.map((seat) => ({ step, seat })))
    .map(({ step, seat }) => {
      const key = seatId(step.id, seat.seat)
      if (seat.state === 'asking' && seat.task_id !== null)
        return (
          <div key={key} data-asks={key}>
            <Alert
              variant="waiting"
              title={`${seat.who.name} 在问你`}
              action={
                <ButtonLink href={`${taskHref(seat.task_id)}#actions`} size="sm">
                  去回答
                </ButtonLink>
              }
            >
              <span className="whitespace-pre-wrap text-foreground">{seat.question}</span>
            </Alert>
          </div>
        )
      if (seat.state === 'expired')
        return (
          <div key={key} data-asks={key}>
            <Alert
              variant="waiting"
              title={`${seat.who.name} 到时间还没交`}
              action={
                <ButtonLink href={`#${key}`} size="sm">
                  去处理
                </ButtonLink>
              }
            >
              它再交也不收了，要换人来做；少这一份也够往下做的，可以不要它。
            </Alert>
          </div>
        )
      return null
    })

/** 退回时写的字，这一页上还有没有地方放：没有就单独给回去。 */
const notePlaced = ({ run, tried }: At): boolean => {
  if (tried === null || tried.note === '') return true
  if (
    run.pauses.length === 0 &&
    run.turns.some(
      (t) =>
        turnWays({ run, tried }, t).rework !== null && sameSpot(tried, { op: 'rework', ...t.doc }),
    )
  )
    return true
  return run.rows
    .flat()
    .some((s) =>
      s.seats.some((x) =>
        x.offers.some(
          (o) => o.blocked === null && sameSpot(tried, { op: o.op, step: s.id, seat: x.seat }),
        ),
      ),
    )
}

/** 停掉整次。 */
const Stop: FC<{ run: RunView | LegacyRunView; note: string }> = ({ run, note }) => {
  const stop = run.offers.find((o) => o.op === 'stop')
  if (stop === undefined) return null
  return stop.blocked === null ? (
    <AlertDialog
      trigger="停掉整次"
      triggerVariant="ghost"
      title="停掉整次运行？"
      description={note}
      action={decideHref(run, 'stop')}
      fields={seenField(run)}
      confirm="停掉整次"
    />
  ) : (
    <Blocked op="stop" label="停掉整次" why={stop.blocked} />
  )
}

/** 开始时写的全文：标题已经写全的不重复。 */
const Asked: FC<{ ask: string }> = ({ ask }) =>
  headline(ask) === ask.trim() ? null : (
    <Disclosure summary="开始时写的全文">
      <p className="wrap-anywhere whitespace-pre-wrap">{ask}</p>
    </Disclosure>
  )

const column = cn('flex w-full max-w-detail flex-col gap-6')

/** 外壳和页头，新旧两种运行共用；`more` 写在开始时间后面。 */
const RunShell: FC<{
  model: RunPageModel
  more?: ReactNode[]
  footer?: ReactNode
  /** 流程图：比别的宽，不受正文宽度限制。 */
  canvas?: ReactNode
  /** 排在图下面的。 */
  below?: ReactNode
  children: ReactNode
}> = ({ model: { run, project, now, error }, more = [], footer, canvas, below, children }) => {
  const title = headline(run.ask)
  const ended = run.ended_at
  return (
    <SitePage
      current="projects"
      title="一次运行"
      tabTitle={`${title} · ${run.name}`}
      crumbs={[sectionCrumb('projects'), { href: projectHref(run.workspace), label: project }]}
      project={run.workspace}
    >
      <PageBody width="full" {...(footer ? { footer } : {})}>
        <div className={column}>
          {ended === null && error === null ? <div hidden data-refresh="" /> : null}
          <PageHeader
            title={title}
            status={<StatusBadge status={RUN_BADGE[run.status]} />}
            meta={
              <MetaLine
                who={run.name}
                project={project}
                time={
                  <>
                    <Time iso={run.started_at} now={now} />
                    开始
                  </>
                }
                more={
                  ended === null
                    ? more
                    : [
                        <>
                          <Time iso={ended} now={now} />
                          {run.status === 'stopped' ? '停掉' : '做完'}
                        </>,
                      ]
                }
              />
            }
          />
          <ErrorBanner error={error} />
          {children}
        </div>
        {canvas}
        {below ? <div className={column}>{below}</div> : null}
      </PageBody>
    </SitePage>
  )
}

export const RunPage: FC<{ model: RunPageModel }> = ({ model }) => {
  const { run } = model
  return run.legacy ? <OldRun model={model} run={run} /> : <LiveRun model={model} run={run} />
}

const TASK_BADGE: Record<LegacyRunView['tasks'][number]['status'], Status> = {
  queued: 'todo',
  running: 'doing',
  blocked: 'waiting',
  verifying: 'handed_in',
  done: 'done',
  failed: 'failed',
  cancelled: 'cancelled',
}

/** 升级前开始的：做过哪些任务，没走完的只能停掉。 */
const OldRun: FC<{ model: RunPageModel; run: LegacyRunView }> = ({ model, run }) => (
  <RunShell model={model}>
    {run.ended_at === null ? (
      <p data-old-run="">这是升级前开始的，不会再往下做。要的话停掉它，照新的做法重新开始。</p>
    ) : null}
    <Asked ask={run.ask} />
    <Section title="做过的任务" data-section="tasks">
      <ItemRows>
        {run.tasks.map((t) => (
          <ItemRow
            key={t.id}
            href={taskHref(t.id)}
            title={headline(t.goal)}
            status={<StatusBadge status={TASK_BADGE[t.status]} />}
            meta={<MetaLine who={t.who?.name ?? null} />}
          />
        ))}
      </ItemRows>
    </Section>
    <Stop run={run} note="没做完的任务都会取消，已经交了的还看得到。" />
  </RunShell>
)

/** 走到哪了：按开始时固定的那一版画，状态和下面的列表是同一次读到的。 */
const Canvas: FC<{ model: RunPageModel; run: RunView }> = ({ model, run }) => {
  const { pages, edits, showPages } = model
  const { playbook, norms } = run.pinned
  const version = playbook.version === null ? '当时的版本' : versionText(playbook.version)
  return (
    <Section
      title="走到哪了"
      id="canvas"
      data-section="canvas"
      action={
        <span className="hidden md:block">
          <TextLink href={showPages ? '?pages=off#canvas' : '?#canvas'}>
            {showPages ? '收起资料' : '显示资料'}
          </TextLink>
        </span>
      }
    >
      <p data-pinned="">
        按
        <TextLink href={kbEntryHref(playbook.id)}>
          {pages.titleOf(playbook.id) ?? run.name}
        </TextLink>
        {version}做{PIN_TEXT[pages.now(playbook)]}。
      </p>
      <FlowCanvas model={canvasOfRun(run, { titleOf: pages.titleOf, edits })} pages={showPages} />
      {norms.length === 0 ? null : (
        <Disclosure summary={`这次用到 ${norms.length} 条规范`}>
          <ul className="flex flex-col gap-1" data-norms="">
            {norms.map((n) => (
              <li key={n.id}>
                <TextLink href={kbEntryHref(n.id)}>{pages.titleOf(n.id) ?? n.id}</TextLink>{' '}
                {versionText(n.version)}
              </li>
            ))}
          </ul>
        </Disclosure>
      )}
    </Section>
  )
}
const PIN_TEXT = {
  same: '',
  newer: '，现在已有新版，这次不受影响',
  gone: '，这一页现在已经删了，这次不受影响',
  unknown: '，现在读不到知识库，不知道有没有新版',
} as const satisfies Record<PinNow, string>

const LiveRun: FC<{ model: RunPageModel; run: RunView }> = ({ model, run }) => {
  const { now, tried } = model
  const at: At = { run, tried }
  const footer = turnBar(at)
  // 上面已经给了的，格子里不再写一遍。
  const hidden = new Set([
    ...run.pauses.flatMap((p) => p.offers.map(offerKey)),
    ...(run.pauses.length > 0
      ? []
      : run.turns
          .filter((t) => turnWays(at, t).rework !== null)
          .map(({ doc }) => offerKey({ op: 'rework', step: doc.step, seat: doc.seat }))),
  ])
  let n = 0
  return (
    <RunShell
      model={model}
      more={
        Date.parse(run.deadline_at) <= now
          ? []
          : [
              <>
                到 <AbsoluteTime iso={run.deadline_at} /> 还没做完会停下来问你
              </>,
            ]
      }
      footer={footer}
      canvas={<Canvas model={model} run={run} />}
      below={
        <>
          <Section title="每一步" data-section="steps">
            <ol className="flex flex-col gap-6">
              {run.rows.map((row) => {
                const steps = row.map((step) => (
                  <Step key={step.id} at={at} n={++n} step={step} hidden={hidden} />
                ))
                return row.length === 1 ? (
                  steps
                ) : (
                  <li key={row.map((s) => s.id).join()} data-together="">
                    <ol className="grid gap-6 lg:grid-cols-2">{steps}</ol>
                  </li>
                )
              })}
            </ol>
          </Section>
          <Stop
            run={run}
            note="没做完的都会取消，已经交了的还看得到。停掉以后不能接着做，要做得重新开始。"
          />
        </>
      }
    >
      {run.status === 'running' ? <NowAt run={run} /> : null}
      {tried && !notePlaced(at) ? <KeptText title="你刚才写的字">{tried.note}</KeptText> : null}
      <Pauses at={at} />
      <Asks run={run} />
      <Turns at={at} />
      {run.final ? <Final final={run.final} /> : null}
      <Asked ask={run.ask} />
    </RunShell>
  )
}
