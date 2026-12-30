import { FLOW_SEATS_MAX, scheduleText } from '@raindown/core'
import {
  Alert,
  Button,
  ButtonLink,
  Disclosure,
  DraftScope,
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
import { runBadge, runHref } from './flow-words.ts'
import { reminderHref } from './inbox-views.tsx'
import { newTaskHref } from './knowledge-pages.ts'
import { AbsoluteTime, kbEntryHref } from './page.tsx'
import { sampleHref } from './playbook-samples.ts'
import { lacksForEntry, type PlaybookUse } from './playbook-use.ts'
import { Lacks, playbookAnchor, postAnchor, statusOfUse, switchWords } from './playbook-views.tsx'
import { projectHref } from './project-names.ts'
import {
  POSTS_FORM,
  type PostDraft,
  type ProjectPlaybook,
  type ProjectPlaybooksModel,
  type ProjectPost,
  placeField,
  type StrayPlaybook,
  wasField,
  wasText,
} from './project-playbooks.ts'
import { RunRows } from './run-views.tsx'
import { roleOptionLabel } from './task-parts.tsx'

/** 项目页的“做法”一节（add-playbook-flows F3、F5、F6）：每页能不能开始、上次怎样，岗位和开关在这里改。 */

const SwitchForm: FC<{
  at: { ref: string; version: string }
  use: Pick<PlaybookUse, 'page'> & { plan?: string | null }
  what: 'auto' | 'entry'
  to: 'on' | 'off'
  label: string
}> = ({ at, use, what, to, label }) => (
  <form
    method="post"
    action={`${projectHref(at.ref)}/playbooks/switch`}
    data-switch={`${use.page}/${what}/${to}`}
  >
    <input type="hidden" name="version" value={at.version} />
    <input type="hidden" name="page" value={use.page} />
    <input type="hidden" name="what" value={what} />
    <input type="hidden" name="to" value={to} />
    {to === 'on' ? <input type="hidden" name="plan" value={use.plan ?? ''} /> : null}
    <Button size="sm">{label}</Button>
  </form>
)

const OffForms: FC<{
  at: { ref: string; version: string }
  page: string
  open: PlaybookUse['leftover']
}> = ({ at, page, open }) =>
  open.map((what) => (
    <SwitchForm
      key={what}
      at={at}
      use={{ page }}
      what={what}
      to="off"
      label={what === 'auto' ? '关掉自己开始' : '不让总入口用'}
    />
  ))

const LastRun: FC<{ last: ProjectPlaybook['last'] }> = ({ last }) =>
  last === null ? null : (
    <p data-last={last.run_id}>
      上次{' '}
      <TextLink href={runHref(last.run_id)}>
        <AbsoluteTime iso={last.started_at} />
      </TextLink>
      {last.at === null ? '' : `，做到“${last.at}”`}
    </p>
  )

/** 上次、下次、没登记上；没打开自己开始的只写上次。 */
const When: FC<{ page: ProjectPlaybook }> = ({ page: { use, last, reminder } }) => {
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
          上次 <AbsoluteTime iso={planned.planned} /> 没开成：{planned.why}
          {reminder === null ? null : (
            <>
              {' '}
              <TextLink href={reminderHref(reminder)}>看提醒</TextLink>
            </>
          )}
        </p>
      ) : planned?.state === 'unknown' ? (
        <p data-unconfirmed="">
          上次 <AbsoluteTime iso={planned.planned} /> 开没开，现在无法确认。看看下面最近几次运行。
        </p>
      ) : planned?.state === 'started' && planned.run_id !== last?.run_id ? (
        <p data-started={planned.run_id}>
          上次自己开始{' '}
          <TextLink href={runHref(planned.run_id)}>
            <AbsoluteTime iso={planned.planned} />
          </TextLink>
        </p>
      ) : null}
      <LastRun last={last} />
      {state?.next ? (
        <p data-next="">
          下次 <AbsoluteTime iso={state.next} />
        </p>
      ) : null}
    </>
  )
}

const statusOf = ({ use, last }: ProjectPlaybook): Status[] => {
  const planned = use.state?.last?.state
  return [
    statusOfUse(use),
    ...(planned === 'missed'
      ? (['not_opened'] as const)
      : planned === 'unknown'
        ? (['unconfirmed'] as const)
        : last === null || last.verdict === null
          ? []
          : [runBadge(last)]),
  ]
}

const PageRow: FC<{ at: { ref: string; version: string }; page: ProjectPlaybook }> = ({
  at,
  page,
}) => {
  const { use, title } = page
  const ready = use.missing.length === 0
  const entryLacks = lacksForEntry(use)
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
        <Lacks list={use.entry === null ? use.missing : entryLacks} project={null} />
        {use.notes.map((n) => (
          <p key={n}>{n}</p>
        ))}
        <When page={page} />
        {use.leftover.includes('auto') && !use.state?.unregistered ? (
          <p className="text-destructive">不会自己开始：这一页现在没写什么时候开始</p>
        ) : null}
        {ready && use.every !== null && use.auto !== 'on' ? (
          <p data-before-auto="">
            打开后{scheduleText(use.every)} 自己开始
            {use.copies > 1 ? `，每次建 ${use.copies} 份任务` : ''}。
          </p>
        ) : null}
        <div className="flex flex-wrap gap-x-2 gap-y-3 pt-2 empty:hidden">
          {use.missing.length > 0 ? null : (
            <ButtonLink size="sm" href={newTaskHref(use.page, at.ref)}>
              {use.opens === 'run' ? '现在开一次' : '按这页新建任务'}
            </ButtonLink>
          )}
          {use.auto === 'on' ? (
            <SwitchForm at={at} use={use} what="auto" to="off" label="关掉自己开始" />
          ) : use.auto !== null && ready && use.plan !== null ? (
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
          ) : use.entry !== null && entryLacks.length === 0 && use.plan !== null ? (
            <SwitchForm at={at} use={use} what="entry" to="on" label="让总入口能用" />
          ) : null}
          <OffForms at={at} page={use.page} open={use.leftover} />
        </div>
      </div>
    </ItemRow>
  )
}

