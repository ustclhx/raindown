import {
  type AnswersState,
  BOT_APPEND_ONLY_WHY,
  BOT_SKIP_REASONS,
  type BotArchivedFile,
  type BotListChange,
  type BotListView,
  type BotOverview,
  type BotSkip,
  type BotState,
  type BotVersion,
  type BotVersionFile,
  botFailureText,
  botListChangeText,
  botSkipNeedsAttention,
  botSkipText,
  botState,
  type InvalidBot,
} from '@raindown/core'
import {
  Alert,
  AlertDialog,
  Button,
  ButtonLink,
  CopyBlock,
  type DiffRow,
  Disclosure,
  EmptyState,
  ItemRow,
  ItemRows,
  KeyValue,
  MetaLine,
  PageBody,
  PageHeader,
  Section,
  type Status,
  StatusBadge,
  sectionCrumb,
} from '@raindown/ui'
import { type FC, Fragment, type ReactNode } from 'react'
import { type ListChangeModel, ListChanges, StoredLists } from './bot-list-views.tsx'
import { Changes, Path } from './bot-parts.tsx'
import { AbsoluteTime, Time } from './page.tsx'
import { SitePage } from './shell.tsx'
import { WebText } from './wording.tsx'

/**
 * bot 的存档（add-bot-archive D10）：角色页下方的一节、一个 bot 的详情页、某一版的逐行差异。
 *
 * 给不懂技术的使用者看：存好了没有、最近改了什么、有没有东西没存进去。文件名和内容都来自 bot 的文件夹，已在路由中
 * 遮蔽过；这里只用 JSX 默认转义按纯文本输出，不渲染、不生成链接，也不加载图片。
 */

export const BOTS_ANCHOR = '/ui/roles#bots'
export const botHref = (id: string) => `/ui/bots/${encodeURIComponent(id)}`
export const restoreHref = (id: string, commit: string) => `${versionHref(id, commit)}/restore`
export const versionHref = (id: string, commit: string) => `${botHref(id)}/versions/${commit}`

const STATE: Record<Exclude<BotState, 'none'>, Status> = {
  saved: 'saved',
  partial: 'partly_saved',
  failed: 'save_failed',
  never: 'not_saved',
}

/** 要本人处理才存得上的有几个。 */
const leftOut = (skips: readonly BotSkip[]) =>
  skips.filter(botSkipNeedsAttention).reduce((n, s) => n + s.count, 0)

/** 存好了没有；只看平台进度的没有存档，写明这一点。 */
const ArchiveState: FC<{ bot: BotOverview }> = ({ bot }) => {
  const state = botState(bot)
  return (
    <span data-bot-state={state} className="shrink-0 text-note text-muted-foreground">
      {state === 'none' ? (
        '只看平台进度，不存档'
      ) : (
        <StatusBadge
          status={STATE[state]}
          detail={state === 'partial' ? `${leftOut(bot.skipped)} 个` : undefined}
        />
      )}
    </span>
  )
}

/** 什么时候核对的、最近一次有改动是什么时候。 */
const ArchiveTimes: FC<{ bot: BotOverview; now: number }> = ({ bot: o, now }) => {
  const { last_success_at: checked, failure } = o.status
  return (
    <MetaLine
      more={[
        o.bot.root === undefined || checked === null ? null : (
          <>
            {failure === null ? '' : '上次核对成功是 '}
            <Time iso={checked} now={now} />
            {failure === null ? '核对' : ''}
          </>
        ),
        o.head ? (
          <>
            最近一次有改动是 <Time iso={o.head.at} now={now} />
          </>
        ) : o.bot.root === undefined ? null : (
          '还没有存下内容'
        ),
      ]}
    />
  )
}

// ---------- 角色页下方的一节 ----------

export interface BotsSectionModel {
  bots: BotOverview[]
  invalid: InvalidBot[]
  /** 读不出登记时的说明；读得出为 null。 */
  error: string | null
}

export const ADD_COMMAND = 'raindown bot add demo-bot --name "示例 bot" --root ~/bots/demo-bot'

