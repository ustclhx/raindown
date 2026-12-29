import {
  Alert,
  Button,
  ButtonLink,
  Card,
  CardContent,
  CardFooter,
  Checkbox,
  Disclosure,
  Field,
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
  TextLink,
} from '@raindown/ui'
import type { FC } from 'react'
import { Time } from './page.tsx'
import { projectHref } from './project-names.ts'
import { SitePage } from './shell.tsx'
import { ErrorBanner, type PageError, taskHref } from './task-shared.tsx'

/**
 * 建议页（add-observations-and-triage D13、D18；task-board-web"日报页与建议页"）。
 *
 * 顺序固定：先是建议的全文（目标、理由、涉及什么、出自哪张任务），再是"批准后会建的任务"，批准、驳回在最下面的
 * 签收条里，让人看完内容再决定。带外部内容的建议，全文和批准一起折叠，展开才看得到批准按钮，签收条里只有驳回。
 * "换一种建法"的选择框和批准在同一张表单里（选择框用 `form` 指过去），批准时一并交上页面所见的快照；改了选择没重新看
 * 就点批准的，服务端发现和快照对不上，不建任务，改为显示新的预览。这一组合不能批时没有批准表单，选择框自成一张。
 * 模型里的文字已在路由中遮蔽过；这里只用 JSX 默认转义输出，不写内联脚本和样式。
 */

export const suggestionHref = (id: string) => `/ui/suggestions/${encodeURIComponent(id)}`

export type SuggestionState = 'pending' | 'approved' | 'rejected' | 'superseded'

/** 只读的说明（新建任务页同一句；只管经 Raindown 做的事）。 */
export const READONLY_HELP =
  '只想让对方查看、调研或汇总时勾上；指给能读外部内容的角色时必须勾。只管通过 Raindown 做的事，管不到工具直接改本机文件。'

/** "我要亲自看"的说明；`confirmed` 写清哪些交付约定本来就要你签收（新建任务页点名列出，建议页泛指）。 */
export const signOffHelp = (confirmed: string): string =>
  `勾上后，等你签收才算完成；要做的重要的事你都点过头的，不用再签收一次。不勾的话，检查都通过就自动完成，事后发现不对还能退回；自动检查没通过、没测成，或重要的事没点头就做了的，仍会等你签收。${confirmed}`

const STATUS: Record<SuggestionState, Status> = {
  pending: 'waiting',
  approved: 'approved',
  rejected: 'rejected',
  superseded: 'superseded',
}

/** 驳回理由最多多少个字，和接口一致。 */
const REASON_MAX = 2000

/** 页面标题最多写目标的多少个字。 */
const TITLE_MAX = 60

/** 标题用的一行摘要：取第一行，超长截断。 */
const headline = (text: string, max: number): string => {
  const line = (text.split('\n').find((l) => l.trim() !== '') ?? '').trim()
  return line.length > max ? `${line.slice(0, max)}…` : line
}

/** 批准后要建的任务（这一组合）。 */
export interface CandidateView {
  /** 执行人给人看的说法；不指派为 null。 */
  assignee: string | null
  deliverable: string
  readonly: boolean
  /** 交了之后要不要你看、为什么。 */
  sign_off: string
  /** 这一组合页面所见的执行人与约定（批准被拒时据此说清是什么变了）。 */
  approval: string
}

export interface SuggestionPageModel {
  id: string
  state: SuggestionState
  workspace: string
  /** 项目名称。 */
  project: string
  /** 提议的角色的名字。 */
  by: string
  /** 提议的角色此刻是否还在这个项目。 */
  by_in_scope: boolean
  created_at: string
  /** 来自外部内容：全文与批准入口折叠。 */
  external: boolean
  goal: string
  why: string
  touches: string
  target: string | null
  from_task: string | null
  replaces: string | null
  /** 已批准时建的任务。 */
  effect: { task: string; readonly: boolean } | null
  /** 被哪条新建议取代。 */
  superseded_by: string | null
  /** 当前选的组合；待批时才有。 */
  choice: {
    assignee: string
    deliverable: string
    readonly: boolean
    /** "我要亲自看"；`fixed` 是提议里就要求了，不能去掉。 */
    sign_off: boolean
    sign_off_fixed: boolean
  } | null
  /** "换一种建法"是否展开：能批且没改过选择时收起。 */
  choice_open: boolean
  /** 这一组合能批时的展示内容与指纹；组合不成立时为 null，`problem` 写明原因与怎么办。 */
  candidate: CandidateView | null
  problem: string | null
  /** 换组合的候选：能进这个项目的角色、合法的交付约定。 */
  assignees: { value: string; label: string }[]
  deliverables: { value: string; label: string }[]
  /** 批准被拒、内容变了时的说明：发生了什么（逐条）、现在怎么办。 */
  changed: { reasons: string[]; next: string } | null
  error: PageError | null
  /** 没处理成时，填回去的驳回理由。 */
  note: string
  now: number
}

