import type { PrincipalKind, ShowRoleTrialData } from '@raindown/core'
import {
  Alert,
  Button,
  ButtonLink,
  CopyBlock,
  cn,
  Disclosure,
  Field,
  Input,
  KeyValue,
  PageBody,
  PageHeader,
  RadioGroup,
  Section,
  StatusBadge,
  sectionCrumb,
  TextLink,
} from '@raindown/ui'
import type { FC, ReactNode } from 'react'
import type { ConnectProblem, ConnectRequestView } from '../connect/types.ts'
import {
  CODE_HREF,
  CONNECT_HREF,
  CreateForm,
  connectHref,
  ENDED_TEXT,
  MANUAL_HREF,
  type PendingItem,
  PendingRequests,
  requestHref,
  timeLeft,
} from './connect-parts.tsx'
import type { ProjectNames } from './project-names.ts'
import {
  CapabilityChoices,
  type FieldProblems,
  ProjectChoices,
  ReadsExternalChoice,
  roleHref,
  STEP_TEXT,
  trialEnded,
} from './role-views.tsx'
import { Document, SitePage } from './shell.tsx'
import { ErrorBanner, type PageError } from './task-shared.tsx'

/**
 * 接入 bot 的页面（add-bot-connect 第 6 块，D5、D6、D8、D17）：一段话、批准、核对码、试一试、出错说明。
 *
 * 不用脚本也能走完。bot 自己报的名字一律标明是它自称的；页面上没有任何令牌。
 */

const list = cn('flex list-disc flex-col gap-1 pl-4 wrap-anywhere')
const crumbs = [sectionCrumb('roles')]
const connectCrumbs = [...crumbs, { label: '接入 bot', href: CONNECT_HREF }]

/**
 * 过一会儿自己跳转或重新打开，不用脚本。React 会把它放进文档头。
 * `url` 不写就是重新打开这一页。
 */
const Refresh: FC<{ seconds: number; url?: string }> = ({ seconds, url }) => (
  <meta httpEquiv="refresh" content={url === undefined ? `${seconds}` : `${seconds};url=${url}`} />
)

/** 等 bot 那边动静时，隔几秒重新打开一次。 */
const WAIT_SECONDS = 8

/** 从别的网站点进来，第一跳不带登录状态：在站内再打开一次就带上了。这一页不含任何内容。 */
export const AgainPage: FC<{ href: string }> = ({ href }) => (
  <Document title="正在打开">
    <main className="flex min-h-dvh items-center justify-center px-4 py-12">
      <Refresh seconds={0} url={href} />
      <div className="flex flex-col items-center gap-3">
        <h1 className="text-title font-semibold">正在打开</h1>
        <ButtonLink href={href}>没有自动打开，点这里</ButtonLink>
      </div>
    </main>
  </Document>
)

// ---------- 生成一段话 ----------

/** 走不通时的两条出路。 */
const OtherWays: FC = () => (
  <Section title="接不上时" data-section="other-ways">
    <ul className={cn(list, 'text-body')}>
      <li>
        bot 打不开网页，但给了你一个核对码：
        <TextLink href={CODE_HREF}>输入核对码</TextLink>
      </li>
      <li>
        bot 说它加不了、登录不了：自己填到它的设置里，
        <TextLink href={MANUAL_HREF}>查看填写内容</TextLink>
      </li>
    </ul>
  </Section>
)

export const ConnectPage: FC<{
  pending: PendingItem[]
  error: PageError | null
  now: number
}> = ({ pending, error, now }) => (
  <SitePage current="roles" title="接入 bot" crumbs={crumbs}>
    <PageBody width="form">
      <ErrorBanner error={error} />
      <PageHeader title="接入 bot" />
      <PendingRequests items={pending} now={now} />
      <div className="flex flex-col items-start gap-4 text-body">
        <p>生成一段话发给你的 bot，它会照着申请接入，等你批准。</p>
        <CreateForm label="生成一段话" primary />
        <ul className={cn(list, 'text-muted-foreground')}>
          <li>一段话只能接一个 bot，30 分钟内有效。</li>
          <li>你批准之前，它什么都看不到。</li>
          <li>只能接这台电脑上的 bot，别处的暂时接不了。</li>
        </ul>
      </div>
      <OtherWays />
    </PageBody>
  </SitePage>
)

