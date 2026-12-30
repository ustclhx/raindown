import { dateWords, type PlaybookImpact } from '@raindown/core'
import {
  Card,
  CardContent,
  CardHeader,
  FlowCanvas,
  ItemRow,
  ItemRows,
  KeyValue,
  MetaLine,
  Section,
  type Status,
  StatusBadge,
  TextLink,
} from '@raindown/ui'
import type { FC, ReactNode } from 'react'
import { stepAnchor } from './canvas-model.ts'
import type { PlaybookNorm, PlaybookView } from './knowledge-pages.ts'
import { kbEntryHref } from './page.tsx'
import type { PlaybookFlow, PlaybookStep } from './playbook-steps.ts'
import type { Lack, PlaybookUse } from './playbook-use.ts'
import { type ProjectNames, projectHref } from './project-names.ts'
import { mutedNote } from './task-parts.tsx'

/** 做法页写什么（add-playbook-pages P1、add-playbook-flows F11）：知识页和编辑时的预览用同一份。 */

/** 规范多久生效、管哪个项目。`only` 已经是项目的名字。 */
const normMore = (n: PlaybookNorm) => [
  ...(n.from === null ? [] : [`${dateWords(n.from)}起要守`]),
  ...(n.only === null ? [] : [`只在项目“${n.only}”里`]),
]
const giveLine = (g: PlaybookView['gives'][number]) =>
  `${g.label}：${g.how}${g.required ? '，必填' : '，可不填'}`
const PageName: FC<{ page: { id: string; title: string | null } }> = ({ page }) =>
  page.title === null ? (
    <span className="font-mono">{page.id}</span>
  ) : (
    <TextLink href={kbEntryHref(page.id)}>{page.title}</TextLink>
  )

// ---------- 开出来是一次运行 ----------

const Part: FC<{ label: string; children: ReactNode }> = ({ label, children }) => (
  <div className="flex min-w-0 flex-col gap-0.5">
    <dt className={mutedNote}>{label}</dt>
    <dd className="flex min-w-0 flex-col gap-1 wrap-anywhere">{children}</dd>
  </div>
)

const StepCard: FC<{ step: PlaybookStep; n: number }> = ({ step, n }) => (
  <Card id={stepAnchor(step.id)}>
    <CardHeader level={3} title={`第 ${n} 步 · ${step.title}`} />
    <CardContent>
      <dl className="flex flex-col gap-3" data-step={step.id}>
        <Part label="谁来做">
          <span>{step.who}</span>
          {step.rules.map((r) => (
            <span key={r}>{r}</span>
          ))}
        </Part>
        <Part label="要交什么">
          {step.gives.map((g) => (
            <span key={g.label}>{giveLine(g)}</span>
          ))}
        </Part>
        {step.reads.length === 0 ? null : (
          <Part label="必读">
            {step.reads.map((r) => (
              <span key={r.id}>
                <PageName page={r} />
              </span>
            ))}
          </Part>
        )}
        <Part label="要守的规范">
          {step.norms.length === 0 ? <span>没有</span> : null}
          {step.norms.map((n) => (
            <span key={n.id} data-norm={n.id}>
              <TextLink href={kbEntryHref(n.id)}>{n.title}</TextLink>
              {normMore(n).length === 0 ? null : `（${normMore(n).join('，')}）`}
              {n.reviewer === null ? null : (
                <span className="block text-destructive">
                  这条规范设为由 {n.reviewer}{' '}
                  核，分几步的做法不支持。点进去改它的“适用哪几类活”或“怎么核”，才能开始。
                </span>
              )}
            </span>
          ))}
        </Part>
      </dl>
    </CardContent>
  </Card>
)

/** 流程图和怎么开始、怎么走完；比正文宽，由页面放在正文外面。 */
export const FlowPicture: FC<{ flow: PlaybookFlow; showPages?: boolean; toggle?: boolean }> = ({
  flow,
  showPages = true,
  toggle = false,
}) => (
  <Section title="怎么走" id="canvas" data-section="canvas">
    <FlowCanvas model={flow.canvas} pages={showPages} toggle={toggle} />
    {flow.lines.map((line) => (
      <p key={line}>{line}</p>
    ))}
  </Section>
)

