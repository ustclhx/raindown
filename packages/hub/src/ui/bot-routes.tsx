import {
  answersState,
  type BotArchiveService,
  type BotDiffLine,
  type BotFileDiff,
  type BotListDiff,
  type BotListItem,
  type BotVersion,
  botListItemLines,
  botListViews,
  hideSecrets,
  listPrincipals,
  type RegisteredSecrets,
  type Result,
} from '@raindown/core'
import type { DiffRow } from '@raindown/ui'
import type { Context, Hono } from 'hono'
import { statusOf } from '../ledger/routes.ts'
import type { ListChangeModel } from './bot-list-views.tsx'
import { createBotRestorePages } from './bot-restore-routes.tsx'
import {
  type BotDetailModel,
  BotPage,
  type BotsSectionModel,
  type BotVersionModel,
  BotVersionPage,
  botHref,
} from './bot-views.tsx'
import { friendlyMessage } from './error-text.ts'
import type { UiGate } from './task-routes.tsx'
import { type DataEffect, MessagePage, type PageError } from './task-shared.tsx'
import { webWording } from './wording.tsx'

/**
 * bot 存档的网页入口（add-bot-archive D8、D10）。只给使用者本人：每个路由查会话，每个 `POST` 先查同源再查会话。
 * 数据只从 `BotArchiveService` 来；页面不自己判断存没存好，也不读 bot 的文件夹。
 */

export interface BotPagesDeps {
  bots: BotArchiveService
  home: string
  registeredSecrets: RegisteredSecrets
  now: () => number
  gate: UiGate
}

export type Failure = Extract<Result<unknown>, { ok: false }>['error']

export const HISTORY_PAGE = 30
export const COMMIT_RE = /^[0-9a-f]{40,64}$/
/** 一页差异最多显示多少行、多少字：一版最多有 32 MiB，全放进网页会打不开。 */
export const DIFF_LINES_MAX = 4000
export const DIFF_CHARS_MAX = 400_000

/** 文件名和内容里看不见的控制字符、改变文字方向的字符写成码点；制表符照旧。 */
const plain = (text: string) =>
  text.replace(/(?!\t)[\p{Cc}\u200e\u200f\u2028\u2029\u202a-\u202e\u2066-\u2069]/gu, (ch) => {
    return `\\u{${(ch.codePointAt(0) ?? 0).toString(16)}}`
  })

const OP = { added: 'add', deleted: 'del', same: 'same' } as const

