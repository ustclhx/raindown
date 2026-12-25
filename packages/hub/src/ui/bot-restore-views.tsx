import {
  BOT_APPEND_ONLY_WHY,
  BOT_LEFT_FOLDER_WHY,
  BOT_NOT_EXECUTABLE_WHY,
  BOT_ORIGINALS_KEPT_WHY,
  BOT_SECRET_NAME_TITLE,
  BOT_SECRET_NAME_WHY,
  type BotRestoreBlock,
  type BotRestored,
  type BotRestoreFile,
  type BotRestoreList,
  botOriginalsHint,
  botRestoreBlockText,
} from '@raindown/core'
import { type FC, Fragment, type ReactNode } from 'react'
import { RestoreLists } from './bot-list-views.tsx'
import { BOTS_ANCHOR, botHref, restoreHref, versionHref } from './bot-views.tsx'
import { DiffLines, type DiffRow } from './kb-review-views.tsx'
import { AbsoluteTime, Crumbs, Shell } from './page.tsx'
import { TopBar } from './task-shared.tsx'
import { WebText } from './wording.tsx'

/**
 * 把 bot 的文件退回到某一版（add-bot-restore D6）：看会带回什么并选、确认、结果，另有没做成的几种。
 *
 * 给不懂技术的人：什么都不预先选中，不能选的写明原因，没看全的先看全才能选。全部是普通表单，不用脚本；
 * 模型里的文字已在路由中遮蔽过，这里只用 JSX 默认转义输出。
 */

/** 怎么退回一个文件：整份换，或只补选中的行（那一版里的行号）。 */
export type RestoreMode = 'whole' | 'lines'

export interface RestoreFileModel {
  /** 在这次比对结果里的序号；表单用它，不用文件名。 */
  index: number
  path: string
  state: BotRestoreFile['state']
  blocked: BotRestoreBlock | null
  whole: boolean
  lines: BotRestoreFile['lines']
  hunks: DiffRow[][]
  /** 没看全：先展开，才能选。 */
  cut: boolean
  /** 已经展开看全过。 */
  seen: boolean
  mode: RestoreMode | null
  picked: ReadonlySet<number>
  problem: string | null
}

interface Common {
  id: string
  name: string
  commit: string
  /** 那一版是什么时候存的。 */
  at: string
}

export interface RestoreModel extends Common {
  base: string
  files: RestoreFileModel[]
  /** 那一版有、最近存下的没有的平台清单内容；和清单无关的 bot 为 null。 */
  lists: BotRestoreList[] | null
  leftover: string | null
  notice: string | null
}

const RestoreShell: FC<{ model: Common; title: string; children?: ReactNode }> = ({
  model: { id, name, commit },
  title,
  children,
}) => (
  <Shell title={`${title} · ${name} · Raindown`}>
    <body>
      <TopBar current="roles" />
      <main className="task-page bot-page" data-bot-id={id} data-version={commit}>
        <Crumbs
          trail={[
            { label: '角色', href: '/ui/roles' },
            { label: 'bot 的存档', href: BOTS_ANCHOR },
            { label: name, href: botHref(id) },
            { label: '这一版', href: versionHref(id, commit) },
            { label: '退回' },
          ]}
        />
        <h1>{title}</h1>
        {children}
      </main>
    </body>
  </Shell>
)

const BackToBot: FC<{ id: string }> = ({ id }) => (
  <a className="btn secondary" href={botHref(id)}>
    回到这个 bot 的存档
  </a>
)

// ---------- 看和选 ----------

const whereText = (after: number | null) =>
  after === null ? '放在文件末尾' : `放在现在的第 ${after} 行后面`

/** 能补的行，按要放的位置分组。 */
const LineChoices: FC<{ file: RestoreFileModel }> = ({ file: f }) => {
  const groups: { after: number | null; lines: RestoreFileModel['lines'] }[] = []
  for (const l of f.lines) {
    const last = groups.at(-1)
    if (last && last.after === l.after) last.lines.push(l)
    else groups.push({ after: l.after, lines: [l] })
  }
  return (
    <div data-lines>
      {groups.map((g) => (
        <Fragment key={g.after ?? 'top'}>
          <span className="help">{whereText(g.after)}：</span>
          {g.lines.map((l) => (
            <label key={l.line}>
              <input
                type="checkbox"
                name="line"
                value={`${f.index}:${l.line}`}
                defaultChecked={f.picked.has(l.line)}
              />
              <code>{l.text}</code>
            </label>
          ))}
        </Fragment>
      ))}
    </div>
  )
}