const FlowSteps: FC<{ flow: PlaybookFlow; words: number | null }> = ({ flow, words }) => (
  <Section title="每一步" data-section="steps">
    <Words words={words} reads={flow.steps.some((s) => s.reads.length > 0)} />
    <div className="grid grid-cols-1 items-start gap-4 sm:grid-cols-2">
      {flow.steps.map((s, i) => (
        <StepCard key={s.id} step={s} n={i + 1} />
      ))}
      {flow.confirm === null ? null : (
        <Card id={stepAnchor('confirm')}>
          <CardHeader level={3} title={`第 ${flow.steps.length + 1} 步 · 你来看`} />
          <CardContent>看“{flow.confirm}”，可以就走完，不行就写一句退回去改。</CardContent>
        </Card>
      )}
    </div>
  </Section>
)
const Words: FC<{ words: number | null; reads: boolean }> = ({ words, reads }) =>
  words === null ? null : (
    <p data-words={words}>
      这一页{reads ? '连同必读页' : ''}共 {words.toLocaleString('en-US')} 字，bot 开工前要读完。
    </p>
  )

// ---------- 一页做法 ----------

/** 用平常的话写交什么、必读哪几页、怎么核、适用哪几条规范；会开成运行的，图在 `FlowPicture`。 */
export const Playbook: FC<{ book: PlaybookView }> = ({ book }) =>
  book.flow !== null ? (
    <FlowSteps flow={book.flow} words={book.words} />
  ) : (
    <>
      {book.gives.length > 0 ? (
        <Section title="要交什么" data-section="gives">
          <KeyValue
            items={book.gives.map((g) => ({
              label: g.label,
              value: `${g.how}${g.required ? '，必填' : '，可不填'}`,
            }))}
          />
        </Section>
      ) : null}
      {book.reads.length > 0 ? (
        <Section title="必读" count={book.reads.length} data-section="reads">
          <Words words={book.words} reads />
          <ItemRows>
            {book.reads.map((r) => (
              <ItemRow
                key={r.id}
                {...(r.title === null ? {} : { href: kbEntryHref(r.id) })}
                title={r.title ?? <span className="font-mono">{r.id}</span>}
              />
            ))}
          </ItemRows>
        </Section>
      ) : null}
      {book.checks.length > 0 ? (
        <Section title="怎么核" data-section="playbook-checks">
          {book.checks.map((line) => (
            <p key={line}>{line}</p>
          ))}
        </Section>
      ) : null}
      {book.norms.length > 0 ? (
        <Section title="要守的规范" count={book.norms.length} data-section="playbook-norms">
          <ItemRows>
            {book.norms.map((n) => (
              <ItemRow
                key={n.id}
                href={kbEntryHref(n.id)}
                title={n.title}
                meta={normMore(n).length === 0 ? null : <MetaLine more={normMore(n)} />}
              />
            ))}
          </ItemRows>
        </Section>
      ) : null}
    </>
  )

// ---------- 各项目能不能用、开没开 ----------

const AGAIN = '这一页删了又重建过，要重新打开'
/** 打开了什么，一句一条；没打开的也写。 */
export const switchWords = (use: Pick<PlaybookUse, 'auto' | 'entry' | 'state'>): string[] => [
  ...(use.auto === null
    ? []
    : [
        {
          on: use.state?.unregistered ? '打开了自己开始，还没登记上' : '会自己开始',
          off: '没有打开自己开始',
          again: `不会自己开始：${AGAIN}`,
        }[use.auto],
      ]),
  ...(use.entry === null
    ? []
    : [{ on: '总入口能用', off: '总入口不能用', again: `总入口不能用：${AGAIN}` }[use.entry]]),
]
export const playbookAnchor = (page: string) => `playbook-${page}`
export const postAnchor = (post: string) => `post-${post}`
export const statusOfUse = (use: Pick<PlaybookUse, 'broken' | 'missing'>): Status =>
  use.broken ? 'unusable' : use.missing.length > 0 ? 'not_ready' : 'ready'

