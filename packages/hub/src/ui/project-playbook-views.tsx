import { FLOW_SEATS_MAX, scheduleText } from '@raindown/core'
import {
  Alert,
  Button,
  ButtonLink,
  Disclosure,
  EmptyState,
  Field,
  ItemRow,
  ItemRows,
  MetaLine,
  Section,
  Select,
  type Status,
  StatusBadge,
  TextLink,
} from '@raindown/ui'
import type { FC } from 'react'
import type { RunSummary } from '../flows/types.ts'
import { runHref } from './flow-words.ts'
import { newTaskHref } from './knowledge-pages.ts'
import { AbsoluteTime, kbEntryHref } from './page.tsx'
import { sampleHref } from './playbook-samples.ts'
import type { PlaybookUse } from './playbook-use.ts'
import { playbookAnchor, switchWords } from './playbook-views.tsx'
import { projectHref } from './project-names.ts'
import type {
  PostDraft,
  ProjectPlaybook,
  ProjectPlaybooksModel,
  ProjectPost,
} from './project-playbooks.ts'
import { RunRows } from './run-views.tsx'
import { roleOptionLabel } from './task-parts.tsx'

/** 项目页的“做法”一节（add-playbook-flows F3、F5、F6）：每页能不能开始、上次怎样，岗位和开关在这里改。 */

const postAnchor = (post: string) => `post-${post}`

const SwitchForm: FC<{
  at: { ref: string; version: string }
  use: PlaybookUse
  what: 'auto' | 'entry'
  to: 'on' | 'off'
  label: string
}> = ({ at, use, what, to, label }) => (
  <form
    method="post"
    action={`${projectHref(at.ref)}/playbooks`}
    data-switch={`${use.page}/${what}/${to}`}
  >
    <input type="hidden" name="version" value={at.version} />
    <input type="hidden" name="page" value={use.page} />
    <input type="hidden" name="what" value={what} />
    <input type="hidden" name="to" value={to} />
    <Button size="sm">{label}</Button>
  </form>
)

/** 上次、下次、没登记上；没打开自己开始的只写上次。 */
const When: FC<{ page: ProjectPlaybook }> = ({ page: { use, last } }) => {
  const { state } = use
  const planned = state?.last ?? null
  return (
    <>
      {state?.unregistered ? (
        <p className="text-destructive" data-unregistered="">
          没登记上，不会自己开始：{state.unregistered}
        </p>
      ) : null}
      {planned?.state === 'missed' ? (
        <p data-missed="">
          最近一次 <AbsoluteTime iso={planned.planned} /> 没开成：{planned.why}
        </p>
      ) : planned?.state === 'unknown' ? (
        <p data-unconfirmed="">
          最近一次 <AbsoluteTime iso={planned.planned} />{' '}
          开没开，现在无法确认。看看下面最近几次运行，需要就现在开一次。
        </p>
      ) : null}
      {last === null ? null : (
        <p data-last={last.run_id}>
          上次{' '}
          <TextLink href={runHref(last.run_id)}>
            <AbsoluteTime iso={last.started_at} />
          </TextLink>
          {last.at === null ? '' : `，做到“${last.at}”`}
        </p>
      )}
      {state?.next ? (
        <p data-next="">
          下次 <AbsoluteTime iso={state.next} />
        </p>
      ) : null}
    </>
  )
}

/** 走完的只写和预期比的结果；没写预期的不写，免得当成正常。 */
const verdictStatus = (run: Pick<RunSummary, 'verdict'>): Status | null =>
  run.verdict === 'as_expected' ? 'as_expected' : run.verdict === 'differs' ? 'differs' : null

const statusOf = ({ use, last }: ProjectPlaybook): Status[] => {
  const planned = use.state?.last?.state
  const verdict = last === null ? null : verdictStatus(last)
  return [
    use.missing.length === 0 ? 'ready' : 'not_ready',
    ...(planned === 'missed'
      ? (['not_opened'] as const)
      : planned === 'unknown'
        ? (['unconfirmed'] as const)
        : verdict === null
          ? []
          : [verdict]),
  ]
}

const PageRow: FC<{ at: { ref: string; version: string }; page: ProjectPlaybook }> = ({
  at,
  page,
}) => {
  const { use, title } = page
  const ready = use.missing.length === 0
  const empty = use.posts.filter((p) => p.who.length < p.needs)
  return (
    <ItemRow
      id={playbookAnchor(use.page)}
      data-playbook={use.page}
      href={kbEntryHref(`skills/${use.page}`)}
      title={title}
      status={statusOf(page).map((s) => <StatusBadge key={s} status={s} />)}
    >
      <div className="flex flex-col gap-1">
        <MetaLine
          more={[use.every === null ? null : scheduleText(use.every), ...switchWords(use)]}
        />
        {use.missing.map((m) => (
          <p key={m}>{m}</p>
        ))}
        {empty.length === 0 ? null : (
          <p>
            {empty.map((p, i) => (
              <span key={p.post}>
                {i > 0 ? '、' : ''}
                <TextLink href={`#${postAnchor(p.post)}`}>填 {p.post} 岗位</TextLink>
              </span>
            ))}
          </p>
        )}
        {use.notes.map((n) => (
          <p key={n}>{n}</p>
        ))}
        <When page={page} />
        {ready && use.every !== null && use.auto !== 'on' ? (
          <p data-before-auto="">
            打开以后{scheduleText(use.every)} 自己开始，每次 {use.copies} 份活。
          </p>
        ) : null}
        <div className="flex flex-wrap gap-x-2 gap-y-3 pt-2 empty:hidden">
          {use.broken ? null : (
            <ButtonLink size="sm" href={newTaskHref(use.page, at.ref)}>
              {use.opens === 'run' ? '现在开一次' : '按这页新建任务'}
            </ButtonLink>
          )}
          {use.auto === 'on' ? (
            <SwitchForm at={at} use={use} what="auto" to="off" label="关掉自己开始" />
          ) : use.auto !== null && ready ? (
            <SwitchForm
              at={at}
              use={use}
              what="auto"
              to="on"
              label={use.auto === 'again' ? '重新打开自己开始' : '打开自己开始'}
            />
          ) : null}
          {use.entry === 'on' ? (
            <SwitchForm at={at} use={use} what="entry" to="off" label="不让总入口用" />
          ) : use.entry !== null && ready ? (
            <SwitchForm at={at} use={use} what="entry" to="on" label="让总入口能用" />
          ) : null}
        </div>
      </div>
    </ItemRow>
  )
}