export const BotsSection: FC<{ model: BotsSectionModel; now: number }> = ({ model, now }) => (
  <Section id="bots" title="bot 的存档" data-section="bots">
    {model.error ? <EmptyState kind="error" title={model.error} /> : null}
    {model.error === null && model.bots.length + model.invalid.length === 0 ? (
      <div data-empty="bots" className="flex min-w-0 flex-col gap-3 text-body">
        <p>
          还没有要存档的 bot。登记以后，Raindown 每 15
          分钟把它的人设、记忆和技能存成一版，只有你能看。
        </p>
        <p className="text-muted-foreground">
          在终端里运行下面这行，先把三处换成你的：demo-bot 换成英文标识，“示例 bot”换成名字，
          ~/bots/demo-bot 换成它的文件夹。
        </p>
        <CopyBlock copy="复制命令">{ADD_COMMAND}</CopyBlock>
      </div>
    ) : null}
    {model.bots.length + model.invalid.length > 0 ? (
      <ItemRows>
        {model.bots.map((b) => (
          <ItemRow
            key={b.bot.id}
            data-bot-id={b.bot.id}
            href={botHref(b.bot.id)}
            title={b.bot.name}
            status={<ArchiveState bot={b} />}
            problem={
              b.bot.root !== undefined && b.status.failure !== null ? (
                <WebText text={botFailureText(b.status.failure)} />
              ) : null
            }
            meta={<ArchiveTimes bot={b} now={now} />}
          />
        ))}
        {model.invalid.map((b) => (
          <ItemRow
            key={b.id}
            data-bot-id={b.id}
            data-bot-invalid=""
            title={b.id}
            problem={
              <>
                这个 bot 的设置读不出来，暂时不能核对：
                <WebText text={b.message} />
              </>
            }
          />
        ))}
      </ItemRows>
    ) : null}
  </Section>
)

// ---------- 详情页 ----------

export interface BotDetailModel {
  bot: BotOverview
  files: BotArchivedFile[]
  /** 登记的平台清单，各存着什么。 */
  lists: BotListView[]
  /** 对应的角色；没有名字的写明是已经不在了，还是设置读不出来。 */
  roles: { id: string; name: string | null; missing: 'gone' | 'unreadable' | null }[]
  /** 能不能在平台上签收；没登记这一项为 null，读不出别的登记、说不准时为 'unknown'。 */
  signOff: AnswersState | 'unknown' | null
  history: { versions: BotVersion[]; more: boolean; older: boolean } | null
  /** 刚按了按钮的结果。 */
  done: 'saved' | 'same' | 'failed' | null
  now: number
}

const NAMES_SHOWN = 3
const names = (files: readonly BotVersionFile[]) =>
  files
    .slice(0, NAMES_SHOWN)
    .map((f) => f.path)
    .join('、') + (files.length > NAMES_SHOWN ? ' 等' : '')

/** 一版改了什么："改了 2 个文件：MEMORY.md、SOUL.md；删了 1 个：old.md"。 */
export function versionText(
  { files, lists }: { files: readonly BotVersionFile[]; lists: readonly BotListChange[] },
  first = false,
): string {
  const parts = [
    ...(files.length > 0 ? [filesText(files, first)] : []),
    ...lists.map(botListChangeText),
  ]
  return parts.length > 0 ? parts.join('；') : '存着的文件没变，只是没存进去的有变化'
}
function filesText(files: readonly BotVersionFile[], first: boolean): string {
  if (first) return `第一次存下，共 ${files.length} 个文件：${names(files)}`
  const parts = (
    [
      ['changed', '改了'],
      ['added', '新增'],
      ['deleted', '删了'],
    ] as const
  ).flatMap(([change, verb]) => {
    const list = files.filter((f) => f.change === change)
    return list.length > 0 ? [`${verb} ${list.length} 个文件：${names(list)}`] : []
  })
  return parts.join('；')
}

/** 这一版是退回来的：写明退回到哪一版。 */
const RestoredFrom: FC<{ version: BotVersion }> = ({ version: { restored_from: from } }) =>
  from === null ? null : (
    <>
      退回到 <AbsoluteTime iso={from.at} /> 那一版；
    </>
  )

