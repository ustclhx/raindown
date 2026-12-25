import {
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
  botListChangeText,
  botSkipNeedsAttention,
  botSkipText,
  botState,
  botStatusText,
  type InvalidBot,
} from '@raindown/core'
import { type FC, Fragment } from 'react'
import { type ListChangeModel, ListChanges, ListsSection } from './bot-list-views.tsx'
import { DiffLines, type DiffRow } from './kb-review-views.tsx'
import { AbsoluteTime, Crumbs, Shell, Time } from './page.tsx'
import { TopBar } from './task-shared.tsx'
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

/** 状态一句话：说法取自核心（和命令行同一句），没成、有文件没收时把开头那半句标出颜色。 */
const StatusLine: FC<{ bot: BotOverview; now: number }> = ({ bot, now }) => {
  const state = botState(bot)
  const text = botStatusText(bot, now)
  const mark =
    state === 'failed' ? text.indexOf('。') + 1 : state === 'partial' ? text.indexOf('，') : 0
  return (
    <span data-bot-state={state}>
      {mark > 0 ? (
        <span className="state" data-state={state === 'failed' ? 'failing' : 'interrupted'}>
          {text.slice(0, mark)}
        </span>
      ) : null}
      <WebText text={text.slice(mark)} />
    </span>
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
  <section id="bots" data-section="bots">
    <h2>bot 的存档</h2>
    <p className="help">
      Raindown 每 15 分钟看一次 bot
      的文件夹，把人设、记忆和技能里的文字存成一版一版的。存下的内容只有你能看。只有你点了退回，它才会改
      bot 的文件夹。
    </p>
    {model.error ? (
      <p className="field-problems" role="alert">
        {model.error}
      </p>
    ) : null}
    {model.error === null && model.bots.length + model.invalid.length === 0 ? (
      <div data-empty="bots">
        <p className="empty-note">
          还没有登记要存档的 bot。把下面命令里的三处换成你的，再到终端里运行：demo-bot
          换成英文标识，“示例 bot”换成名字，~/bots/demo-bot 换成它的文件夹位置。
        </p>
        <pre className="cmd">{ADD_COMMAND}</pre>
      </div>
    ) : null}
    <ul className="role-list">
      {model.bots.map((b) => (
        <li key={b.bot.id} data-bot-id={b.bot.id}>
          <a href={botHref(b.bot.id)}>{b.bot.name}</a>
          <span className="meta">
            <StatusLine bot={b} now={now} />
          </span>
          <span className="meta">
            {b.head ? (
              <>
                最近一次有改动：
                <Time iso={b.head.at} now={now} />
                {' · '}
              </>
            ) : b.bot.root === undefined ? null : (
              '还没有存下内容 · '
            )}
            标识 {b.bot.id}
          </span>
        </li>
      ))}
      {model.invalid.map((b) => (
        <li key={b.id} data-bot-id={b.id} data-bot-invalid>
          <b>{b.id}</b>
          <p className="field-problems">
            这个 bot 的设置读不出来，暂时不能核对：
            <WebText text={b.message} />
          </p>
        </li>
      ))}
    </ul>
  </section>
)

// ---------- 详情页 ----------

export interface BotDetailModel {
  bot: BotOverview
  files: BotArchivedFile[]
  /** 登记的平台清单，各存着什么。 */
  lists: BotListView[]
  /** 对应的角色；角色已不在时 name 为 null。 */
  roles: { id: string; name: string | null }[]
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
/** 一项没收的写哪个文件，像是有密钥的另写命中的规则；隐藏文件和其他类型只有每个目录的个数，名字像密钥的不写名字。 */
const SkipItem: FC<{ skip: BotSkip }> = ({ skip: s }) => {
  if (COUNTED.includes(s.reason))
    return (
      <li>
        {s.path === '' ? '最外层' : <code>{s.path}</code>}：{s.count} 个
      </li>
    )
  if (s.path === '') return <li>文件名本身像密钥，不在这里写出来：{s.count} 个</li>
  return (
    <li>
      <code>{s.path}</code>
      {s.rules && s.rules.length > 0 ? `（命中的规则：${s.rules.join('、')}）` : ''}
    </li>
  )
}

const Skips: FC<{ skips: BotSkip[]; state: BotState; succeeded: boolean }> = ({
  skips,
  state,
  succeeded,
}) => {
  const groups = BOT_SKIP_REASONS.map((reason) => ({
    reason,
    list: skips.filter((s) => s.reason === reason),
  }))
    .filter((g) => g.list.length > 0)
    .sort((a, b) => Number(botSkipNeedsAttention(b)) - Number(botSkipNeedsAttention(a)))
  return (
    <section data-section="skipped">
      <h2>没存进去的</h2>
      {groups.length === 0 ? (
        <p className="empty-note">
          {state === 'never'
            ? '还没核对过，暂时不知道。'
            : state === 'failed'
              ? succeeded
                ? '上次核对成功时没有。这次没核对成功，暂时不知道有没有新的。'
                : '还没有核对成功过，暂时不知道哪些文件没存进去。'
              : '没有，文件夹里的都存了。'}
        </p>
      ) : null}
      {groups.map(({ reason, list }) => (
        <details key={reason} data-skip={reason} open={botSkipNeedsAttention({ reason })}>
          <summary>
            {list.reduce((n, s) => n + s.count, 0)} 个
            {COUNTED.includes(reason) ? '（上次存版时）' : ''}：
            <WebText text={botSkipText(reason)} />
          </summary>
          <ul className="bot-files">
            {list.slice(0, SKIPS_SHOWN).map((s, i) => (
              <SkipItem key={i} skip={s} />
            ))}
            {list.length > SKIPS_SHOWN ? <li>还有 {list.length - SKIPS_SHOWN} 项没列出</li> : null}
          </ul>
        </details>
      ))}
    </section>
  )
}

const DONE_TEXT = {
  saved: '核对完了，有改动，已经存成新的一版。',
  same: '核对完了，和上一版一样，没有新的改动。',
  failed: '刚刚核对过了，没有成功，原因见下面。',
} as const

export const BotPage: FC<{ model: BotDetailModel }> = ({ model }) => {
  const { bot: o, now, history } = model
  const { id, name, root } = o.bot
  // 只看平台进度的没有文件夹可核对；以前存过的照样能看。
  const archived = root !== undefined || o.head !== null
  return (
    <Shell title={`${name} 的存档 · Raindown`}>
      <body>
        <TopBar current="roles" />
        <main className="task-page bot-page" data-bot-id={id}>
          <Crumbs
            trail={[
              { label: '角色', href: '/ui/roles' },
              { label: 'bot 的存档', href: BOTS_ANCHOR },
              { label: name },
            ]}
          />
          <h1>{name} 的存档</h1>
          {model.done && (model.done === 'failed') === (o.status.failure !== null) ? (
            <p className="page-notice" role="status" data-done={model.done}>
              {DONE_TEXT[model.done]}
            </p>
          ) : null}
          <section data-section="status">
            <h2>状态</h2>
            <p>
              <StatusLine bot={o} now={now} />
            </p>
            {root === undefined ? null : (
              <p className="meta">
                文件夹 <code>{root}</code>
              </p>
            )}
            {o.bot.append_only.length > 0 ? (
              <p className="meta" data-bot-append-only>
                只能补行的文件：
                {o.bot.append_only.map((path, i) => (
                  <Fragment key={path}>
                    {i > 0 ? '、' : ''}
                    <code>{path}</code>
                  </Fragment>
                ))}
                。{BOT_APPEND_ONLY_WHY}。
              </p>
            ) : null}
            {model.roles.length > 0 ? (
              <p className="meta" data-bot-roles>
                对应的角色：
                {model.roles.map((r, i) => (
                  <Fragment key={r.id}>
                    {i > 0 ? '、' : ''}
                    {r.name === null ? (
                      `${r.id}（已经不在了）`
                    ) : (
                      <a href={`/ui/roles/${encodeURIComponent(r.id)}`}>{r.name}</a>
                    )}
                  </Fragment>
                ))}
              </p>
            ) : null}
            {root === undefined ? null : (
              <form method="post" action={`${botHref(id)}/sync`} className="section-actions">
                <button type="submit" className="btn primary">
                  现在核对
                </button>
              </form>
            )}
            {root !== undefined && o.status.failure === 'emptied' ? (
              <form
                method="post"
                action={`${botHref(id)}/accept-empty`}
                className="section-actions"
                data-form="accept-empty"
              >
                <p>
                  文件是你自己清空的，才点下面的按钮：Raindown
                  会再看一遍，仍然是空的就存成一个空版本。以前存下的版本都还在，不会删。
                </p>
                <button type="submit" className="btn danger">
                  确实清空了
                </button>
              </form>
            ) : null}
          </section>
          {root === undefined ? null : (
            <Skips
              skips={o.skipped}
              state={botState(o)}
              succeeded={o.status.last_success_at !== null}
            />
          )}
          {archived ? (
            <>
              <section data-section="files">
                <h2>现在存着的文件</h2>
                {model.files.length === 0 ? (
                  <p className="empty-note">
                    {o.head
                      ? '最近一版里没有文件，以前的在下面的“历史版本”里。'
                      : '还没有存下文件。'}
                  </p>
                ) : (
                  <details>
                    <summary>{model.files.length} 个文件</summary>
                    <ul className="bot-files">
                      {model.files.map((f) => (
                        <li key={f.path}>
                          <code>{f.path}</code> <span className="sid">{sizeText(f.bytes)}</span>
                        </li>
                      ))}
                    </ul>
                  </details>
                )}
              </section>
              <ListsSection lists={model.lists} />
              <section id="history" data-section="history">
                <h2>历史版本</h2>
                {root !== undefined && history && history.versions.length > 0 ? (
                  <p className="help">
                    有文件被改坏了，就点进改坏之前的那一版，把它退回到那时的样子。
                  </p>
                ) : null}
                {history === null ? (
                  <p className="empty-note">历史版本暂时读不出来，请稍后刷新再看。</p>
                ) : history.versions.length === 0 ? (
                  <p className="empty-note">还没有存下任何版本。</p>
                ) : (
                  <ul className="samples">
                    {history.versions.map((v, i) => (
                      <li key={v.commit} data-version={v.commit}>
                        <a href={versionHref(id, v.commit)}>
                          <RestoredFrom version={v} />
                          {versionText(v, !history.more && i === history.versions.length - 1)}
                        </a>
                        <span className="meta">
                          <Time iso={v.at} now={now} />
                        </span>
                      </li>
                    ))}
                  </ul>
                )}
                {history && (history.older || history.more) ? (
                  <p className="lead-actions section-actions">
                    {history.older ? (
                      <a
                        className="btn secondary small"
                        href={`${botHref(id)}#history`}
                        data-page="newest"
                      >
                        回到最新的
                      </a>
                    ) : null}
                    {history.more ? (
                      <a
                        className="btn secondary small"
                        href={`${botHref(id)}?before=${history.versions.at(-1)?.commit}#history`}
                        data-page="older"
                      >
                        更早的版本
                      </a>
                    ) : null}
                  </p>
                ) : null}
              </section>
            </>
          ) : null}
        </main>
      </body>
    </Shell>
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
  return (
    <Shell title={`${name} 改了什么 · Raindown`}>
      <body>
        <TopBar current="roles" />
        <main className="task-page bot-page" data-bot-id={id} data-version={version.commit}>
          <Crumbs
            trail={[
              { label: '角色', href: '/ui/roles' },
              { label: 'bot 的存档', href: BOTS_ANCHOR },
              { label: name, href: botHref(id) },
              { label: '这一版改了什么' },
            ]}
          />
          <h1>这一版改了什么</h1>
          <p className="source-facts">
            <AbsoluteTime iso={version.at} /> 存下 · <RestoredFrom version={version} />
            {versionText(version)}
          </p>
          {model.restorable ? (
            <p className="lead-actions">
              <a className="btn secondary" href={restoreHref(id, version.commit)}>
                把文件退回到这一版
              </a>
            </p>
          ) : null}
          {files.length + model.lists.length > 0 ? (
            <p className="help">行首“+”是加上的，“−”是删掉的，没有记号的是没变的。</p>
          ) : null}
          {cut ? (
            <p className="page-notice" data-cut>
              这一版内容太多，下面没有显示全。要看完整的，用下面的命令把它取出来。
            </p>
          ) : null}
          <details data-export open={cut}>
            <summary>把这一版取到一个文件夹</summary>
            <p>
              在终端里运行下面这行。这一版的全部文件会放进
              ~/bot-copy（可以换成别的空文件夹），不会改动 bot 现在的文件。
            </p>
            <pre className="cmd">{`raindown bot export ${id} --version ${version.commit} --to ~/bot-copy`}</pre>
          </details>
          {files.map((f) => (
            <section key={f.path} data-file data-change={f.change}>
              <h2 className="bot-path">{f.path}</h2>
              <p className="meta">
                {CHANGE_TEXT[f.change](f)}
                {f.hunks === null
                  ? '（内容没有显示）'
                  : f.truncated
                    ? '（只显示了前面一部分）'
                    : ''}
              </p>
              {(f.hunks ?? []).map((rows, i) => (
                <Fragment key={i}>
                  {i > 0 ? <p className="help">⋯ 中间没变的行省略了</p> : null}
                  <DiffLines rows={rows} />
                </Fragment>
              ))}
            </section>
          ))}
          <ListChanges
            lists={model.lists}
            command={`raindown bot diff ${id} --version ${version.commit}`}
          />
        </main>
      </body>
    </Shell>
  )
}
