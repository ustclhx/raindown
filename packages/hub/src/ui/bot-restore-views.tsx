import {
  BOT_APPEND_ONLY_WHY,
  BOT_LEFT_FOLDER_WHY,
  BOT_LEFTOVER_HOW,
  BOT_LEFTOVER_TITLE,
  BOT_NOT_EXECUTABLE_WHY,
  BOT_ORIGINALS_KEPT_WHY,
  BOT_ORIGINALS_UNSAVED_HOW,
  BOT_SECRET_NAME_TITLE,
  BOT_SECRET_NAME_WHY,
  type BotRestoreBlock,
  type BotRestored,
  type BotRestoreFile,
  type BotRestoreList,
  botOriginalsHint,
  botRestoreBlockText,
} from '@raindown/core'
import {
  Alert,
  Button,
  ButtonLink,
  Card,
  CardContent,
  CardHeader,
  Checkbox,
  type DiffRow,
  EmptyState,
  KeyValue,
  MetaLine,
  PageBody,
  PageHeader,
  RadioGroup,
  Section,
  sectionCrumb,
} from '@raindown/ui'
import { type FC, Fragment, type ReactNode } from 'react'
import { RestoreLists } from './bot-list-views.tsx'
import { Changes, Path, Paths } from './bot-parts.tsx'
import { botHref, restoreHref, versionHref } from './bot-views.tsx'
import { AbsoluteTime } from './page.tsx'
import { SitePage } from './shell.tsx'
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
  /** 要改的是哪个文件夹；没登记时为 null。 */
  root: string | null
}

export interface RestoreModel extends Common {
  base: string
  files: RestoreFileModel[]
  /** 那一版有、最近存下的没有的平台清单内容；和清单无关的 bot 为 null。 */
  lists: BotRestoreList[] | null
  leftover: string | null
  notice: string | null
}

const RestoreShell: FC<{
  model: Common
  title: string
  actions?: ReactNode
  children?: ReactNode
}> = ({ model: { id, name, commit, at }, title, actions, children }) => (
  <SitePage
    current="roles"
    title="退回"
    tabTitle={`${title} · ${name}`}
    crumbs={[
      sectionCrumb('roles'),
      { label: name, href: botHref(id) },
      { label: '这一版', href: versionHref(id, commit) },
    ]}
    actions={actions}
  >
    <PageBody>
      <PageHeader
        title={title}
        meta={
          <MetaLine
            who={name}
            time={
              <>
                <AbsoluteTime iso={at} /> 存下的那一版
              </>
            }
          />
        }
      />
      {children}
    </PageBody>
  </SitePage>
)

const BackToBot: FC<{ model: Common; primary?: boolean }> = ({ model, primary = false }) => (
  <ButtonLink variant={primary ? 'primary' : 'outline'} href={botHref(model.id)}>
    回到这个 bot
  </ButtonLink>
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
  return groups.map((g) => (
    <Fragment key={g.after ?? 'end'}>
      <span className="text-note text-muted-foreground">{whereText(g.after)}：</span>
      {g.lines.map((l) => (
        <Checkbox
          key={l.line}
          name="line"
          value={`${f.index}:${l.line}`}
          defaultChecked={f.picked.has(l.line)}
          label={<code className="font-mono whitespace-pre-wrap wrap-anywhere">{l.text}</code>}
        />
      ))}
    </Fragment>
  ))
}

const Choices: FC<{ file: RestoreFileModel }> = ({ file: f }) => {
  const name = `mode.${f.index}`
  if (!f.whole) {
    return (
      <>
        <p className="text-note text-muted-foreground">
          {BOT_APPEND_ONLY_WHY}。现在多出来的内容，要到平台上去掉。
        </p>
        {f.lines.length === 0 ? (
          <p>没有能补的行。</p>
        ) : (
          <fieldset className="flex min-w-0 flex-col gap-2">
            <legend className="mb-1.5 font-medium">选要补回来的行</legend>
            <LineChoices file={f} />
          </fieldset>
        )}
      </>
    )
  }
  if (f.lines.length === 0) {
    return (
      <Checkbox
        name={name}
        value="whole"
        defaultChecked={f.mode === 'whole'}
        label={f.state === 'missing' ? '放回这个文件' : '整份换成那一版'}
      />
    )
  }
  return (
    <div className="flex min-w-0 flex-col">
      <RadioGroup
        name={name}
        legend={<span className="sr-only">怎么处理这个文件</span>}
        defaultValue={f.mode === null ? '' : f.mode}
        options={[
          { value: '', label: '不退回' },
          { value: 'whole', label: '整份换成那一版' },
          { value: 'lines', label: '只补缺的行，现在的内容都留着', mark: 'lines' },
        ]}
      />
      <fieldset
        data-lines=""
        className="flex min-w-0 flex-col gap-2 pt-2 pl-6 without-lines:hidden"
      >
        <legend className="sr-only">选要补回来的行</legend>
        <LineChoices file={f} />
      </fieldset>
    </div>
  )
}