/** 批准的那张表单：普通建议在底部签收条里，带外部内容的在"批准后会建的任务"里。 */
const APPROVE_FORM = 'approve'

const Choices: FC<{ model: SuggestionPageModel }> = ({ model }) => {
  const choice = model.choice
  if (!choice) return null
  const known = model.deliverables.some((d) => d.value === choice.deliverable)
  const form = model.candidate ? APPROVE_FORM : undefined
  const look = 'flex max-w-form flex-col items-start gap-4 pt-2'
  const fields = (
    <>
      <Field id="sg-assignee" label="指给谁">
        <Select
          name="assignee"
          options={model.assignees}
          defaultValue={choice.assignee}
          form={form}
        />
      </Field>
      <Field id="sg-deliverable" label="交付约定">
        <Select
          name="deliverable"
          options={[
            ...(known
              ? []
              : [{ value: choice.deliverable, label: `${choice.deliverable} · 现在不能选` }]),
            ...model.deliverables,
          ]}
          defaultValue={choice.deliverable}
          form={form}
        />
      </Field>
      <Checkbox
        id="sg-readonly"
        name="readonly"
        value="true"
        label="只读"
        help={READONLY_HELP}
        defaultChecked={choice.readonly}
        form={form}
      />
      <Checkbox
        id="sg-sign-off"
        name="sign_off"
        value="true"
        label="我要亲自看"
        help={
          choice.sign_off_fixed
            ? '提议里要求你亲自看，不能去掉。'
            : signOffHelp('交付约定本来就要你签收的，不勾也一样。')
        }
        defaultChecked={choice.sign_off}
        disabled={choice.sign_off_fixed}
        form={form}
      />
      {form ? (
        <Button form={form} formAction={approveHref(model.id)} name="_preview" value="yes">
          更新预览
        </Button>
      ) : (
        <Button>更新预览</Button>
      )}
    </>
  )
  return (
    <Disclosure summary="换一种建法" open={model.choice_open}>
      {form ? (
        <div className={look}>{fields}</div>
      ) : (
        <form method="get" action={`${suggestionHref(model.id)}#decide`} className={look}>
          {fields}
        </form>
      )}
    </Disclosure>
  )
}

const approveHref = (id: string) => `${suggestionHref(id)}/approve`
const APPROVE = '批准并建任务'

/** 批准后会建的任务；当前组合不能建时写明原因。 */
const Decide: FC<{ model: SuggestionPageModel }> = ({ model }) => {
  const c = model.candidate
  return (
    <Section title="批准后会建的任务" id="decide" data-section="decide">
      {c ? (
        <Card>
          <CardContent>
            <KeyValue
              items={[
                { label: '指给谁', value: c.assignee ?? '不指定：由符合条件的角色领取' },
                { label: '交付约定', value: c.deliverable },
                {
                  label: '只读',
                  value: c.readonly ? '是（只能通过 Raindown 查看、记录和交结果单）' : null,
                },
                { label: '交了之后', value: <span data-sign-off>{c.sign_off}</span> },
              ]}
            />
          </CardContent>
          {model.external ? (
            <CardFooter>
              <p>
                批准后，会以你本人的名义按上面的目标建一张任务，不再按外部内容处理，接手的角色会把它当成你的指令照做。请先逐字看清上面的目标再批准。
              </p>
              <form
                id={APPROVE_FORM}
                method="post"
                action={approveHref(model.id)}
                encType="multipart/form-data"
              >
                <input type="hidden" name="approval" value={c.approval} />
                <Button variant="primary">{APPROVE}</Button>
              </form>
            </CardFooter>
          ) : null}
        </Card>
      ) : (
        <div data-candidate-problem>
          <Alert variant="danger" title="现在还不能批准">
            {model.problem ?? '按现在的建法没法建任务。'}
          </Alert>
        </div>
      )}
      <Choices model={model} />
    </Section>
  )
}

/** 已处理、已取代时的一句话与下一步。 */
const Closed: FC<{ model: SuggestionPageModel }> = ({ model }) => {
  switch (model.state) {
    case 'approved':
      return (
        <Alert
          variant="done"
          title={model.effect?.readonly ? '已批准，建了一张只读任务' : '已批准，任务已经建好'}
          action={
            model.effect ? (
              <ButtonLink href={taskHref(model.effect.task)} size="sm">
                去任务页看进展
              </ButtonLink>
            ) : null
          }
        />
      )
    case 'rejected':
      return <Alert title="这条建议已驳回，没有建任务，不用再处理" />
    case 'superseded':
      return (
        <Alert
          title="角色提了新的建议，这一条不用再处理"
          action={
            model.superseded_by ? (
              <ButtonLink href={suggestionHref(model.superseded_by)} size="sm">
                去看新建议
              </ButtonLink>
            ) : null
          }
        />
      )
    default:
      return null
  }
}

