import { Section, TextLink } from '@raindown/ui'
import type { FC } from 'react'
import { Time } from './page.tsx'
import { mutedNote, nameOf } from './task-parts.tsx'
import { Delivered } from './task-review-view.tsx'
import { taskHref } from './task-shared.tsx'
import type { ReviewLine, TaskPageModel } from './task-views.tsx'

/** 任务页上只读的几块（redesign-web-ui D6）：审查、监测记录。 */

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
          已建{link}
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
          {nth > 1 ? '这次重交' : '这份结果单'}没有建审查任务：今天的审查额度用完了（{who} 的规则{' '}
          {line.rule}）。
        </li>
      )
    case 'misconfigured':
      return (
        <li data-review="misconfigured">
          没有建审查任务：{who} 的规则 {line.rule} 配置有问题（{line.reason}）。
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