const Choices: FC<{ file: RestoreFileModel }> = ({ file: f }) => {
  const name = `mode.${f.index}`
  if (!f.whole) {
    return (
      <>
        <p className="help">{BOT_APPEND_ONLY_WHY}。现在多出来的内容，要到平台上去掉。</p>
        {f.lines.length === 0 ? (
          <p>没有能补的行。</p>
        ) : (
          <fieldset className="choose">
            <legend>选要补回来的行</legend>
            <LineChoices file={f} />
          </fieldset>
        )}
      </>
    )
  }
  if (f.lines.length === 0) {
    return (
      <div className="choose">
        <label>
          <input type="checkbox" name={name} value="whole" defaultChecked={f.mode === 'whole'} />
          {f.state === 'missing' ? '放回这个文件' : '整份换成那一版'}
        </label>
      </div>
    )
  }
  return (
    <fieldset className="choose">
      <legend className="sr-only">怎么处理这个文件</legend>
      <label>
        <input type="radio" name={name} value="" defaultChecked={f.mode === null} />
        不动
      </label>
      <label>
        <input type="radio" name={name} value="whole" defaultChecked={f.mode === 'whole'} />
        整份换成那一版
      </label>
      <label>
        <input type="radio" name={name} value="lines" defaultChecked={f.mode === 'lines'} />
        只补缺的行，现在的内容都留着
      </label>
      <LineChoices file={f} />
    </fieldset>
  )
}

/** 名字像是有密钥的那一条：不写名字，也没有可选的。 */
const SecretNameCard: FC = () => (
  <section data-file data-blocked="secret">
    <h2>{BOT_SECRET_NAME_TITLE}</h2>
    <p>{BOT_SECRET_NAME_WHY}。</p>
  </section>
)

const FileCard: FC<{ file: RestoreFileModel; action: string }> = ({ file: f, action }) => (
  <section id={`f-${f.index}`} data-file data-state={f.state} data-blocked={f.blocked}>
    <h2 className="bot-path">{f.path}</h2>
    <p className="meta">{f.state === 'missing' ? '现在没有这个文件' : '现在的内容和那一版不同'}</p>
    {f.blocked ? (
      <p>
        不能退回：
        <WebText text={botRestoreBlockText(f.blocked)} />。
      </p>
    ) : (
      <>
        {f.hunks.map((rows, i) => (
          <Fragment key={i}>
            {i > 0 ? <p className="help">⋯ 中间没变的行省略了</p> : null}
            <DiffLines rows={rows} />
          </Fragment>
        ))}
        {f.problem ? (
          <p className="field-problems" role="alert">
            {f.problem}
          </p>
        ) : null}
        {f.cut ? (
          <p className="lead-actions">
            内容太长，没有显示全，看全以后才能选。
            <button
              type="submit"
              className="btn secondary small"
              name="do"
              value={`expand:${f.index}`}
              formAction={`${action}#f-${f.index}`}
            >
              看全这个文件
            </button>
          </p>
        ) : (
          <Choices file={f} />
        )}
      </>
    )}
  </section>
)

/** 已经展开过的、比对时的编号：每一步都带着，回头改时选过的还在。 */
const Carried: FC<{ model: RestoreModel }> = ({ model }) => (
  <>
    <input type="hidden" name="base" value={model.base} />
    {model.files
      .filter((f) => f.seen)
      .map((f) => (
        <input key={f.index} type="hidden" name="seen" value={String(f.index)} />
      ))}
  </>
)

export const RestorePage: FC<{ model: RestoreModel }> = ({ model }) => {
  const action = restoreHref(model.id, model.commit)
  const choosable = model.files.some((f) => !f.blocked && (f.whole || f.lines.length > 0))
  return (
    <RestoreShell model={model} title="把文件退回到这一版">
      <p className="source-facts">
        <AbsoluteTime iso={model.at} /> 存下的样子
      </p>
      {model.notice ? (
        <p className="page-notice" role="alert">
          {model.notice}
        </p>
      ) : null}
      {model.leftover ? (
        <p className="page-notice" data-leftover>
          上次退回没做完，换之前的原件在 <code>{model.leftover}</code>
          。请先打开看看有没有要放回去的，处理完再删掉这个文件夹。Raindown 不会自动放回去。
        </p>
      ) : null}
      {model.lists ? <RestoreLists lists={model.lists} /> : null}
      {model.files.length === 0 ? (
        <>
          <p>那一版里的文件现在都在，内容也一样，没有要退回的。</p>
          <p className="lead-actions">
            <BackToBot id={model.id} />
          </p>
        </>
      ) : (
        <form method="post" action={action} data-form="restore">
          <p>
            下面是那一版里有、现在没有或者不同的文件。选要退回的，下一步还会让你确认；没选的不会动。
          </p>
          <p className="help">行首“+”是那一版有、现在没有的，“−”是现在有、那一版没有的。</p>
          <Carried model={model} />
          {model.files.map((f) =>
            f.path === '' ? (
              <SecretNameCard key={f.index} />
            ) : (
              <FileCard key={f.index} file={f} action={action} />
            ),
          )}
          {choosable ? (
            <button type="submit" className="btn primary" name="do" value="review">
              下一步
            </button>
          ) : null}
        </form>
      )}
    </RestoreShell>
  )
}

// ---------- 确认 ----------