const PostForm: FC<{
  at: { ref: string; version: string }
  post: ProjectPost
  people: ProjectPlaybooksModel['people']
  draft: PostDraft | null
}> = ({ at, post, people, draft }) => {
  const picked = draft?.who ?? post.who.map((w) => w.id)
  const places = Math.min(FLOW_SEATS_MAX, Math.max(post.needs, picked.length) + 1)
  const need = Math.max(1, post.needs)
  return (
    <form
      method="post"
      action={`${projectHref(at.ref)}/posts`}
      className="flex max-w-form flex-col gap-3"
      data-form={`post-${post.post}`}
    >
      <input type="hidden" name="version" value={at.version} />
      <input type="hidden" name="post" value={post.post} />
      {draft === null ? null : <Alert variant="danger" title={draft.message} />}
      {Array.from({ length: places }, (_, i) => {
        const now = picked[i] ?? ''
        const gone = now !== '' && !people.some((p) => p.id === now)
        return (
          <Field
            key={i}
            id={`${postAnchor(post.post)}-${i + 1}`}
            label={i < need ? `第 ${i + 1} 个` : '候补'}
            error={gone ? `原来的 ${now} 进不了这个项目了，请换一个` : undefined}
          >
            <Select
              name="who"
              defaultValue={gone ? '' : now}
              options={[
                { value: '', label: '不选' },
                ...people.map((p) => ({ value: p.id, label: roleOptionLabel(p, people) })),
              ]}
            />
          </Field>
        )
      })}
      <Button size="sm" className="self-start">
        保存岗位
      </Button>
    </form>
  )
}

const PostRow: FC<{
  at: { ref: string; version: string }
  post: ProjectPost
  model: ProjectPlaybooksModel
}> = ({ at, post, model }) => {
  const draft = model.draft?.post === post.post ? model.draft : null
  return (
    <ItemRow
      id={postAnchor(post.post)}
      data-post={post.post}
      title={post.post}
      {...(post.broken === null ? {} : { problem: `项目文件里写坏了：${post.broken}` })}
    >
      <MetaLine
        more={[post.pages.length === 0 ? '现在没有做法用到' : `用在：${post.pages.join('、')}`]}
      />
      <p>
        {post.who.length === 0
          ? '还没有人'
          : post.who.map((w) => roleOptionLabel(w, model.people)).join('、')}
        {post.who.length > post.needs && post.needs > 0
          ? `（前 ${post.needs} 个做，后面的候补）`
          : ''}
      </p>
      <Disclosure summary={post.who.length === 0 ? '填上由谁担任' : '修改'} open={draft !== null}>
        <PostForm at={at} post={post} people={model.people} draft={draft} />
      </Disclosure>
    </ItemRow>
  )
}

export const PlaybooksSection: FC<{
  project: string
  model: ProjectPlaybooksModel
  now: number
}> = ({ project, model, now }) => {
  const { pages, posts, runs, problem } = model
  const at = { ref: project, version: model.version }
  const fresh = (
    <ButtonLink size="sm" href={sampleHref('one', project)} data-action="new-playbook">
      从样例新建
    </ButtonLink>
  )
  const none = pages !== null && pages.length === 0
  return (
    <Section
      title="做法"
      id="playbooks"
      data-section="playbooks"
      {...(none ? {} : { action: fresh })}
    >
      {problem === null ? null : (
        <div data-changed="">
          <Alert variant="danger" title={problem} />
        </div>
      )}
      {pages === null ? (
        <EmptyState kind="error" title="现在读不到知识库，不知道有哪些做法">
          请稍后刷新再看。已经在跑的不受影响。
        </EmptyState>
      ) : none ? (
        <EmptyState
          kind="empty"
          title="把一件常做的事写成一页，几个 bot 照着做。"
          action={fresh}
          data-empty="playbooks"
        />
      ) : (
        <ItemRows>
          {pages.map((p) => (
            <PageRow key={p.use.page} at={at} page={p} />
          ))}
        </ItemRows>
      )}
      {posts.length === 0 ? null : (
        <Section level={3} title="岗位" id="posts" data-section="posts">
          <ItemRows>
            {posts.map((p) => (
              <PostRow key={p.post} at={at} post={p} model={model} />
            ))}
          </ItemRows>
        </Section>
      )}
      {runs.length === 0 ? null : (
        <Section level={3} title="最近几次运行" data-section="runs">
          <RunRows runs={runs} now={now} />
        </Section>
      )}
    </Section>
  )
}