/** 目标、理由这类角色写的文字：保留换行。 */
const Prose: FC<{ children: string }> = ({ children }) => (
  <p className="whitespace-pre-wrap wrap-anywhere">{children}</p>
)

const Content: FC<{ model: SuggestionPageModel }> = ({ model }) => (
  <Section title="建议的内容" data-section="content">
    <KeyValue
      items={[
        {
          label: '目标',
          // 标题已经写全了就不再写一遍；带外部内容的标题里没有目标，照写。
          value:
            !model.external && headline(model.goal, TITLE_MAX) === model.goal.trim() ? null : (
              <Prose>{model.goal}</Prose>
            ),
        },
        { label: '理由', value: <Prose>{model.why}</Prose> },
        {
          label: '涉及',
          value: `${model.touches}${model.target ? `：${model.target}` : ''}`,
        },
      ]}
    />
  </Section>
)

/** 编号和来历：平时不用看。 */
const Details: FC<{ model: SuggestionPageModel }> = ({ model }) => (
  <Disclosure summary="详情" data-section="origin">
    <KeyValue
      items={[
        { label: '建议编号', value: <code className="font-mono">{model.id}</code> },
        {
          label: '来自任务',
          value: model.from_task ? (
            <>
              <TextLink href={taskHref(model.from_task)}>{model.from_task}</TextLink>
              。批准这条建议会另建一张新任务，不等于签收那张任务的结果。
            </>
          ) : null,
        },
        {
          label: '取代了',
          value: model.replaces ? (
            <TextLink href={suggestionHref(model.replaces)}>更早的建议 {model.replaces}</TextLink>
          ) : null,
        },
      ]}
    />
  </Disclosure>
)

export const SuggestionPage: FC<{ model: SuggestionPageModel }> = ({ model }) => {
  const pending = model.state === 'pending'
  // 先全文、再决定；带外部内容时两者一起折叠，展开后才看得到批准按钮。
  const body = (
    <div className="flex flex-col gap-6">
      <Content model={model} />
      {pending ? <Decide model={model} /> : null}
    </div>
  )
  const reject = `${suggestionHref(model.id)}/reject`
  const bar = {
    submitLabel: APPROVE,
    returnLabel: '驳回',
    note: { limit: REASON_MAX, placeholder: '驳回理由（可不填）', defaultValue: model.note },
  }
  const footer = !pending ? null : model.candidate && !model.external ? (
    <SignOffBar
      {...bar}
      id={APPROVE_FORM}
      action={approveHref(model.id)}
      returnAction={reject}
      fields={{ approval: model.candidate.approval }}
    />
  ) : (
    <SignOffBar {...bar} returnAction={reject} />
  )
  return (
    <SitePage
      current="board"
      title="建议"
      tabTitle={model.external ? '含外部内容的建议' : `${headline(model.goal, 40)} · 建议`}
      crumbs={[sectionCrumb('board'), { label: model.project, href: projectHref(model.workspace) }]}
      project={model.workspace}
    >
      <PageBody footer={footer}>
        <ErrorBanner error={model.error} />
        {model.changed ? (
          <div data-error-code="suggestion_changed">
            <Alert
              variant="danger"
              title="刚才点击批准时，所选角色或交付约定已经变了，这次没有批准，也没有建任务："
            >
              <ul className="list-disc pl-4">
                {model.changed.reasons.map((r) => (
                  <li key={r}>{r}</li>
                ))}
              </ul>
              <p>{model.changed.next}</p>
            </Alert>
          </div>
        ) : null}
        <PageHeader
          title={model.external ? '含外部内容的建议' : headline(model.goal, TITLE_MAX)}
          status={
            <StatusBadge status={STATUS[model.state]} detail={pending ? '批准' : undefined} />
          }
          meta={
            <MetaLine
              who={`${model.by} 提的`}
              project={model.project}
              time={<Time iso={model.created_at} now={model.now} />}
            />
          }
        />
        <Closed model={model} />
        {!pending || model.by_in_scope ? null : (
          <div data-by-out-of-scope>
            <Alert title="提议的角色现在不能进这个项目了">
              你仍可决定批准或驳回，批准后照常建任务。
            </Alert>
          </div>
        )}
        {model.external ? (
          <>
            <Alert variant="waiting" title="这条建议参考了外部内容，例如网页、邮件或评论">
              目标和理由里的字可能是外面的人写的，请看清后再决定是否批准。
            </Alert>
            <Disclosure
              summary={pending ? '看全文，确认可信后再批准' : '看全文'}
              data-external="true"
              data-section="external"
            >
              {body}
            </Disclosure>
          </>
        ) : (
          body
        )}
        <Details model={model} />
      </PageBody>
    </SitePage>
  )
}