export function createBotPages(deps: BotPagesDeps) {
  const { bots, now, gate } = deps
  const out = (text: string) => plain(hideSecrets(text, deps.registeredSecrets))

  const failed = (
    c: Context,
    title: string,
    error: Failure,
    status = statusOf(error.code, error.kind),
    next = '',
    data: DataEffect = 'unchanged',
  ) => {
    const why = webWording(out(friendlyMessage(error) ?? error.message.split('\n')[0] ?? ''))
    const e: PageError = {
      code: error.code,
      message: next === '' ? why : `${why.replace(/。?$/, '。')}${next}`,
      problems: [],
    }
    return gate.page(c, <MessagePage current="roles" title={title} error={e} data={data} />, status)
  }
  const versionNotFound = (c: Context) =>
    gate.page(
      c,
      <MessagePage
        current="roles"
        title="找不到这一版"
        data="unchanged"
        error={{
          code: 'not_found',
          message: '没有这个历史版本。请回到这个 bot 的存档页，从“历史版本”里点进来。',
          problems: [],
        }}
      />,
      404,
    )

  const shownVersion = (v: BotVersion): BotVersion => ({
    ...v,
    files: v.files.map((f) => ({ ...f, path: out(f.path) })),
    lists: v.lists.map((l) => ({ ...l, title: out(l.title), names: l.names.map(out) })),
  })

  /** 清单里的字段名和文字；数字、真假照旧。 */
  const shownItem = (item: BotListItem): BotListItem =>
    Object.fromEntries(
      Object.entries(item).map(([k, v]) => [out(k), typeof v === 'string' ? out(v) : v]),
    )

  /** 角色页下方那一节要的数据。 */
  async function section(): Promise<BotsSectionModel> {
    const listed = await bots.list()
    if (!listed.ok) {
      return { bots: [], invalid: [], error: '现在读不出登记了哪些 bot，请稍后刷新再看。' }
    }
    return {
      bots: listed.data.bots.map((b) => ({ ...b, bot: { ...b.bot, name: out(b.bot.name) } })),
      invalid: listed.data.invalid.map((b) => ({ id: out(b.id), message: out(b.message) })),
      error: null,
    }
  }

  async function detail(c: Context, id: string) {
    const shown = await bots.show(id)
    if (!shown.ok) return failed(c, '看不了这个 bot 的存档', shown.error)
    const before = c.req.query('before')
    if (before !== undefined && !COMMIT_RE.test(before)) return versionNotFound(c)
    const { bot: registered } = shown.data
    const [history, principals, all] = await Promise.all([
      bots.history(id, { limit: HISTORY_PAGE, ...(before === undefined ? {} : { before }) }),
      listPrincipals(deps.home),
      // 能不能在平台上签收，要看别的 bot 有没有对应同一个角色。
      registered.progress?.answers === undefined ? null : bots.list(),
    ])
    if (!history.ok && before !== undefined) {
      return statusOf(history.error.code, history.error.kind) === 404
        ? versionNotFound(c)
        : failed(c, '看不了更早的版本', history.error)
    }
    const roleNames = new Map(
      principals.entries.flatMap((e) =>
        e.ok ? [[e.principal.id, e.principal.name] as const] : [],
      ),
    )
    // 整个文件夹或这一份读不出来，不能说成角色不在了。
    const unreadable = (id: string) =>
      principals.dir.state === 'unsafe' || principals.entries.some((e) => !e.ok && e.id === id)
    const { files, lists: _, ...o } = shown.data
    const done = c.req.query('done')
    const model: BotDetailModel = {
      bot: {
        ...o,
        bot: {
          ...o.bot,
          name: out(o.bot.name),
          ...(o.bot.root === undefined ? {} : { root: out(o.bot.root) }),
          append_only: o.bot.append_only.map(out),
        },
        skipped: o.skipped.map((s) => ({ ...s, path: out(s.path) })),
      },
      files: files.map((f) => ({ ...f, path: out(f.path) })),
      lists: botListViews(shown.data, now()).map((l) => ({
        ...l,
        title: out(l.title),
        text: out(l.text),
        items: l.items?.map(shownItem) ?? null,
      })),
      roles: o.bot.roles.map((r) => {
        const name = roleNames.get(r)
        return name === undefined
          ? { id: out(r), name: null, missing: unreadable(r) ? 'unreadable' : 'gone' }
          : { id: out(r), name: out(name), missing: null }
      }),
      signOff:
        all === null
          ? null
          : all.ok
            ? answersState(
                registered,
                all.data.bots.map((b) => b.bot),
              )
            : 'unknown',
      history: history.ok
        ? {
            versions: history.data.versions.map(shownVersion),
            more: history.data.more,
            older: before !== undefined,
          }
        : null,
      done: done === 'saved' || done === 'same' || done === 'failed' ? done : null,
      now: now(),
    }
    return gate.page(c, <BotPage model={model} />)
  }

  /** 按行数和字数的总额度放内容；放不下的给 null。 */
  function rowsWithin() {
    let lines = DIFF_LINES_MAX
    let chars = DIFF_CHARS_MAX
    const row = (l: BotDiffLine): DiffRow => ({ op: OP[l.kind], text: out(l.text), noEol: false })
    return (hunks: readonly BotDiffLine[][]): DiffRow[][] | null => {
      const all = hunks.flat()
      const size = all.reduce((n, l) => n + l.text.length, 0)
      if (all.length > lines || size > chars) return null
      lines -= all.length
      chars -= size
      return hunks.map((h) => h.map(row))
    }
  }
  function versionFiles(files: readonly BotFileDiff[]): BotVersionModel['files'] {
    const rows = rowsWithin()
    return files.map(({ hunks, ...f }) => ({ ...f, path: out(f.path), hunks: rows(hunks) }))
  }
  function versionLists(lists: readonly BotListDiff[]): ListChangeModel[] {
    const rows = rowsWithin()
    return lists.map(({ items, ...change }) => ({
      change: { ...change, title: out(change.title) },
      rows: rows(items.map(botListItemLines)),
    }))
  }

  const restore = createBotRestorePages({ bots, gate, out, shownItem, failed, versionNotFound })

  function mount(app: Hono): void {
    app.get('/bots/:id', async (c) => {
      if (!gate.authed(c)) return gate.login(c)
      return detail(c, c.req.param('id'))
    })

    app.get('/bots/:id/versions/:commit', async (c) => {
      if (!gate.authed(c)) return gate.login(c)
      const id = c.req.param('id')
      const commit = c.req.param('commit')
      if (!COMMIT_RE.test(commit)) return versionNotFound(c)
      const shown = await bots.show(id)
      if (!shown.ok) return failed(c, '看不了这个 bot 的存档', shown.error)
      const diff = await bots.diff(id, commit)
      if (!diff.ok) {
        return statusOf(diff.error.code, diff.error.kind) === 404
          ? versionNotFound(c)
          : failed(c, '看不了这一版', diff.error)
      }
      const model: BotVersionModel = {
        id,
        name: out(shown.data.bot.name),
        version: shownVersion(diff.data.version),
        restorable: shown.data.bot.root !== undefined,
        files: versionFiles(diff.data.files),
        lists: versionLists(diff.data.lists),
      }
      return gate.page(c, <BotVersionPage model={model} />)
    })

    const act = (path: string, run: (c: Context, id: string) => Promise<Response>) =>
      app.post(path, async (c) => {
        if (!gate.sameOrigin(c)) {
          return failed(
            c,
            '这次操作没有生效',
            { kind: 'failure', code: 'origin_denied', message: '' },
            403,
          )
        }
        if (!gate.authed(c)) return gate.login(c)
        return run(c, c.req.param('id') ?? '')
      })

    /** 核对一次再回到详情页；没核对成功的原因由详情页的状态写明；根本没核对（正在停机等）照实说。 */
    const sync = async (c: Context, id: string, o?: { acceptEmpty: boolean }) => {
      const r = await bots.sync(id, o)
      if (r.ok) return c.redirect(`${botHref(id)}?done=${r.data.commit ? 'saved' : 'same'}`, 303)
      const shown = await bots.show(id)
      return shown.ok && shown.data.status.failure === r.error.code
        ? c.redirect(`${botHref(id)}?done=failed`, 303)
        : failed(c, '没有核对', r.error, undefined, '', 'unknown')
    }

    app.get('/bots/:id/versions/:commit/restore', async (c) => {
      if (!gate.authed(c)) return gate.login(c)
      return restore.open(c, c.req.param('id'), c.req.param('commit'))
    })
    act('/bots/:id/versions/:commit/restore', (c, id) =>
      restore.submit(c, id, c.req.param('commit') ?? ''),
    )

    act('/bots/:id/sync', (c, id) => sync(c, id))
    act('/bots/:id/accept-empty', async (c, id) => {
      // 只有此刻读到仍是"清空了"才当成确认：读不到状态就不核对；旧页面上的按钮只回去看最新的状态。
      const shown = await bots.show(id)
      if (!shown.ok) {
        return failed(
          c,
          '没有确认清空',
          shown.error,
          undefined,
          '这次什么都没做。请回到这个 bot 的存档页刷新，看过最新状态再决定。',
        )
      }
      if (shown.data.status.failure !== 'emptied') return c.redirect(botHref(id), 303)
      return sync(c, id, { acceptEmpty: true })
    })
  }

  return { section, mount }
}
