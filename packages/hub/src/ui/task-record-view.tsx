import { Disclosure, Section, type Status, StatusIcon, statusLabel, TextLink } from '@raindown/ui'
import type { FC } from 'react'
import { Time } from './page.tsx'
import { mutedNote, nameOf, Output } from './task-parts.tsx'
import { Delivered } from './task-review-view.tsx'
import { external, taskHref } from './task-shared.tsx'
import type { ManagedResult, StoryEntry } from './task-story.ts'
import type { ReviewLine, TaskPageModel } from './task-views.tsx'

/** 任务页上只读的几块（redesign-web-ui D6）：审查、监测记录，托管任务的结果和经过。 */

// ---------- 审查 ----------

const ReviewLineView: FC<{ line: ReviewLine; nth: number; model: TaskPageModel }> = ({
  line,
  nth,
  model,
}) => {
  const { names } = model
  const who = 'role' in line ? nameOf(`role:${line.role}`, names) : null
  const link = 'task' in line ? <TextLink href={taskHref(line.task)}>审查任务</TextLink> : null
  switch (line.kind) {
    case 'waiting':
      return (
        <li data-review="waiting">
          已开{link}
          {line.actor ? <>，由 {nameOf(line.actor, names)} 来审</> : null}。审查还没交。
        </li>
      )
    case 'done':
      return (
        <li data-review="done" className="flex flex-col gap-2">
          <p>
            {line.opinion
              ? `${nameOf(line.opinion.sub.submitted_by, names)} 的审查意见`
              : '审查已完成'}
            （{link}）
          </p>
          {line.opinion ? (
            <Delivered
              model={{
                ...model,
                external: line.external,
                task: {
                  ...model.task,
                  deliverable: { name: '', version: '', spec: line.opinion.spec },
                },
              }}
              sub={line.opinion.sub}
            />
          ) : null}
        </li>
      )
    case 'failed':
      return <li data-review="failed">{link}失败了，没有给出意见。</li>
    case 'superseded':
      return <li data-review="superseded">{link}已被新的结果单取代，自动结束，没有给出意见。</li>
    case 'cancelled':
      return <li data-review="cancelled">{link}已取消，没有给出意见。</li>
    case 'limit':
      return (
        <li data-review="limit">
          {nth > 1 ? '这次重交' : '这份结果单'}没有开审查：今天的审查额度用完了（{who} 的规则{' '}
          {line.rule}）。
        </li>
      )
    case 'misconfigured':
      return (
        <li data-review="misconfigured">
          没有开审查：{who} 的规则 {line.rule} 配置有问题（{line.reason}）。
        </li>
      )
  }
}

/** 被审查的任务的"审查"一节（D15）：按结果单列出审查记录；审查意见只供参考，不是签收。 */
export const Reviews: FC<{ model: TaskPageModel }> = ({ model }) => {
  const { reviews } = model
  if (!reviews || reviews.length === 0) return null
  return (
    <Section title="审查" data-section="reviews">
      <p className={mutedNote}>审查意见只供参考，不是签收。</p>
      {reviews.map((r) => (
        <article
          key={r.submission_id}
          className="flex flex-col gap-2 wrap-anywhere"
          data-review-submission={r.submission_id}
        >
          {reviews.length > 1 ? <h3 className="font-medium">第 {r.nth} 份结果单</h3> : null}
          {r.lines.length === 0 ? (
            <p className="text-muted-foreground" data-review="none">
              这份结果单没有审查记录
            </p>
          ) : (
            <ul className="flex flex-col gap-2">
              {r.lines.map((line, i) => (
                <ReviewLineView key={i} line={line} nth={r.nth} model={model} />
              ))}
            </ul>
          )}
        </article>
      ))}
    </Section>
  )
}

// ---------- 监测记录 ----------

/** 观察（D14）：监测记到这张任务上的越线与恢复。对象只写摘要，采样原文到数据源页看。 */
export const Observations: FC<{ model: TaskPageModel }> = ({ model }) =>
  model.observations.length > 0 ? (
    <Section title="监测记录" count={model.observations.length} data-section="observations">
      <ul className="flex flex-col gap-2">
        {model.observations.map((o) => (
          <li
            key={o.seq}
            className="wrap-anywhere"
            data-observation={o.kind}
            data-seq={String(o.seq)}
          >
            <Time iso={o.at} now={model.now} /> ·{' '}
            <TextLink href={`/ui/sources/${encodeURIComponent(o.source)}`}>
              数据源 {model.source_names.get(o.source) ?? o.source}
            </TextLink>{' '}
            · {o.subject === null ? '' : `${o.subject} · `}
            {o.kind === 'crossed' ? '出现异常' : '恢复正常'}
          </li>
        ))}
      </ul>
    </Section>
  ) : null

// ---------- 托管任务的结果 ----------

const RESULT_TITLE: Readonly<Record<ManagedResult['status'], string>> = {
  done: '结果',
  failed: '为什么没做成',
  cancelled: '为什么取消',
}
const CHECK: Readonly<
  Record<ManagedResult['checks'][number]['state'], { status: Status; text: string }>
> = {
  pass: { status: 'passed', text: statusLabel('passed') },
  fail: { status: 'not_passed', text: statusLabel('not_passed') },
  timeout: { status: 'unchecked', text: '超时，没有测完' },
}