export const RestoreConfirmPage: FC<{ model: RestoreModel }> = ({ model }) => {
  const chosen = model.files.filter((f) => f.mode !== null)
  return (
    <RestoreShell model={model} title={`确认退回 ${chosen.length} 个文件`}>
      <form method="post" action={restoreHref(model.id, model.commit)} data-form="restore-confirm">
        <Carried model={model} />
        {chosen.map((f) => {
          const lines = f.lines.filter((l) => f.picked.has(l.line))
          const gone = f.hunks.flat().filter((r) => r.op === 'del').length
          return (
            <section key={f.index} data-file>
              <h2 className="bot-path">{f.path}</h2>
              <input type="hidden" name={`mode.${f.index}`} value={f.mode ?? ''} />
              {f.mode === 'whole' ? (
                <p>
                  {f.state === 'missing'
                    ? '放回这个文件。'
                    : `整份换成那一版${gone > 0 ? `，现在有、那一版没有的 ${gone} 行会去掉` : ''}。`}
                </p>
              ) : (
                <>
                  <p>补上 {lines.length} 行，现在的内容都留着：</p>
                  <DiffLines rows={lines.map((l) => ({ op: 'add', text: l.text, noEol: false }))} />
                  {lines.map((l) => (
                    <input key={l.line} type="hidden" name="line" value={`${f.index}:${l.line}`} />
                  ))}
                </>
              )}
            </section>
          )
        })}
        <p className="page-notice">
          请等 bot 停下手上的活再点。它要是正在写这些文件，刚写的内容可能会丢。
        </p>
        <p>
          换之前，Raindown
          会先把现在的样子存成一版，换错了还能再退回来。点一次就好，可能要等十几秒。
        </p>
        <p className="lead-actions">
          <button type="submit" className="btn primary" name="do" value="write">
            退回这 {chosen.length} 个文件
          </button>
          <button type="submit" className="btn secondary" name="do" value="edit">
            回去改
          </button>
        </p>
      </form>
    </RestoreShell>
  )
}

// ---------- 结果 ----------

const Paths: FC<{ paths: readonly string[] }> = ({ paths }) => (
  <ul className="bot-files">
    {paths.map((p) => (
      <li key={p}>
        <code>{p}</code>
      </li>
    ))}
  </ul>
)

const Originals: FC<{ at: string }> = ({ at }) => (
  <>
    <code>{at}</code>
    {botOriginalsHint(at)}
  </>
)

export const RestoreDonePage: FC<{ model: Common & { done: BotRestored } }> = ({ model }) => {
  const { done } = model
  return (
    <RestoreShell model={model} title={`已经放回 ${done.files.length} 个文件`}>
      <section data-section="restored" data-saved={done.saved}>
        <p>每个都重新读出来核对过，和你选的一样：</p>
        <Paths paths={done.files} />
      </section>
      {done.not_executable.length > 0 ? (
        <section data-section="not-executable">
          <p>{BOT_NOT_EXECUTABLE_WHY}：</p>
          <Paths paths={done.not_executable} />
        </section>
      ) : null}
      {done.saved === 'failed' ? (
        <p className="page-notice">
          放回后的样子还没存成一版，稍后会自动再存，不用重做。换之前的原件在{' '}
          <Originals at={done.originals ?? ''} />
          ，等历史版本里出现新的一版，再删掉这个文件夹。
        </p>
      ) : (
        <p>
          {done.saved === 'new'
            ? '放回后的样子已经存成新的一版。'
            : '放回后和最近存的一版一样，没有另存。'}
        </p>
      )}
      {done.saved !== 'failed' && done.originals !== null ? (
        <p className="page-notice">
          {BOT_ORIGINALS_KEPT_WHY}：<Originals at={done.originals} />
        </p>
      ) : null}
      <p className="lead-actions">
        <BackToBot id={model.id} />
      </p>
    </RestoreShell>
  )
}

export interface RestoreFailedModel extends Common {
  code: string
  title: string
  message: string
  /** 没能全部恢复时：哪些文件、现场留在哪个文件夹。 */
  partial: { left: string[]; originals: string } | null
}

export const RestoreFailedPage: FC<{ model: RestoreFailedModel }> = ({ model }) => (
  <RestoreShell model={model} title={model.title}>
    <section data-section="failed" data-code={model.code}>
      {model.partial ? (
        <>
          <p>换到一半出错了，下面这些文件没能恢复成换之前的样子，别的都恢复了：</p>
          <Paths paths={model.partial.left} />
          <p>
            多半是 bot 同时写了它们，Raindown 没有去盖。现场都留在{' '}
            <Originals at={model.partial.originals} />。{BOT_LEFT_FOLDER_WHY}。请先让 bot
            停下，核对上面列出的文件，处理完再删掉这个文件夹。
          </p>
        </>
      ) : (
        <p role="alert">
          <WebText text={model.message} />
        </p>
      )}
    </section>
    <p className="lead-actions">
      {model.partial ? null : (
        <a className="btn primary" href={restoreHref(model.id, model.commit)}>
          重新看一遍
        </a>
      )}
      <BackToBot id={model.id} />
    </p>
  </RestoreShell>
)