// ---------- 那段话、等待、试一试 ----------

/** 这段话现在走到哪一步。 */
export type AddressStage =
  | { kind: 'waiting'; message: string; expires_at: string }
  | { kind: 'closed' }
  /** 刚批准，等 bot 连上来。 */
  | { kind: 'approved' }
  /** 接过，但现在没有连着的，也没有在等的：断开了，或者批准后它没来。 */
  | { kind: 'disconnected' }
  | { kind: 'ended'; reason: 'reused' | 'expired' }
  | {
      kind: 'trying'
      trial: ShowRoleTrialData | null
      /** 没动静时再发给 bot 的一句话；已经做完时为 null。 */
      prompt: string | null
      /** 重跑表单的一次性随机值。 */
      once: string
      /** 刚连上不久：页面自己更新。 */
      fresh: boolean
    }

export interface AddressModel {
  code: string
  /** 接到哪个角色；还没定的为 null。 */
  role: { id: string; name: string } | null
  stage: AddressStage
  pending: PendingItem[]
  now: number
}

const Steps: FC<{ trial: ShowRoleTrialData }> = ({ trial }) => {
  const ended = trialEnded(trial)
  return (
    <ol
      className="flex flex-col gap-2 rounded-card bg-card p-4 text-body shadow-card"
      data-trial-run={trial.run_id}
    >
      {(Object.keys(STEP_TEXT) as (keyof ShowRoleTrialData['steps'])[]).map((k) => (
        <li
          key={k}
          data-step={k}
          data-passed={trial.steps[k].passed ? 'true' : 'false'}
          className="flex flex-wrap items-center gap-x-3 gap-y-1"
        >
          <StatusBadge
            status={trial.steps[k].passed ? 'passed' : ended ? 'not_passed' : 'pending'}
          />
          {STEP_TEXT[k]}
        </li>
      ))}
    </ol>
  )
}

const Trying: FC<{
  role: { id: string; name: string }
  stage: Extract<AddressStage, { kind: 'trying' }>
}> = ({ role, stage: { trial, prompt, once } }) => {
  const rerun = (
    <form
      method="post"
      action={`/ui/roles/${encodeURIComponent(role.id)}/trials`}
      data-form="trial"
    >
      <input type="hidden" name="_once" value={once} />
      <Button>重跑一次</Button>
    </form>
  )
  if (trial?.passed)
    return (
      <>
        <PageHeader title="接好了，可以派任务了" />
        <Steps trial={trial} />
        <div className="flex flex-wrap gap-2">
          <ButtonLink variant="primary" href="/ui/tasks/new">
            新建任务
          </ButtonLink>
          <ButtonLink href={roleHref(role.id)}>打开“{role.name}”</ButtonLink>
        </div>
        <Section title="有任务时要不要通知它" data-section="notify">
          <p className="text-body text-muted-foreground">
            不设也能用，它下次来的时候会自己查有没有任务。想让它马上知道，就填上它收通知的地址。
          </p>
          <ButtonLink className="w-fit" href={`${roleHref(role.id)}#wake`}>
            设置通知
          </ButtonLink>
        </Section>
      </>
    )
  const ended = trial !== null && trialEnded(trial)
  return (
    <>
      <PageHeader
        title={ended ? '接上了，但没有全部通过' : '接上了，正在试一试'}
        meta={
          <p className="text-body text-muted-foreground">
            {ended
              ? '标着“没通过”的步骤它没做成。点“重跑一次”，再把新出现的话发给它。'
              : `“${role.name}”正在做一张练习任务，四步都通过才算接好。不会动你真正的任务。`}
          </p>
        }
      />
      {trial ? (
        <Steps trial={trial} />
      ) : (
        <Alert variant="waiting" title="试一试的结果没有读出来。">
          刷新再看；还是没有，就重跑一次。
        </Alert>
      )}
      {prompt ? (
        <CopyBlock title="没动静，或者刚重跑过，就把这句话发给它：" copy="复制这句话" data-nudge="">
          {prompt}
        </CopyBlock>
      ) : null}
      {rerun}
    </>
  )
}

