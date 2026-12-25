import {
  type BotArchiveService,
  type BotListItem,
  type BotRestoreChoice,
  type BotRestorePlan,
  botRestorePartial,
  ok,
  type Result,
} from '@raindown/core'
import type { Context } from 'hono'
import { statusOf } from '../ledger/routes.ts'
import {
  RestoreConfirmPage,
  RestoreDonePage,
  RestoreFailedPage,
  type RestoreFileModel,
  type RestoreMode,
  type RestoreModel,
  RestorePage,
} from './bot-restore-views.tsx'
import { COMMIT_RE, DIFF_CHARS_MAX, DIFF_LINES_MAX, type Failure } from './bot-routes.tsx'
import { type FormValues, formValue, readLimitedForm } from './forms.ts'
import type { UiGate } from './task-routes.tsx'

/**
 * 恢复 bot 文件的网页（add-bot-restore D6）。看和选、展开、确认、回去改、写都提交到同一个地址，按钮的 `do` 说明要做哪一步；
 * 每一步都重新比对，`base` 变了就从头看，所以页面上不留状态，关掉脚本也能用。会不会写坏由 core 把关，这里只管让人看全再选。
 */

export interface BotRestorePagesDeps {
  bots: BotArchiveService
  gate: UiGate
  /** 遮蔽密钥与控制字符。 */
  out: (text: string) => string
  shownItem: (item: BotListItem) => BotListItem
  failed: (c: Context, title: string, error: Failure) => Response | Promise<Response>
  versionNotFound: (c: Context) => Response | Promise<Response>
}

/** 选中的行多时表单也只有编号；再多就请他分几次。 */
const FORM_MAX_BYTES = 512 * 1024
const FORM_PARTS_MAX = 50_000

const CHANGED = 'bot 的文件或登记在你看过之后变了。下面是最新的，请重新选。'
const OP = { added: 'add', deleted: 'del', same: 'same' } as const

/** 表单里的选择；还没核对过，序号和行号可能是编的。 */
interface Picked {
  seen: ReadonlySet<number>
  mode: (index: number) => string | undefined
  lines: ReadonlyMap<number, ReadonlySet<number>>
}
const NOTHING: Picked = { seen: new Set(), mode: () => undefined, lines: new Map() }

function pickedOf(form: FormValues): Picked {
  const lines = new Map<number, Set<number>>()
  for (const value of form.get('line') ?? []) {
    const m = /^(\d{1,6}):(\d{1,7})$/.exec(value)
    if (!m) continue
    const index = Number(m[1])
    const set = lines.get(index) ?? new Set()
    lines.set(index, set.add(Number(m[2])))
  }
  return {
    seen: new Set((form.get('seen') ?? []).map(Number)),
    mode: (index) => formValue(form, `mode.${index}`),
    lines,
  }
}