const sizeText = (bytes: number) =>
  bytes < 1024 ? `${bytes} 字节` : `${Math.round(bytes / 1024)} KB`

const SKIPS_SHOWN = 200
/** 只记个数的两类：只有个数变了时不另存一版，所以显示的是上次存版时的。 */
const COUNTED: readonly BotSkip['reason'][] = ['hidden', 'not_text']
/** 一项没存的写哪个文件，像是有密钥的另写命中的规则；隐藏文件和其他类型只有每个目录的个数，名字像密钥的不写名字。 */
const SkipItem: FC<{ skip: BotSkip }> = ({ skip: s }) => {
  if (COUNTED.includes(s.reason))
    return (
      <li>
        {s.path === '' ? '最外层' : <Path>{s.path}</Path>}：{s.count} 个
      </li>
    )
  if (s.path === '') return <li>文件名本身像密钥，不在这里写出来：{s.count} 个</li>
  return (
    <li>
      <Path>{s.path}</Path>
      {s.rules && s.rules.length > 0 ? `（命中的规则：${s.rules.join('、')}）` : ''}
    </li>
  )
}

const SkipList: FC<{ list: readonly BotSkip[] }> = ({ list }) => (
  <ul className="flex min-w-0 flex-col gap-1 text-body wrap-anywhere text-foreground">
    {list.slice(0, SKIPS_SHOWN).map((s, i) => (
      <SkipItem key={i} skip={s} />
    ))}
    {list.length > SKIPS_SHOWN ? <li>还有 {list.length - SKIPS_SHOWN} 项没列出</li> : null}
  </ul>
)

/** 没存进去的，按原因分：要本人处理的直接列出来，按规则本来就不存的收起来。 */
const Skips: FC<{ bot: BotOverview }> = ({ bot: { skipped, status } }) => {
  const groups = BOT_SKIP_REASONS.map((reason) => ({
    reason,
    list: skipped.filter((s) => s.reason === reason),
  }))
    .filter((g) => g.list.length > 0)
    .sort((a, b) => Number(botSkipNeedsAttention(b)) - Number(botSkipNeedsAttention(a)))
  if (groups.length === 0 && status.failure === null) return null
  return (
    <Section title="没存进去的" data-section="skipped">
      {groups.length === 0 ? (
        <p className="text-body text-muted-foreground">
          {status.last_success_at === null
            ? '还没有核对成功过，暂时不知道哪些文件没存进去。'
            : '上次核对成功时没有。这次没核对成功，暂时不知道有没有新的。'}
        </p>
      ) : null}
      {groups.map(({ reason, list }) => {
        const count = `${list.reduce((n, s) => n + s.count, 0)} 个`
        return (
          <div key={reason} data-skip={reason} className="min-w-0">
            {botSkipNeedsAttention({ reason }) ? (
              <Alert
                variant="waiting"
                title={
                  <>
                    {count}：<WebText text={botSkipText(reason)} />
                  </>
                }
              >
                <div className="pt-1">
                  <SkipList list={list} />
                </div>
              </Alert>
            ) : (
              <Disclosure
                summary={
                  <span className="wrap-anywhere">
                    {count}
                    {COUNTED.includes(reason) ? '（上次存版时）' : ''}：
                    <WebText text={botSkipText(reason)} />
                  </span>
                }
              >
                <SkipList list={list} />
              </Disclosure>
            )}
          </div>
        )
      })}
    </Section>
  )
}