const StrayRow: FC<{ at: { ref: string; version: string }; stray: StrayPlaybook }> = ({
  at,
  stray: { page, open, why, href, last },
}) => (
  <ItemRow
    id={playbookAnchor(page)}
    data-stray={page}
    {...(href === null ? {} : { href })}
    title={page}
    status={<StatusBadge status="unusable" />}
    problem={`${open.includes('auto') ? '没登记上，不会自己开始' : '总入口用不了'}：${why}`}
  >
    <div className="flex flex-col gap-1">
      <LastRun last={last} />
      <div className="flex flex-wrap gap-x-2 gap-y-3 pt-2">
        <OffForms at={at} page={page} open={open} />
      </div>
    </div>
  </ItemRow>
)

const PostFields: FC<{
  post: ProjectPost
  people: ProjectPlaybooksModel['people']
  draft: PostDraft | null
}> = ({ post, people, draft }) => {
  const saved = post.who.map((w) => w.id)
  const picked = draft?.who ?? saved
  const places = Math.min(FLOW_SEATS_MAX, Math.max(post.needs, saved.length, picked.length) + 1)
  const need = Math.max(1, post.needs)
  return (
    <div className="flex max-w-form flex-col gap-3" data-form={postAnchor(post.post)}>
      <input type="hidden" name={wasField(post.post)} value={wasText(saved)} data-was="" />
      {draft?.message ? <Alert variant="danger" title={draft.message} /> : null}
      {Array.from({ length: places }, (_, i) => {
        const now = picked[i] ?? ''
        const gone = now !== '' && !people.some((p) => p.id === now)
        return (
          <Field
            key={i}
            id={`${postAnchor(post.post)}-${i + 1}`}
            label={i < need ? `第 ${i + 1} 个` : '候补'}
            error={gone ? `${now} 进不了这个项目了，请换一个` : undefined}
          >
            <Select
              name={placeField(post.post, i)}
              defaultValue={now}
              options={[
                { value: '', label: '不选' },
                // 还选着它，别的岗位才能照样保存。
                ...(gone ? [{ value: now, label: now }] : []),
                ...people.map((p) => ({ value: p.id, label: roleOptionLabel(p, people) })),
              ]}
            />
          </Field>
        )
      })}
    </div>
  )
}

const PostRow: FC<{
  post: ProjectPost
  model: ProjectPlaybooksModel
}> = ({ post, model }) => {
  const draft = model.drafts.find((d) => d.post === post.post) ?? null
  const short = post.who.length < post.needs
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
      <Disclosure
        summary={post.who.length === 0 ? '填上由谁担任' : '修改'}
        open={draft !== null || short}
      >
        <PostFields post={post} people={model.people} draft={draft} />
      </Disclosure>
    </ItemRow>
  )
}

export const PlaybooksSection: FC<{
  project: string
  model: ProjectPlaybooksModel
  now: number
}> = ({ project, model, now }) => {
  const { pages, strays, posts, runs, problem } = model
  // 岗位刚被去掉的，选好的和没保存的原因还写着。
  const lost = model.drafts.filter((d) => !posts.some((p) => p.post === d.post))
  const at = { ref: project, version: model.version }
  const fresh = (
    <ButtonLink size="sm" href={sampleHref('one', project)} data-action="new-playbook">
      从样例新建
    </ButtonLink>
  )
  const none = pages !== null && pages.length + strays.length === 0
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
      {model.retired.map((r) => (
        <div key={r.message} data-retired-flows="">
          <Alert variant="waiting" title={r.message}>
            {r.hint}。
          </Alert>
        </div>
      ))}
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
      ) : null}
      {(pages?.length ?? 0) + strays.length === 0 ? null : (
        <ItemRows>
          {pages?.map((p) => (
            <PageRow key={p.use.page} at={at} page={p} />
          ))}
          {strays.map((s) => (
            <StrayRow key={s.page} at={at} stray={s} />
          ))}
        </ItemRows>
      )}
      {posts.length + lost.length === 0 ? null : (
        <Section level={3} title="岗位" id="posts" data-section="posts">
          <DraftScope within={`${projectHref(project)}/playbooks`} />
          {model.unsaved === null ? null : (
            <div data-unsaved="">
              <Alert variant="danger" title={model.unsaved} />
            </div>
          )}
          {lost.map((d) => (
            <div key={d.post} data-lost={d.post}>
              <Alert variant="danger" title={d.message ?? `${d.post} 岗位没有保存`}>
                {d.post} 岗位刚才选的是：
                {d.who
                  .filter((id) => id !== '')
                  .map((id) => model.people.find((p) => p.id === id)?.name ?? id)
                  .join('、') || '不选'}
              </Alert>
            </div>
          ))}
          {posts.length === 0 ? null : (
            <form
              method="post"
              action={`${projectHref(project)}/playbooks/post#posts`}
              className="flex flex-col gap-3"
              data-keep={POSTS_FORM}
            >
              <input type="hidden" name="version" value={model.version} />
              <ItemRows>
                {posts.map((p) => (
                  <PostRow key={p.post} post={p} model={model} />
                ))}
              </ItemRows>
              <Button className="self-start">保存岗位</Button>
            </form>
          )}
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