/** 名字像是有密钥的那一条：不写名字，也没有可选的。 */
const SecretNameCard: FC = () => (
  <article data-file="" data-blocked="secret">
    <Card>
      <CardHeader title={BOT_SECRET_NAME_TITLE} />
      <CardContent>{BOT_SECRET_NAME_WHY}。</CardContent>
    </Card>
  </article>
)

const count = (hunks: DiffRow[][], op: DiffRow['op']) =>
  hunks.flat().filter((r) => r.op === op).length

/** 多几行、少几行；没有的那一边不写，两边都没有就只有开头。 */
const summaryOf = (lead: string, hunks: DiffRow[][], add: string, del: string) => {
  const parts = [[add, count(hunks, 'add')] as const, [del, count(hunks, 'del')] as const].flatMap(
    ([verb, n]) => (n > 0 ? [`${verb} ${n} 行`] : []),
  )
  return parts.length > 0 ? `${lead}（${parts.join('，')}）` : lead
}

const FileCard: FC<{ file: RestoreFileModel; action: string }> = ({ file: f, action }) => (
  <article id={`f-${f.index}`} data-file="" data-state={f.state} data-blocked={f.blocked}>
    <Card>
      <CardHeader
        title={<Path>{f.path}</Path>}
        // 不能选的没有比过内容，只写原因。
        description={
          f.blocked
            ? undefined
            : f.state === 'missing'
              ? '现在没有这个文件'
              : '现在的内容和那一版不同'
        }
      />
      <CardContent className="flex flex-col gap-3">
        {f.blocked ? (
          <p>
            不能退回：
            <WebText text={botRestoreBlockText(f.blocked)} />。
          </p>
        ) : (
          <>
            <Changes
              hunks={f.hunks}
              label={f.path}
              summary={
                f.state === 'missing'
                  ? `看那一版的内容（${count(f.hunks, 'add')} 行）`
                  : summaryOf('看不同的地方', f.hunks, '那一版多', '现在多')
              }
            />
            {f.problem ? (
              <p role="alert" className="text-destructive">
                {f.problem}
              </p>
            ) : null}
            {f.cut ? (
              <div className="flex flex-col items-start gap-2">
                <p>内容太长，没有显示全，看全以后才能选。</p>
                <Button
                  size="sm"
                  name="do"
                  value={`expand:${f.index}`}
                  formAction={`${action}#f-${f.index}`}
                >
                  看全这个文件
                </Button>
              </div>
            ) : (
              <Choices file={f} />
            )}
          </>
        )}
      </CardContent>
    </Card>
  </article>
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

const FORM = 'restore-form'

export const RestorePage: FC<{ model: RestoreModel }> = ({ model }) => {
  const action = restoreHref(model.id, model.commit)
  const choosable = model.files.some((f) => !f.blocked && (f.whole || f.lines.length > 0))
  return (
    <RestoreShell
      model={model}
      title="把文件退回到这一版"
      actions={
        choosable ? (
          <Button variant="primary" form={FORM} name="do" value="review">
            下一步
          </Button>
        ) : null
      }
    >
      {model.notice ? <Alert variant="danger" title={model.notice} /> : null}
      {model.leftover ? (
        <Alert variant="waiting" title={BOT_LEFTOVER_TITLE}>
          在 <Path>{model.leftover}</Path>。{BOT_LEFTOVER_HOW}。
        </Alert>
      ) : null}
      {model.files.length === 0 ? (
        <EmptyState
          kind="empty"
          title="没有要退回的"
          action={<BackToBot model={model} />}
          data-restore="none"
        >
          那一版里的文件现在都在，内容也一样。
        </EmptyState>
      ) : (
        <form
          id={FORM}
          method="post"
          action={action}
          data-form="restore"
          className="flex min-w-0 flex-col gap-4 text-body"
        >
          <div className="flex flex-col gap-1">
            <p>
              {choosable
                ? '下面是那一版里有、现在没有或者不同的文件。选要退回的，下一步还会让你确认；没选的不会动。'
                : '下面这些都不能退回，原因写在各自下面。'}
              {choosable && model.files.some((f) => f.blocked)
                ? '不能退回的也列出来了，写明了原因。'
                : ''}
            </p>
            {model.files.some((f) => f.hunks.length > 0) ? (
              <p className="text-note text-muted-foreground">
                行首“+”是那一版有、现在没有的，“−”是现在有、那一版没有的。
              </p>
            ) : null}
          </div>
          <Carried model={model} />
          {model.files.map((f) =>
            f.path === '' ? (
              <SecretNameCard key={f.index} />
            ) : (
              <FileCard key={f.index} file={f} action={action} />
            ),
          )}
        </form>
      )}
      {model.lists ? <RestoreLists lists={model.lists} /> : null}
    </RestoreShell>
  )
}

// ---------- 确认 ----------

/** 一个文件现在是什么样、退回后变成什么样。 */
function outcomeText(f: RestoreFileModel): string {
  if (f.mode === 'lines') return `补上 ${f.picked.size} 行，现在的内容都留着`
  if (f.state === 'missing') return '现在没有这个文件，会放回来'
  const gone = count(f.hunks, 'del')
  return `整份换成那一版${gone > 0 ? `，现在有、那一版没有的 ${gone} 行会去掉` : ''}`
}

/** 退错了怎么办，只写选了的那几种：退回从不删文件，也去不掉只能补行的文件里的行。 */
const Undo: FC<{ chosen: readonly RestoreFileModel[] }> = ({ chosen }) => {
  const now = chosen.filter((f) => f.state === 'differs')
  const stuck = now.filter((f) => !f.whole)
  return (
    <div data-undo="" className="flex min-w-0 flex-col gap-1 wrap-anywhere">
      {now.length > stuck.length ? <p>改掉的内容在历史版本里都有，能再退回来。</p> : null}
      {stuck.length > 0 ? (
        <p>
          {stuck.map((f, i) => (
            <Fragment key={f.index}>
              {i > 0 ? '、' : ''}
              <Path>{f.path}</Path>
            </Fragment>
          ))}{' '}
          补上的行 Raindown 去不掉，要到平台上删。
        </p>
      ) : null}
      {chosen.length > now.length ? (
        <p>放回来的文件 Raindown 不会删，不要了请自己从 bot 的文件夹里移走。</p>
      ) : null}
    </div>
  )
}

const ConfirmCard: FC<{ file: RestoreFileModel }> = ({ file: f }) => {
  const lines = f.lines.filter((l) => f.picked.has(l.line))
  return (
    <article data-file="">
      <Card>
        <CardHeader title={<Path>{f.path}</Path>} level={3} />
        <CardContent className="flex flex-col gap-3">
          <p>{outcomeText(f)}。</p>
          <input type="hidden" name={`mode.${f.index}`} value={f.mode ?? ''} />
          {f.mode === 'whole' ? (
            <Changes
              hunks={f.hunks}
              label={f.path}
              summary={
                f.state === 'missing'
                  ? `看放回的内容（${count(f.hunks, 'add')} 行）`
                  : summaryOf('看会变的地方', f.hunks, '加回', '去掉')
              }
            />
          ) : (
            <>
              <Changes
                hunks={[lines.map((l) => ({ op: 'add', text: l.text, noEol: false }))]}
                label={f.path}
              />
              {lines.map((l) => (
                <input key={l.line} type="hidden" name="line" value={`${f.index}:${l.line}`} />
              ))}
            </>
          )}
        </CardContent>
      </Card>
    </article>
  )
}

export const RestoreConfirmPage: FC<{ model: RestoreModel }> = ({ model }) => {
  const chosen = model.files.filter((f) => f.mode !== null)
  return (
    <RestoreShell model={model} title={`确认退回 ${chosen.length} 个文件`}>
      <form
        method="post"
        action={restoreHref(model.id, model.commit)}
        data-form="restore-confirm"
        className="flex min-w-0 flex-col gap-6 text-body"
      >
        <Carried model={model} />
        <KeyValue
          items={[
            {
              label: '会改',
              value: (
                <>
                  {model.name} 的文件夹
                  {model.root === null ? null : (
                    <>
                      {' '}
                      <Path>{model.root}</Path>
                    </>
                  )}
                  ，只动下面 {chosen.length} 个文件
                </>
              ),
            },
            { label: '不会改', value: model.lists ? '平台上的日程、工具这些' : null },
            { label: '退错了', value: <Undo chosen={chosen} /> },
          ]}
        />
        <Section title="这些文件会变">
          {chosen.map((f) => (
            <ConfirmCard key={f.index} file={f} />
          ))}
        </Section>
        <Alert variant="waiting" title="请等 bot 停下手上的活再点">
          它要是正在写这些文件，刚写的内容可能会丢。点一次就好，可能要等十几秒。
        </Alert>
        <div className="flex flex-wrap gap-2">
          <Button variant="primary" name="do" value="write">
            退回这 {chosen.length} 个文件
          </Button>
          <Button name="do" value="edit">
            回去重选
          </Button>
        </div>
      </form>
    </RestoreShell>
  )
}

// ---------- 结果 ----------

const Originals: FC<{ at: string }> = ({ at }) => (
  <>
    <Path>{at}</Path>
    {botOriginalsHint(at)}
  </>
)

export const RestoreDonePage: FC<{ model: Common & { done: BotRestored } }> = ({ model }) => {
  const { done } = model
  return (
    <RestoreShell model={model} title={`已经放回 ${done.files.length} 个文件`}>
      {done.saved === 'failed' ? (
        <Alert variant="waiting" title="文件都放回了，只是还没存成新的一版">
          稍后会自动再存，不用重做。
          {done.originals === null ? null : (
            <>
              换之前的原件在 <Originals at={done.originals} />。{BOT_ORIGINALS_UNSAVED_HOW}。
            </>
          )}
        </Alert>
      ) : (
        <Alert
          variant="done"
          title={
            done.saved === 'new'
              ? '放回后的样子已经存成新的一版'
              : '放回后和最近存的一版一样，没有另存'
          }
        />
      )}
      {done.saved !== 'failed' && done.originals !== null ? (
        <Alert variant="waiting" title="有原件要你看一眼">
          {BOT_ORIGINALS_KEPT_WHY}：<Originals at={done.originals} />
        </Alert>
      ) : null}
      <Section title="放回的文件" data-section="restored" data-saved={done.saved}>
        <p className="text-body text-muted-foreground">每个都重新读出来核对过，和你选的一样。</p>
        <Paths paths={done.files} />
      </Section>
      {done.not_executable.length > 0 ? (
        <Section title="可能要你加执行权限" data-section="not-executable">
          <p className="text-body text-muted-foreground">{BOT_NOT_EXECUTABLE_WHY}：</p>
          <Paths paths={done.not_executable} />
        </Section>
      ) : null}
      <div>
        <BackToBot model={model} primary />
      </div>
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
    <div data-section="failed" data-code={model.code} className="flex min-w-0 flex-col gap-4">
      {model.partial ? (
        <>
          <Alert variant="danger" title="换到一半出错了，下面这些文件没能恢复，别的都恢复了">
            多半是 bot 同时写了它们，为了不弄丢新内容，Raindown 没有覆盖。请先让 bot
            停下，核对下面列出的文件，处理完再删掉放原件的文件夹。
          </Alert>
          <Section title="没恢复的文件">
            <Paths paths={model.partial.left} />
          </Section>
          <Section title="原件在哪">
            <p className="text-body wrap-anywhere">
              <Originals at={model.partial.originals} />。{BOT_LEFT_FOLDER_WHY}。
            </p>
          </Section>
        </>
      ) : (
        <p role="alert" className="text-body wrap-anywhere">
          <WebText text={model.message} />
        </p>
      )}
    </div>
    <div className="flex flex-wrap gap-2">
      {model.partial ? null : (
        <ButtonLink variant="primary" href={restoreHref(model.id, model.commit)}>
          重新看一遍
        </ButtonLink>
      )}
      <BackToBot model={model} />
    </div>
  </RestoreShell>
)