/** 存着的文件按用处分组；只看文件名和所在的文件夹，不分是哪家平台的。 */
const GROUPS: readonly { title: string; has: (path: string) => boolean }[] = [
  { title: '技能', has: (p) => /^skills\//.test(p) },
  { title: '记忆', has: (p) => /^(?:memory|memories|记忆)(?:\/|[^/]*\.md$)/i.test(p) },
  { title: '人设和说明', has: (p) => !p.includes('/') },
  { title: '其他文件', has: () => true },
]
const SHOWN_ORDER = ['人设和说明', '记忆', '技能', '其他文件']

export function fileGroups(files: readonly BotArchivedFile[]) {
  const by = new Map<string, BotArchivedFile[]>()
  for (const f of files) {
    const title = GROUPS.find((g) => g.has(f.path))?.title as string
    by.set(title, [...(by.get(title) ?? []), f])
  }
  return SHOWN_ORDER.flatMap((title) => {
    const list = by.get(title)
    return list ? [{ title, files: list }] : []
  })
}

/** 一组不超过这么多个就直接列出来。 */
const OPEN_FILES = 5

const Stored: FC<{ model: BotDetailModel }> = ({ model }) => (
  <Section title="现在存着的" data-section="files">
    {model.files.length === 0 ? (
      <p className="text-body text-muted-foreground">
        {model.bot.head ? '最近一版里没有文件，以前的在下面的“历史版本”里。' : '还没有存下文件。'}
      </p>
    ) : null}
    {fileGroups(model.files).map((g) => (
      <Disclosure
        key={g.title}
        summary={`${g.title}（${g.files.length} 个文件）`}
        open={g.files.length <= OPEN_FILES}
      >
        <ItemRows>
          {g.files.map((f) => (
            <li key={f.path} className="flex min-w-0 items-baseline gap-4 px-4 py-2">
              <span className="min-w-0 flex-1">
                <Path>{f.path}</Path>
              </span>
              <span className="shrink-0 text-note text-muted-foreground tabular-nums">
                {sizeText(f.bytes)}
              </span>
            </li>
          ))}
        </ItemRows>
      </Disclosure>
    ))}
    {model.lists.length > 0 ? (
      <div data-section="lists" className="flex min-w-0 flex-col gap-3">
        <StoredLists lists={model.lists} />
      </div>
    ) : null}
  </Section>
)

const History: FC<{ model: BotDetailModel }> = ({ model: { bot, history, now } }) => {
  const { id, root } = bot.bot
  return (
    <Section id="history" title="历史版本" data-section="history">
      {history === null ? (
        <EmptyState kind="error" title="历史版本暂时读不出来">
          请稍后刷新再看。
        </EmptyState>
      ) : history.versions.length === 0 ? (
        <p className="text-body text-muted-foreground">还没有存下任何版本。</p>
      ) : (
        <>
          {root === undefined ? null : (
            <p className="text-body text-muted-foreground">
              有文件被改坏了，就点进改坏之前的那一版，把它退回到那时的样子。
            </p>
          )}
          <ItemRows>
            {history.versions.map((v, i) => (
              <ItemRow
                key={v.commit}
                data-version={v.commit}
                href={versionHref(id, v.commit)}
                title={
                  <>
                    <RestoredFrom version={v} />
                    {versionText(v, !history.more && i === history.versions.length - 1)}
                  </>
                }
                meta={<MetaLine time={<Time iso={v.at} now={now} />} />}
              />
            ))}
          </ItemRows>
        </>
      )}
      {history && (history.older || history.more) ? (
        <div className="flex flex-wrap gap-2">
          {history.older ? (
            <ButtonLink size="sm" href={`${botHref(id)}#history`} data-page="newest">
              回到最新的
            </ButtonLink>
          ) : null}
          {history.more ? (
            <ButtonLink
              size="sm"
              href={`${botHref(id)}?before=${history.versions.at(-1)?.commit}#history`}
              data-page="older"
            >
              更早的版本
            </ButtonLink>
          ) : null}
        </div>
      ) : null}
    </Section>
  )
}

const SIGN_OFF_TEXT: Record<AnswersState | 'unknown', ReactNode> = {
  on: '已启用：bot 在平台上问你签收时，直接回答就行。含外部内容的任务仍在 Raindown 里签收',
  unconfirmed: '还没启用：要先试一次、确认过才生效。现在要你签收的任务仍在 Raindown 里点',
  off: '用不了：另一个 bot 也对应了同一个角色，分不清是谁的任务。请先改掉其中一个的角色',
  unknown: '现在读不出来，请稍后刷新再看',
}

const joined = (items: readonly ReactNode[]) =>
  items.map((x, i) => (
    <Fragment key={i}>
      {i > 0 ? '、' : ''}
      {x}
    </Fragment>
  ))

const Settings: FC<{ model: BotDetailModel }> = ({ model: { bot, roles, signOff } }) => {
  const { id, root, append_only: appendOnly } = bot.bot
  return (
    <Section title="设置" data-section="settings">
      <KeyValue
        items={[
          {
            label: '文件夹',
            value:
              root === undefined ? null : (
                <>
                  <Path>{root}</Path>
                  <p className="text-note text-muted-foreground">
                    每 15 分钟看一次。只有你点了退回，才会改里面的文件。
                  </p>
                </>
              ),
          },
          {
            label: '只能补行的文件',
            value:
              appendOnly.length === 0 ? null : (
                <>
                  <span data-bot-append-only="">
                    {joined(appendOnly.map((p) => <Path key={p}>{p}</Path>))}
                  </span>
                  <p className="text-note text-muted-foreground">{BOT_APPEND_ONLY_WHY}。</p>
                </>
              ),
          },
          {
            label: '对应的角色',
            value:
              roles.length === 0 ? null : (
                <ul
                  data-bot-roles=""
                  className="flex min-w-0 flex-wrap items-center gap-x-4 gap-y-1 touch:gap-x-8"
                >
                  {roles.map((r) => (
                    <li key={r.id} className="min-w-0 wrap-anywhere">
                      {r.name === null ? (
                        `${r.id}（${r.missing === 'unreadable' ? '设置读不出来' : '已经不在了'}）`
                      ) : (
                        <a
                          href={`/ui/roles/${encodeURIComponent(r.id)}`}
                          className="inline-flex items-center rounded-tag underline focus-ring touch-target touch:min-h-touch"
                        >
                          {r.name}
                        </a>
                      )}
                    </li>
                  ))}
                </ul>
              ),
          },
          {
            label: '在平台上签收',
            value:
              signOff === null ? null : (
                <span data-sign-off={signOff}>{SIGN_OFF_TEXT[signOff]}</span>
              ),
          },
          { label: '标识', value: <Path>{id}</Path> },
        ]}
      />
    </Section>
  )
}

/** 最上面的提示：没核对成功的原因和怎么办，或刚按了"现在核对"的结果。 */
const Notice: FC<{ model: BotDetailModel }> = ({ model: { bot, done } }) => {
  const { id, name, root } = bot.bot
  const { failure, last_success_at: success } = bot.status
  if (root !== undefined && failure !== null) {
    return (
      <div className="flex min-w-0 flex-col items-start gap-3">
        <Alert
          variant="danger"
          className="w-full"
          title={done === 'failed' ? '刚刚核对过了，没有成功' : '最近一次没核对成功'}
        >
          <WebText text={botFailureText(failure)} />
          {success === null ? '还没有成功核对过。' : ''}
        </Alert>
        {failure === 'emptied' ? (
          <AlertDialog
            trigger="确实清空了"
            title={`${name} 的文件夹确实清空了？`}
            description="是你自己清空的才确认，之后会存成一个空版本，以前存下的版本都还在。不是的话请返回，先把文件找回来。"
            action={`${botHref(id)}/accept-empty`}
            confirm="是我清空的，存成空版本"
          />
        ) : null}
      </div>
    )
  }
  if (done === 'saved') return <Alert variant="done" title="核对完了，有改动，已经存成新的一版" />
  if (done === 'same') return <Alert variant="done" title="核对完了，和上一版一样，没有新的改动" />
  return null
}

export const BotPage: FC<{ model: BotDetailModel }> = ({ model }) => {
  const { bot: o } = model
  const { id, name, root } = o.bot
  // 只看平台进度的没有文件夹可核对；以前存过的照样能看。
  const archived = root !== undefined || o.head !== null
  const skips = root === undefined ? null : <Skips bot={o} />
  const urgent = o.status.failure === null && leftOut(o.skipped) > 0
  return (
    <SitePage
      current="roles"
      title={name}
      tabTitle={`${name} 的存档`}
      crumbs={[sectionCrumb('roles')]}
      actions={
        root === undefined ? null : (
          <form method="post" action={`${botHref(id)}/sync`}>
            <Button variant="primary">现在核对</Button>
          </form>
        )
      }
    >
      <PageBody>
        <PageHeader
          title={name}
          status={<ArchiveState bot={o} />}
          meta={archived ? <ArchiveTimes bot={o} now={model.now} /> : null}
        />
        <Notice model={model} />
        {urgent ? skips : null}
        {archived ? <Stored model={model} /> : null}
        {urgent ? null : skips}
        {archived ? <History model={model} /> : null}
        <Settings model={model} />
      </PageBody>
    </SitePage>
  )
}

// ---------- 某一版的逐行差异 ----------

export interface BotVersionModel {
  id: string
  name: string
  version: BotVersion
  /** 登记了文件夹，能退回。 */
  restorable: boolean
  /** `hunks` 为 null：这一版太大，这个文件的内容没有显示。 */
  files: (BotVersionFile & { hunks: DiffRow[][] | null; truncated: boolean })[]
  lists: ListChangeModel[]
}

const CHANGE_TEXT: Record<BotVersionFile['change'], (f: BotVersionFile) => string> = {
  added: (f) => `新增的文件，${f.added_lines} 行`,
  deleted: (f) => `删掉的文件，原来 ${f.deleted_lines} 行`,
  changed: (f) =>
    [
      f.added_lines > 0 ? `加了 ${f.added_lines} 行` : '',
      f.deleted_lines > 0 ? `删了 ${f.deleted_lines} 行` : '',
    ]
      .filter(Boolean)
      .join('，') || '只有换行或文件末尾变了',
}

export const BotVersionPage: FC<{ model: BotVersionModel }> = ({ model }) => {
  const { id, name, version, files } = model
  const cut = files.some((f) => f.hunks === null || f.truncated)
  const exported = (
    <Disclosure summary="把这一版取到一个文件夹" open={cut}>
      <div className="flex min-w-0 flex-col gap-3 text-body" data-export="">
        <p>
          在终端里运行下面这行。这一版的全部文件会放进 ~/bot-copy（可以换成别的空文件夹），不会改动
          bot 现在的文件。
        </p>
        <CopyBlock copy="复制命令">{`raindown bot export ${id} --version ${version.commit} --to ~/bot-copy`}</CopyBlock>
      </div>
    </Disclosure>
  )
  return (
    <SitePage
      current="roles"
      title="这一版改了什么"
      tabTitle={`${name} 改了什么`}
      crumbs={[sectionCrumb('roles'), { label: name, href: botHref(id) }]}
      actions={
        model.restorable ? (
          <ButtonLink variant="primary" href={restoreHref(id, version.commit)}>
            退回到这一版
          </ButtonLink>
        ) : null
      }
    >
      <PageBody>
        <PageHeader
          title="这一版改了什么"
          meta={
            <>
              <MetaLine
                time={
                  <>
                    <AbsoluteTime iso={version.at} /> 存下
                  </>
                }
              />
              <p className="text-body wrap-anywhere">
                <RestoredFrom version={version} />
                {versionText(version)}
              </p>
            </>
          }
        />
        {cut ? (
          <Alert title="内容太多，下面没有显示全">要看完整的，用下面的命令把这一版取出来。</Alert>
        ) : null}
        {cut ? exported : null}
        {files.length + model.lists.length > 0 ? (
          <p className="text-note text-muted-foreground">
            行首“+”是加上的，“−”是删掉的，没有记号的是没变的。
          </p>
        ) : null}
        {files.map((f) => (
          <Section key={f.path} title={<Path>{f.path}</Path>} data-file="" data-change={f.change}>
            <p className="text-note text-muted-foreground">
              {CHANGE_TEXT[f.change](f)}
              {f.hunks === null ? '（内容没有显示）' : f.truncated ? '（只显示了前面一部分）' : ''}
            </p>
            <Changes hunks={f.hunks ?? []} label={f.path} />
          </Section>
        ))}
        <ListChanges
          lists={model.lists}
          command={`raindown bot diff ${id} --version ${version.commit}`}
        />
        {cut ? null : exported}
      </PageBody>
    </SitePage>
  )
}