/**
 * 还缺什么，一样一句，后面是去补的地方；`project` 为 null 时就在本页。`external` 另开一页，写了一半的表单还在。
 */
export const Lacks: FC<{ list: readonly Lack[]; project: string | null; external?: boolean }> = ({
  list,
  project,
  external = false,
}) =>
  list.map(({ text, post, empty }) => (
    <p key={text}>
      {text}
      {post === null ? null : (
        <>
          {' '}
          <TextLink
            href={`${project === null ? '' : projectHref(project)}#${postAnchor(post)}`}
            external={external}
          >
            {empty ? '去填' : '去改'}
          </TextLink>
        </>
      )}
    </p>
  ))

export const PlaybookUses: FC<{ uses: PlaybookUse[]; projects: ProjectNames }> = ({
  uses,
  projects,
}) =>
  uses.length === 0 ? null : (
    <Section title="在哪些项目能用" count={uses.length} data-section="playbook-uses">
      <ItemRows>
        {uses.map((u) => (
          <ItemRow
            key={u.workspace}
            data-use={u.workspace}
            href={`${projectHref(u.workspace)}#${playbookAnchor(u.page)}`}
            title={projects.of(u.workspace)}
            status={<StatusBadge status={statusOfUse(u)} />}
            meta={<MetaLine more={switchWords(u)} />}
          >
            <Lacks list={u.missing} project={u.workspace} />
          </ItemRow>
        ))}
      </ItemRows>
    </Section>
  )

// ---------- 改一页会影响哪里 ----------

const USE_TEXT = {
  auto: '会自己开始',
  entry: '总入口能用',
  default: '总入口派出的活默认按它做',
} as const satisfies Record<PlaybookImpact['projects'][number]['uses'][number], string>

const Problems: FC<{ list: readonly string[]; lead: string }> = ({ list, lead }) =>
  list.map((p) => (
    <p key={p} className="text-destructive">
      {lead}：{p}
    </p>
  ))

/** 写在保存、批准、退回的那个页面上；`seen` 跟着表单交回去。 */
export const Impact: FC<{ impact: PlaybookImpact; projects: ProjectNames; title?: string }> = ({
  impact,
  projects,
  title = '改了会影响这些地方',
}) => {
  const { before, after } = impact.every
  const when =
    before === after
      ? after === null
        ? null
        : `${after} 自己开始，没有变。`
      : `什么时候开始：原来${before ?? '不自己开始'}，改完${after ?? '不自己开始'}。`
  return (
    <Section title={title} id="impact" data-section="impact">
      {when === null ? null : <p>{when}</p>}
      {impact.changes.length === 0 ? null : (
        <ul className="flex list-disc flex-col gap-1 pl-6" data-changes="">
          {impact.changes.map((c) => (
            <li key={c} className="wrap-anywhere">
              {c}
            </li>
          ))}
        </ul>
      )}
      <ItemRows>
        {impact.projects.map((p) => (
          <ItemRow
            key={p.workspace}
            data-impact={p.workspace}
            title={`项目“${projects.of(p.workspace)}”`}
            meta={<MetaLine more={p.uses.map((u) => USE_TEXT[u])} />}
          >
            {p.people.map(({ post, who }) => (
              <p key={post}>
                {post} 岗位：{who.length === 0 ? '还没有人' : who.map((w) => w.name).join('、')}
              </p>
            ))}
            <Problems list={p.problems} lead="改完用不了" />
          </ItemRow>
        ))}
        {impact.rules.map((r) => (
          <ItemRow
            key={`${r.role.id}/${r.rule}`}
            data-impact-rule={r.rule}
            title={`${r.role.name} 的自动化规则 ${r.rule}`}
            meta={<MetaLine more={['建的任务按它做']} />}
          >
            <p>什么时候：{projects.inText(r.when)}</p>
            <p>满足什么：{projects.inText(r.condition)}</p>
            {r.workspaces.length === 0 ? null : (
              <p>在哪个项目：{r.workspaces.map((w) => projects.of(w)).join('、')}</p>
            )}
            <Problems list={r.problems.map((p) => projects.inText(p))} lead="改完执行不了" />
          </ItemRow>
        ))}
      </ItemRows>
    </Section>
  )
}