const TAB_TITLE: Record<AddressStage['kind'], string> = {
  waiting: '发给 bot 的话',
  closed: '这段话不能用了',
  approved: '等它连上来',
  disconnected: '没有连上',
  ended: '已断开',
  trying: '试一试',
}

/** 等它动静的几种：页面隔几秒自己更新。 */
const updating = (stage: AddressStage) =>
  stage.kind === 'waiting' ||
  stage.kind === 'approved' ||
  (stage.kind === 'trying' && stage.fresh && !(stage.trial && trialEnded(stage.trial)))

export const AddressPage: FC<{ model: AddressModel }> = ({ model }) => {
  const { stage, role, code, now } = model
  const body = (() => {
    switch (stage.kind) {
      case 'waiting':
        return (
          <>
            <PageHeader
              title={role ? `把这段话发给要接“${role.name}”的 bot` : '把这段话发给你的 bot'}
              meta={
                <p className="text-body text-muted-foreground" data-expires={stage.expires_at}>
                  只能接一个 bot，{timeLeft(stage.expires_at, now)}。你批准之前，它什么都看不到。
                </p>
              }
            />
            <CopyBlock primary copy="复制这段话" data-connect-message="">
              {stage.message}
            </CopyBlock>
            <p className="text-body">
              发出去以后等它来申请，批准页会自己打开；没打开，这里也会出现入口。
            </p>
            <CreateForm label="重新生成一段" replaces={code} />
            <OtherWays />
          </>
        )
      case 'closed':
        return (
          <>
            <PageHeader
              title="这段话不能用了"
              meta={
                <p className="text-body text-muted-foreground">重新生成一段，发给 bot 就行。</p>
              }
            />
            <CreateForm label="重新生成一段" role={role?.id ?? null} primary />
          </>
        )
      case 'approved':
        return (
          <>
            <PageHeader
              title="已批准，等它连上来"
              meta={
                <p className="text-body text-muted-foreground">
                  它连上以后，这里会显示试一试的结果。等了几分钟还没有，就让 bot 再登录一次。
                </p>
              }
            />
            {role ? (
              <p className="text-body">
                不想接了，或者要重新接入：
                <TextLink href={roleHref(role.id)}>打开“{role.name}”</TextLink>
              </p>
            ) : null}
          </>
        )
      case 'disconnected':
        return (
          <>
            <PageHeader
              title="现在没有连上"
              meta={
                <p className="text-body text-muted-foreground">
                  连接断开了，或者批准以后它没有及时来连。要用它，就重新接入。
                </p>
              }
            />
            <CreateForm label="重新接入" role={role?.id ?? null} primary />
          </>
        )
      case 'ended':
        return (
          <>
            <PageHeader
              title="已断开"
              meta={<p className="text-body">{ENDED_TEXT[stage.reason]}</p>}
            />
            <CreateForm label="重新接入" role={role?.id ?? null} primary />
          </>
        )
      case 'trying':
        return role ? <Trying role={role} stage={stage} /> : null
    }
  })()
  return (
    <SitePage current="roles" title={TAB_TITLE[stage.kind]} crumbs={connectCrumbs}>
      {updating(stage) ? <Refresh seconds={WAIT_SECONDS} /> : null}
      <PageBody width="form">
        <PendingRequests items={model.pending} now={now} />
        <div className="flex min-w-0 flex-col gap-6" data-connect-stage={stage.kind}>
          {body}
        </div>
      </PageBody>
    </SitePage>
  )
}

// ---------- 核对码 ----------