const DeliveredThings: FC<{ list: ManagedResult['delivered'] }> = ({ list }) => (
  <ul className="flex flex-col gap-1" data-delivered>
    {list.map((d) => (
      <li key={d.label}>
        {d.label}：
        {d.href ? (
          <TextLink href={d.href} external>
            {d.where}
          </TextLink>
        ) : (
          <code className="font-mono text-note">{d.where}</code>
        )}
        {d.note ? `（${d.note}）` : ''}
      </li>
    ))}
  </ul>
)

/** 托管任务的结果：说明、交出的东西、检查结果；没做成和取消的写原因。 */
export const ManagedResultView: FC<{ model: TaskPageModel }> = ({ model }) => {
  const r = model.result
  if (!r) return null
  return (
    <>
      <Section
        title={r.status === 'cancelled' && r.notes.length === 0 ? '取消' : RESULT_TITLE[r.status]}
        data-section="result"
        data-result={r.status}
      >
        {r.cancelled_by ? <p>{r.cancelled_by}取消了这张任务。</p> : null}
        {r.notes.length > 0 || r.delivered.length > 0
          ? external(
              model.external,
              <div className="flex flex-col gap-3 wrap-anywhere">
                {r.notes.map((n) => (
                  <p key={n} className="whitespace-pre-wrap">
                    {n}
                  </p>
                ))}
                {r.delivered.length > 0 ? <DeliveredThings list={r.delivered} /> : null}
              </div>,
            )
          : null}
      </Section>
      {r.checks.length > 0 ? (
        <Section title="检查" data-section="checks">
          {external(
            model.external,
            <ul className="flex flex-col gap-2">
              {r.checks.map((c) => (
                <li
                  key={c.cmd}
                  className="flex items-start gap-2"
                  data-outcome={c.state === 'pass' ? 'pass' : 'fail'}
                >
                  <StatusIcon status={CHECK[c.state].status} className="mt-0.5" />
                  <div className="flex min-w-0 flex-1 flex-col gap-1 wrap-anywhere">
                    <p>
                      {CHECK[c.state].text}：<code className="font-mono text-note">{c.cmd}</code>
                      {c.state === 'fail' && c.exit_code !== null
                        ? `（退出码 ${c.exit_code}）`
                        : ''}
                    </p>
                    {c.state !== 'pass' && c.output ? <Output text={c.output} /> : null}
                  </div>
                </li>
              ))}
            </ul>,
          )}
        </Section>
      ) : null}
    </>
  )
}

/** 托管任务审过合并请求时的结论。 */
export const PrReview: FC<{ model: TaskPageModel }> = ({ model }) => {
  const { task } = model
  const review =
    task.contract.kind === 'managed' && task.status === 'done' ? task.result?.review : undefined
  if (!review) return null
  return (
    <Section
      title={review.verdict === 'approve' ? '审查通过' : '审查要求修改'}
      data-section="pr-review"
    >
      <p>
        审查的提交 <code className="font-mono text-note">{review.reviewed_sha}</code>
      </p>
      {review.blocking.length > 0 ? (
        <ul className="flex list-disc flex-col gap-1 pl-4 wrap-anywhere">
          {review.blocking.map((item) => (
            <li key={item}>{item}</li>
          ))}
        </ul>
      ) : null}
      {review.notes ? <p className="whitespace-pre-wrap">{review.notes}</p> : null}
    </Section>
  )
}

// ---------- 托管任务的经过 ----------

/** 经过先显示最近几条，更早的收起来。 */
const STORY_SHOWN = 10
/** 原话超过这么长时先收起来，点开看全文。 */
const QUOTE_SHOWN = 300

const StoryQuote: FC<{ text: string }> = ({ text }) => {
  const body = <p className="whitespace-pre-wrap wrap-anywhere text-muted-foreground">{text}</p>
  return text.length <= QUOTE_SHOWN && text.split('\n').length <= 8 ? (
    body
  ) : (
    <Disclosure
      summary={
        <span className="min-w-0 wrap-anywhere">
          {[...(text.split('\n')[0] ?? '')].slice(0, 80).join('')}…（点开看全文）
        </span>
      }
    >
      {body}
    </Disclosure>
  )
}

const StoryList: FC<{ entries: StoryEntry[]; model: TaskPageModel }> = ({ entries, model }) => (
  <ul className="flex flex-col gap-3">
    {entries.map((e) => (
      <li key={e.seq} className="flex flex-col gap-1" data-story={e.kind} data-seq={String(e.seq)}>
        <p>
          <Time iso={e.at} now={model.now} /> · {e.text}
        </p>
        {e.quote === null ? null : external(model.external, <StoryQuote text={e.quote} />)}
      </li>
    ))}
  </ul>
)

/** 托管任务的经过，最新的在最前：第几次开始、为什么停下、你怎么回的、怎么结束。 */
export const ManagedStory: FC<{ model: TaskPageModel }> = ({ model }) => {
  if (model.story.length === 0) return null
  const older = model.story.slice(STORY_SHOWN)
  return (
    <Section title="经过" data-section="story">
      <StoryList entries={model.story.slice(0, STORY_SHOWN)} model={model} />
      {older.length > 0 ? (
        <div data-story-older>
          <Disclosure summary={`更早的 ${older.length} 条`}>
            <StoryList entries={older} model={model} />
          </Disclosure>
        </div>
      ) : null}
    </Section>
  )
}
