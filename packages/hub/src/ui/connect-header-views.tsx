import { Alert, Button, ButtonLink, CopyBlock, PageBody, PageHeader, TextLink } from '@raindown/ui'
import type { FC } from 'react'
import { BotFields, type BotValues, GeneralProblem } from './bot-fields.tsx'
import { HEADER_HREF, headerHref } from './connect-parts.tsx'
import { connectCrumbs } from './connect-views.tsx'
import type { ProjectNames } from './project-names.ts'
import { type FieldProblems, roleHref, trialHref } from './role-views.tsx'
import { SitePage } from './shell.tsx'
import { ErrorBanner, type PageError } from './task-shared.tsx'

/**
 * 不能登录、只能填请求头的 bot 怎么接（add-bot-connect"填请求头接入"）：填名字和项目，点一次，拿到三样要填的。
 *
 * 钥匙的明文只在 `HeaderValuesPage` 出现，那一页只由提交的那一次响应给出。
 */

export interface HeaderModel {
  once: string
  /** 接到已有的角色：只确认。`others`：它还有别的能用的连接；`practicing`：有一轮试一试没做完。 */
  existing: { id: string; name: string; others: boolean; practicing: boolean } | null
  values: BotValues
  projects: ProjectNames
  problems: FieldProblems
  error: PageError | null
}

interface BotName {
  id: string
  name: string
}

export const HeaderPage: FC<{ model: HeaderModel }> = ({ model }) => {
  const { once, existing, values, projects, problems, error } = model
  return (
    <SitePage current="roles" title="填请求头接入" crumbs={connectCrumbs}>
      <PageBody width="form">
        <ErrorBanner error={error} />
        <GeneralProblem problems={problems} />
        <PageHeader
          title={existing ? `填请求头，接到“${existing.name}”` : '填请求头接入'}
          meta={
            <p className="text-body text-muted-foreground">
              给不能登录、只能填请求头的 bot 用。点下面的按钮生成三样内容，填进 bot 的设置就能接入。
            </p>
          }
        />
        <form
          method="post"
          action={HEADER_HREF}
          encType="multipart/form-data"
          className="flex flex-col items-stretch gap-6"
          data-form="connect-header"
          data-busy-text="正在生成"
        >
          <input type="hidden" name="_once" value={once} />
          {existing ? (
            <>
              <input type="hidden" name="role" value={existing.id} />
              <p className="text-body" data-existing={existing.others ? 'switch' : 'again'}>
                {existing.others
                  ? `“${existing.name}”会多一个连接，原来的照常能用。`
                  : `“${existing.name}”现在没有连上，把生成的内容填进它的设置就能重新接上。`}
                它能做的事和真正的任务都不变。
                {existing.practicing
                  ? '它有一轮“试一试”还没做完，点下面的按钮会让那一轮作废。'
                  : null}
              </p>
            </>
          ) : (
            <BotFields values={values} projects={projects} problems={problems} />
          )}
          <Button variant="primary" className="w-full sm:w-fit">
            生成要填的内容
          </Button>
        </form>
      </PageBody>
    </SitePage>
  )
}

/** 试一试没开成时去哪里补开。 */
const TRY_THERE =
  '在这份“填请求头接入”的凭据下面点“试一试”。做通之前，它自己来领任务时只领得到试一试。'
const OpenRole: FC<{ role: BotName }> = ({ role }) => (
  <ButtonLink variant="primary" className="w-fit" href={roleHref(role.id)}>
    打开“{role.name}”
  </ButtonLink>
)