export const CodePage: FC<{ error: ReactNode }> = ({ error }) => (
  <SitePage current="roles" title="输入核对码" crumbs={connectCrumbs}>
    <PageBody width="form">
      <PageHeader
        title="输入核对码"
        meta={
          <p className="text-body text-muted-foreground">
            只输入你自己的 bot 刚刚给你的核对码。别人发来的不要输，输了等于让他的 bot 来申请。
          </p>
        }
      />
      <form
        method="post"
        action={CODE_HREF}
        className="flex flex-col items-start gap-4"
        data-form="connect-code"
      >
        <Field
          id="user-code"
          label="核对码"
          help="六个字母，大小写都行，短横线可以不输。"
          error={error}
          required
        >
          <Input name="user_code" autoComplete="off" maxLength={16} mono />
        </Field>
        <Button variant="primary">下一步</Button>
      </form>
    </PageBody>
  </SitePage>
)

// ---------- 批准 ----------

export interface ApproveValues {
  name: string
  workspaces: string[]
  can: string[]
  principal_kind: string
  reads_external: boolean
}

export interface RequestModel {
  request: ConnectRequestView
  /**
   * 接到已有的角色：它叫什么，批准之后怎样。`relogin` 这个地址上现在的连接会断开，`switch` 别的连接照常、
   * 多一个，`again` 现在一个都没连着。
   */
  existing: { name: string; effect: keyof typeof EXISTING_TEXT } | null
  values: ApproveValues
  projects: ProjectNames
  problems: FieldProblems
  error: PageError | null
  now: number
}

const KIND_CHOICE: Record<PrincipalKind, string> = {
  automated: '算它自己交的，等你签收',
  human: '算你交的，它只是帮你做',
}

const EXISTING_TEXT = {
  relogin: (name: string) =>
    `这个地址已经接了“${name}”。批准后“${name}”换到这个连接，原来的会断开。`,
  switch: (name: string) => `批准后，“${name}”多一个连接，原来的照常能用。`,
  again: (name: string) => `“${name}”现在没有连上，批准后重新接上。`,
}

const REQUEST_FORM = 'connect-approve'

export const RequestPage: FC<{ model: RequestModel }> = ({ model }) => {
  const { request: r, existing, values, projects, problems, error, now } = model
  const problem = (field: string) => problems.get(field)?.join('；')
  const general = problem('')
  const moreOpen =
    problems.has('can') ||
    values.can.length > 0 ||
    problems.has('reads_external') ||
    problems.has('kind') ||
    values.reads_external ||
    values.principal_kind !== 'automated'
  return (
    <SitePage current="roles" title={existing ? '重新接入' : '批准接入'} crumbs={connectCrumbs}>
      <PageBody width="form">
        <ErrorBanner error={error} />
        {general ? <Alert variant="danger" title={general} /> : null}
        <PageHeader
          title={existing ? `让这个 bot 接到“${existing.name}”？` : '让这个 bot 接进来？'}
        />
        {r.user_code ? (
          <div className="flex flex-col gap-1" data-user-code="">
            <p className="text-body">先对一下，bot 那边显示的核对码是不是这个：</p>
            <p className="font-mono text-title font-semibold">{r.user_code}</p>
          </div>
        ) : null}
        <div data-section="who">
          <KeyValue
            items={[
              { label: '它自称', value: r.client.name },
              {
                label: '身份',
                value: r.client.verified_host
                  ? `已核对，来自 ${r.client.verified_host}`
                  : '没有核对过身份，名字是它自己写的',
              },
              {
                label: '批准后回到',
                value:
                  r.return_to === null
                    ? null
                    : r.return_to.local
                      ? '这台电脑上的程序'
                      : r.return_to.host,
              },
              { label: '有效时间', value: timeLeft(r.expires_at, now) },
            ]}
          />
        </div>
        <Alert variant="waiting" title="不是你刚才接的 bot，就点“拒绝”。">
          批准以后，重要的事仍然要你同意。
        </Alert>
        <form
          method="post"
          action={`${requestHref(r.id)}/approve`}
          encType="multipart/form-data"
          className="flex flex-col gap-6"
          id={REQUEST_FORM}
          data-form="connect-approve"
          data-busy-text="正在批准"
        >
          <input type="hidden" name="kind" value={existing ? 'existing' : 'new'} />
          {existing ? (
            <p className="text-body" data-existing={existing.effect}>
              {EXISTING_TEXT[existing.effect](existing.name)}
              它能做的事和手里的任务都不变。
            </p>
          ) : (
            <>
              <div data-field="name">
                <Field
                  id="c-name"
                  label="在 Raindown 里叫什么"
                  help="最多 40 个字，例如 设计师。"
                  error={problem('name')}
                  required
                >
                  <Input name="name" defaultValue={values.name} maxLength={40} autoComplete="off" />
                </Field>
              </div>
              <ProjectChoices
                values={values.workspaces}
                projects={projects}
                problem={problem('workspaces')}
              />
              <Disclosure summary="更多设置" open={moreOpen}>
                <div className="flex flex-col gap-6">
                  <CapabilityChoices
                    can={values.can}
                    problem={problem('can')}
                    creating
                    readsExternal={values.reads_external}
                  />
                  <RadioGroup
                    name="principal_kind"
                    legend="它交的结果算谁的"
                    defaultValue={values.principal_kind}
                    error={problem('kind')}
                    options={(['automated', 'human'] as const).map((k) => ({
                      value: k,
                      label: KIND_CHOICE[k],
                      id: `c-kind-${k}`,
                    }))}
                  />
                  <ReadsExternalChoice
                    checked={values.reads_external}
                    problem={problem('reads_external')}
                  />
                </div>
              </Disclosure>
            </>
          )}
        </form>
        <div className="flex flex-wrap gap-2 border-t border-border pt-4">
          <Button variant="primary" form={REQUEST_FORM}>
            批准
          </Button>
          <form method="post" action={`${requestHref(r.id)}/deny`} data-form="connect-deny">
            <Button>拒绝</Button>
          </form>
        </div>
      </PageBody>
    </SitePage>
  )
}