export function createBotRestorePages({
  bots,
  gate,
  out,
  shownItem,
  failed,
  versionNotFound,
}: BotRestorePagesDeps) {
  /** 名字和那一版的时间；没有这个 bot 或这一版时直接给出那一页。 */
  async function versionOf(c: Context, id: string, commit: string) {
    if (!COMMIT_RE.test(commit)) return { stop: await versionNotFound(c) }
    const shown = await bots.show(id)
    if (!shown.ok) return { stop: await failed(c, '看不了这个 bot 的存档', shown.error) }
    const diff = await bots.diff(id, commit)
    if (!diff.ok) {
      const gone = statusOf(diff.error.code, diff.error.kind) === 404
      return {
        stop: await (gone ? versionNotFound(c) : failed(c, '看不了这一版', diff.error)),
      }
    }
    return {
      of: {
        id,
        commit,
        name: out(shown.data.bot.name),
        at: diff.data.version.at,
        root: shown.data.bot.root === undefined ? null : out(shown.data.bot.root),
      },
      hasLists: shown.data.bot.lists.length > 0,
    }
  }

  /** 比对一次；展开过的文件逐个要全文。中途又变了时 `moved` 为真。 */
  async function look(
    id: string,
    commit: string,
    seen: ReadonlySet<number>,
  ): Promise<Result<{ plan: BotRestorePlan; moved: boolean }>> {
    const plan = await bots.restorePlan(id, commit)
    if (!plan.ok) return plan
    const files = [...plan.data.files]
    for (const [i, f] of files.entries()) {
      if (!seen.has(i) || f.blocked !== null) continue
      const one = await bots.restorePlan(id, commit, { path: f.path })
      if (!one.ok) return one
      const whole = one.data.files.find((x) => x.path === f.path)
      if (one.data.base !== plan.data.base || !whole) return ok({ plan: plan.data, moved: true })
      files[i] = whole
    }
    return ok({ plan: { ...plan.data, files }, moved: false })
  }

  /** 和清单无关的 bot 为 null，页面上不提。 */
  const listsOf = (plan: BotRestorePlan, hasLists: boolean): RestoreModel['lists'] =>
    hasLists || plan.lists.length > 0
      ? plan.lists.map((l) => ({ ...l, title: out(l.title), items: l.items.map(shownItem) }))
      : null

  /** 每个文件怎么显示、选了什么；一页放不下的和没给全的一样，要先展开。 */
  function filesOf(plan: BotRestorePlan, picked: Picked): RestoreFileModel[] {
    let rows = DIFF_LINES_MAX
    let chars = DIFF_CHARS_MAX
    return plan.files.map((f, index) => {
      const seen = picked.seen.has(index)
      const all = f.hunks.flat()
      const size = all.reduce((n, l) => n + l.text.length, 0)
      const fits = seen || (all.length <= rows && size <= chars)
      if (fits && !seen) {
        rows -= all.length
        chars -= size
      }
      const cut = f.truncated || !fits
      const ticked = picked.lines.get(index)
      const lines = f.lines.filter((l) => ticked?.has(l.line)).map((l) => l.line)
      const asked = picked.mode(index)
      let mode: RestoreMode | null = null
      if (!cut && f.blocked === null) {
        if (f.whole && asked === 'whole') mode = 'whole'
        // 只能补行的文件没有做法可选：勾了行就是要补。
        else if (f.lines.length > 0 && (f.whole ? asked === 'lines' : lines.length > 0)) {
          mode = 'lines'
        }
      }
      return {
        index,
        path: out(f.path),
        state: f.state,
        blocked: f.blocked,
        whole: f.whole,
        lines: f.lines.map((l) => ({ ...l, text: out(l.text) })),
        hunks: fits
          ? f.hunks.map((h) => h.map((l) => ({ op: OP[l.kind], text: out(l.text), noEol: false })))
          : [],
        cut,
        seen,
        mode,
        picked: new Set(lines),
        problem:
          mode === 'lines' && lines.length === 0 ? '选了只补缺的行，还没有勾要补哪几行。' : null,
      }
    })
  }

  async function open(c: Context, id: string, commit: string, notice: string | null = null) {
    const v = await versionOf(c, id, commit)
    if ('stop' in v) return v.stop as Response
    const seen = await look(id, commit, NOTHING.seen)
    if (!seen.ok) return failed(c, '现在看不了能恢复什么', seen.error)
    const { plan } = seen.data
    const model: RestoreModel = {
      ...v.of,
      base: plan.base,
      leftover: plan.leftover === null ? null : out(plan.leftover),
      files: filesOf(plan, NOTHING),
      lists: listsOf(plan, v.hasLists),
      notice,
    }
    return gate.page(c, <RestorePage model={model} />, notice === null ? 200 : 409)
  }

  async function submit(c: Context, id: string, commit: string): Promise<Response> {
    const form = await readLimitedForm(c, FORM_MAX_BYTES, FORM_PARTS_MAX)
    if (!form.ok) return failed(c, '这次没有恢复', form.error)
    const step = formValue(form.data, 'do') ?? 'review'
    const picked = pickedOf(form.data)
    const expand = /^expand:(\d{1,6})$/.exec(step)?.[1]
    const seen = new Set(picked.seen)
    if (expand !== undefined) seen.add(Number(expand))

    const v = await versionOf(c, id, commit)
    if ('stop' in v) return v.stop as Response
    const looked = await look(id, commit, seen)
    if (!looked.ok) return failed(c, '这次没有恢复', looked.error)
    const { plan, moved } = looked.data
    if (moved || plan.base !== formValue(form.data, 'base')) return open(c, id, commit, CHANGED)

    const files = filesOf(plan, { ...picked, seen })
    const chosen = files.filter((f) => f.mode !== null)
    const model: RestoreModel = {
      ...v.of,
      base: plan.base,
      leftover: plan.leftover === null ? null : out(plan.leftover),
      files,
      lists: listsOf(plan, v.hasLists),
      notice: null,
    }
    if (step !== 'review' && step !== 'write') {
      // 展开和回去改还没到检查的时候。
      model.files = files.map((f) => ({ ...f, problem: null }))
      return gate.page(c, <RestorePage model={model} />)
    }
    if (chosen.length === 0 || chosen.some((f) => f.problem !== null)) {
      model.notice =
        chosen.length === 0 ? '还没有选要恢复的文件。' : '有的文件还没选好，请看下面的红字。'
      return gate.page(c, <RestorePage model={model} />, 400)
    }
    if (step === 'review') return gate.page(c, <RestoreConfirmPage model={model} />)

    const choices = chosen.map((f): BotRestoreChoice => {
      const path = (plan.files[f.index] as BotRestorePlan['files'][number]).path
      return f.mode === 'whole' ? { path } : { path, lines: [...f.picked] }
    })
    const r = await bots.restore(id, { commit, base: plan.base, files: choices })
    if (r.ok) {
      const done = {
        ...r.data,
        files: r.data.files.map(out),
        not_executable: r.data.not_executable.map(out),
        originals: r.data.originals === null ? null : out(r.data.originals),
      }
      return gate.page(c, <RestoreDonePage model={{ ...v.of, done }} />)
    }
    return notDone(c, v.of, r.error)
  }

  function notDone(
    c: Context,
    of: Pick<RestoreModel, 'id' | 'commit' | 'name' | 'at' | 'root'>,
    error: Failure,
  ) {
    const TITLES: Record<string, string> = {
      bot_changed: '内容变了，请重新看一遍',
      bot_restore_blocked: '有的文件现在不能恢复',
      bot_restore_failed: '恢复没做成，文件都换回了原来的样子',
      bot_restore_partial: '恢复中途出错，有几个文件需要你核对',
    }
    const partial =
      error.code === 'bot_restore_partial' ? botRestorePartial.safeParse(error.details) : null
    return gate.page(
      c,
      <RestoreFailedPage
        model={{
          ...of,
          code: error.code,
          title: TITLES[error.code] ?? '没有恢复',
          message: out(error.message),
          partial: partial?.success
            ? { left: partial.data.left.map(out), originals: out(partial.data.originals) }
            : null,
        }}
      />,
      statusOf(error.code, error.kind),
    )
  }

  return { open: (c: Context, id: string, commit: string) => open(c, id, commit), submit }
}