/** 要填的三样，只显示这一次。 */
export const HeaderValuesPage: FC<{
  role: BotName
  url: string
  secret: string
  /** 没开成时为 null：到它的页面补开。 */
  trial: { run: string; prompt: string } | null
}> = ({ role, url, secret, trial }) => (
  <SitePage current="roles" title="要填的内容" crumbs={connectCrumbs}>
    <PageBody width="form">
      <div className="flex min-w-0 flex-col gap-6" data-header-values={role.id}>
        <PageHeader
          title={`把这三样填进“${role.name}”的设置`}
          meta={
            <p className="text-body text-muted-foreground">
              在它添加工具（MCP）的地方填。已经加过 raindown
              的，直接改原来那条，地址也换成下面这个。
            </p>
          }
        />
        <Alert variant="waiting" title="请求头的值就是这个 bot 的钥匙，离开这一页就不再显示。">
          只填进它的设置，不要发到聊天里。
        </Alert>
        <CopyBlock title="地址" copy="复制地址" data-header-url="">
          {url}
        </CopyBlock>
        <CopyBlock title="请求头名字" copy="复制名字" data-header-name="">
          Authorization
        </CopyBlock>
        <CopyBlock title="请求头的值" copy="复制值" data-header-value="">
          {`Bearer ${secret}`}
        </CopyBlock>
        {trial ? (
          <>
            <CopyBlock
              title="填好以后重开它的会话，再把这句话发给它："
              copy="复制这句话"
              data-trial-prompt=""
            >
              {trial.prompt}
            </CopyBlock>
            <ButtonLink
              variant="primary"
              className="w-fit"
              href={trialHref(role.id, trial.run, null)}
            >
              看试一试的结果
            </ButtonLink>
          </>
        ) : (
          <div className="flex flex-col items-start gap-4" data-trial-missing="">
            <Alert variant="danger" title="上面三样都能用，只是“试一试”没有准备好。">
              先把它们填进 bot 的设置，再打开“{role.name}”，{TRY_THERE}
            </Alert>
            <OpenRole role={role} />
          </div>
        )}
      </div>
    </PageBody>
  </SitePage>
)

/** 同一张表单又交了一次（刷新、后退重发、连点两下）：没有多建、多签，也不再显示钥匙。 */
export const HeaderRepeatedPage: FC<{
  role: BotName
  run: string | null
}> = ({ role, run }) => (
  <SitePage current="roles" title="已经生成过了" crumbs={connectCrumbs}>
    <PageBody width="form">
      <div className="flex flex-col items-start gap-4" data-header-repeated={role.id}>
        <PageHeader
          title="已经生成过了，钥匙不再显示"
          meta={
            <p className="text-body text-muted-foreground">
              这次没有再生成。已经填进 bot 设置的，
              {run === null ? `打开“${role.name}”，${TRY_THERE}` : '去看试一试的结果就行。'}
            </p>
          }
        />
        {run === null ? (
          <OpenRole role={role} />
        ) : (
          <ButtonLink variant="primary" href={trialHref(role.id, run, null)}>
            看试一试的结果
          </ButtonLink>
        )}
        <p className="text-body">
          没来得及填：
          <TextLink href={headerHref(role.id)}>重新生成一份</TextLink>
          ，之后去<TextLink href={roleHref(role.id)}>“{role.name}”的页面</TextLink>
          撤销没用上的那份。
        </p>
      </div>
    </PageBody>
  </SitePage>
)

/** 角色在，钥匙没拿到：写明现在怎样，从这里接着做。 */
export const HeaderFailedPage: FC<{ role: BotName; created: boolean; error: PageError }> = ({
  role,
  created,
  error,
}) => (
  <SitePage current="roles" title="还没有接好" crumbs={connectCrumbs}>
    <PageBody width="form">
      <div className="flex flex-col items-start gap-4" data-header-failed={role.id}>
        <ErrorBanner error={error} />
        <PageHeader
          title={`“${role.name}”还没有接好`}
          meta={
            <p className="text-body text-muted-foreground">
              {created ? '它已经建好，名字和项目都存下了' : '它的设置和任务都没有变'}
              ，只是没能给出要填的内容。不用重填，点下面继续就行。
            </p>
          }
        />
        <ButtonLink variant="primary" href={headerHref(role.id)}>
          继续生成
        </ButtonLink>
        <ButtonLink href={roleHref(role.id)}>打开“{role.name}”</ButtonLink>
      </div>
    </PageBody>
  </SitePage>
)