/** 批准之后回到 bot 那边：站内的一页，自己跳转，不跳也能点。 */
export const ApprovedPage: FC<{ host: string | null; url: string }> = ({ host, url }) => {
  const to = host ?? '那个程序'
  return (
    <SitePage current="roles" title="已批准" crumbs={connectCrumbs}>
      <Refresh seconds={1} url={url} />
      <PageBody width="form">
        <div className="flex flex-col items-start gap-4" data-approved="">
          <PageHeader title={`已批准，正在回到 ${to}`} />
          <ButtonLink href={url} variant="primary">
            没有自动过去，点这里
          </ButtonLink>
        </div>
      </PageBody>
    </SitePage>
  )
}

/** 这次登录自己刚批准过的：又点了一次批准，或者退回去点了拒绝。 */
export const AlreadyApprovedPage: FC<{
  code: string
  /** 点的是拒绝：写明没有拒绝成、去哪断开。 */
  denying: boolean
  role: { id: string; name: string } | null
}> = ({ code, denying, role }) => (
  <SitePage current="roles" title="已经批准过了" crumbs={connectCrumbs}>
    <PageBody width="form">
      <div className="flex flex-col items-start gap-4" data-already-approved="">
        <PageHeader
          title="已经批准过了"
          meta={
            <p className="text-body text-muted-foreground">
              {denying ? '所以这次没有拒绝。不想让它接进来，就把它断开。' : '不用再批准一次。'}
            </p>
          }
        />
        {denying && role ? (
          <ButtonLink href={roleHref(role.id)}>打开“{role.name}”去断开</ButtonLink>
        ) : (
          <ButtonLink href={connectHref(code)} variant="primary">
            看它接好没有
          </ButtonLink>
        )}
      </div>
    </PageBody>
  </SitePage>
)

export const DeniedPage: FC<{ notify: { host: string; url: string } | null }> = ({ notify }) => (
  <SitePage current="roles" title="已拒绝" crumbs={connectCrumbs}>
    <PageBody width="form">
      <div className="flex flex-col items-start gap-4" data-denied="">
        <PageHeader
          title="已拒绝"
          meta={<p className="text-body text-muted-foreground">它没有接进来，什么都没有改变。</p>}
        />
        {notify ? (
          <p className="text-body">
            它还在 {notify.host} 等结果。想让它知道，可以
            <TextLink href={notify.url}>告诉它已拒绝</TextLink>
            ，会打开那边的页面；不管它也行。
          </p>
        ) : null}
        <ButtonLink href="/ui/roles">回到 bot 和角色</ButtonLink>
      </div>
    </PageBody>
  </SitePage>
)

/** 要找的不在了：说一句，给个回去的地方。 */
const GonePage: FC<{ title: string; code: string; children: ReactNode }> = ({
  title,
  code,
  children,
}) => (
  <SitePage current="roles" title={title} crumbs={connectCrumbs}>
    <PageBody width="form">
      <div className="flex flex-col items-start gap-4" data-error-code={code}>
        <PageHeader
          title={title}
          meta={<p className="text-body text-muted-foreground">{children}</p>}
        />
        <ButtonLink href={CONNECT_HREF}>回到接入 bot</ButtonLink>
      </div>
    </PageBody>
  </SitePage>
)

/** 申请不在了：处理过、过期、不归这次登录。几种情形写法一样，不透露是哪一种。 */
export const RequestGonePage: FC = () => (
  <GonePage title="这个申请不在了" code="connect_request_gone">
    它可能已经处理过，或者过了时间。还没接上的话，让 bot 重新登录；它给了新的核对码，再去输入。
  </GonePage>
)

/** 从没生成过的地址。 */
export const NoAddressPage: FC = () => (
  <GonePage title="没有这一段话" code="connect_address_invalid">
    地址可能不完整。重新生成一段，发给 bot 就行。
  </GonePage>
)

// ---------- 登录开不了头 ----------

const RETRY = '回到 bot 那里再试一次。仍然失败，可以手动填写。'
/** 不读登录状态、不带请求里的任何内容，只有固定的话。 */
const PROBLEM_TEXT: Record<ConnectProblem, { title: string; next: string }> = {
  'address-unavailable': {
    title: '这段话不能用了',
    next: '重新生成一段，发给 bot 就行。',
  },
  'identity-unreachable': {
    title: '没能核对这个工具的身份',
    next: '请在它那里重试；仍然失败，可以手动填写。',
  },
  'identity-rejected': {
    title: '这个工具给出的身份信息有问题',
    next: '为了安全，没有让它接入。可以手动填写。',
  },
  'return-address': {
    title: '这个工具给的返回地址不对',
    next: '为了安全，没有让它接入。可以手动填写。',
  },
  'request-incomplete': { title: '这个工具发来的申请不完整', next: RETRY },
}

const ProblemShell: FC<{ title: string; next: string; children: ReactNode }> = ({
  title,
  next,
  children,
}) => (
  <Document title={title}>
    <main className="flex min-h-dvh items-center justify-center px-4 py-12">
      <div className="flex w-full max-w-dialog flex-col items-start gap-4">
        <p className="flex items-center gap-2 text-section font-semibold">
          <img src="/ui/static/icon.svg" alt="" className="size-6" />
          Raindown
        </p>
        <h1 className="text-title font-semibold wrap-anywhere">{title}</h1>
        <p className="text-body text-muted-foreground">{next}</p>
        {children}
      </div>
    </main>
  </Document>
)

export const ProblemPage: FC<{
  reason: ConnectProblem
  next: 'regenerate' | 'retry' | 'manual'
}> = ({ reason, next }) => (
  <ProblemShell {...PROBLEM_TEXT[reason]}>
    {next === 'regenerate' ? (
      <ButtonLink variant="primary" href={CONNECT_HREF}>
        重新生成一段话
      </ButtonLink>
    ) : (
      <ButtonLink href={MANUAL_HREF}>手动填写</ButtonLink>
    )}
  </ProblemShell>
)

/** 表外的原因：不说明是哪种登录问题。 */
export const NoProblemPage: FC = () => (
  <ProblemShell title="没有这一页" next="地址可能写错了，或者这一页已经不在了。">
    <ButtonLink href={CONNECT_HREF}>回到接入 bot</ButtonLink>
  </ProblemShell>
)
