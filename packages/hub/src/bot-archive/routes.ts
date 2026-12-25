import { isAbsolute } from 'node:path'
import {
  addBotData,
  addBotRequest,
  type BotArchiveService,
  botRestorePlanData,
  botRestorePlanRequest,
  checkBotAnswersData,
  checkBotAnswersRequest,
  ENDPOINTS,
  editBotData,
  editBotRequest,
  exportBotData,
  exportBotRequest,
  fail,
  listBotsData,
  listBotVersionsData,
  listBotVersionsRequest,
  ok,
  removeBotData,
  restoreBotData,
  restoreBotRequest,
  showBotData,
  showBotVersionData,
  syncBotData,
  syncBotRequest,
  tryBotListsData,
  tryBotListsRequest,
} from '@raindown/core'
import { type Context, Hono } from 'hono'
import type { z } from 'zod'
import { jsonBody, respond } from '../ledger/routes.ts'
import { fieldIssues } from '../ledger/tasks.ts'
import { userOnly } from '../server/auth.ts'
import type { CheckAnswers } from './answers.ts'

/**
 * bot 存档的接口（add-bot-archive D8、D9）：`/v1/bots` 下的，都只给使用者本人。
 * 响应按协议模式挑字段；除了看某一版的差异和能恢复什么，都没有 bot 文件的内容。
 */
export function createBotRoutes(bots: BotArchiveService, checkAnswers: CheckAnswers): Hono {
  const app = new Hono()
  const guard = userOnly('管理 bot 的存档')

  /** 读请求体并按请求模式校验；字段说明不回显请求里的值。 */
  async function parse<S extends z.ZodType>(c: Context, schema: S, allowEmpty = false) {
    const body = await jsonBody(c, allowEmpty)
    if (!body.ok) return body
    const parsed = schema.safeParse(body.data)
    if (parsed.success) return ok(parsed.data as z.infer<S>)
    const fields = fieldIssues(parsed.error.issues, body.data)
    return fail(
      'usage',
      'invalid_arguments',
      `请求体不合法：${fields.map((f) => f.message).join('；')}`,
      fields,
    )
  }

  app.get(ENDPOINTS['bots-list'].path, guard, async (c) =>
    respond(c, await bots.list(), listBotsData),
  )
  app.get(ENDPOINTS['bots-show'].path, guard, async (c) =>
    respond(c, await bots.show(c.req.param('id')), showBotData),
  )
  app.post(ENDPOINTS['bots-add'].path, guard, async (c) => {
    const req = await parse(c, addBotRequest)
    if (!req.ok) return respond(c, req, addBotData)
    const r = await bots.add({
      id: req.data.id,
      name: req.data.name,
      exclude: req.data.exclude ?? [],
      append_only: req.data.append_only ?? [],
      lists: req.data.lists ?? [],
      roles: req.data.roles ?? [],
      ...(req.data.root === undefined ? {} : { root: req.data.root }),
      ...(req.data.progress === undefined ? {} : { progress: req.data.progress }),
    })
    return respond(c, r, addBotData, 201)
  })
  app.post(ENDPOINTS['bots-edit'].path, guard, async (c) => {
    const req = await parse(c, editBotRequest)
    if (!req.ok) return respond(c, req, editBotData)
    const { name, exclude, append_only, lists, roles, progress } = req.data
    const r = await bots.edit(c.req.param('id'), {
      ...(name === undefined ? {} : { name }),
      ...(exclude === undefined ? {} : { exclude }),
      ...(append_only === undefined ? {} : { append_only }),
      ...(lists === undefined ? {} : { lists }),
      ...(roles === undefined ? {} : { roles }),
      ...(progress === undefined ? {} : { progress }),
    })
    return respond(c, r.ok ? ok({ bot: r.data }) : r, editBotData)
  })
  app.post(ENDPOINTS['bots-lists-try'].path, guard, async (c) => {
    const req = await parse(c, tryBotListsRequest)
    if (!req.ok) return respond(c, req, tryBotListsData)
    const r = await bots.tryLists(req.data.lists)
    return respond(c, r.ok ? ok({ lists: r.data }) : r, tryBotListsData)
  })
  app.post(ENDPOINTS['bots-remove'].path, guard, async (c) =>
    respond(c, await bots.remove(c.req.param('id')), removeBotData),
  )
  app.post(ENDPOINTS['bots-sync'].path, guard, async (c) => {
    const req = await parse(c, syncBotRequest, true)
    if (!req.ok) return respond(c, req, syncBotData)
    return respond(
      c,
      await bots.sync(c.req.param('id'), { acceptEmpty: req.data.accept_empty === true }),
      syncBotData,
    )
  })
  app.get(ENDPOINTS['bots-versions'].path, guard, async (c) => {
    const q = listBotVersionsRequest.safeParse(c.req.query())
    if (!q.success) {
      return respond(
        c,
        fail(
          'usage',
          'invalid_arguments',
          'limit 要写 1 到 500 的整数，before 要写上一页最后一版的编号',
        ),
        listBotVersionsData,
      )
    }
    const { limit, before } = q.data
    const r = await bots.history(c.req.param('id'), {
      ...(limit === undefined ? {} : { limit }),
      ...(before === undefined ? {} : { before }),
    })
    return respond(c, r, listBotVersionsData)
  })
  app.get(ENDPOINTS['bots-version-show'].path, guard, async (c) => {
    const commit = c.req.param('commit')
    const r = await bots.diff(c.req.param('id'), commit === 'latest' ? undefined : commit)
    return respond(c, r, showBotVersionData)
  })
  // 试读本人在平台上的答复、确认启用（add-platform-signoff D7）：从不签收任何任务。
  app.post(ENDPOINTS['bots-check-answers'].path, guard, async (c) => {
    const req = await parse(c, checkBotAnswersRequest, true)
    if (!req.ok) return respond(c, req, checkBotAnswersData)
    return respond(c, await checkAnswers(c.req.param('id'), req.data), checkBotAnswersData)
  })
  app.post(ENDPOINTS['bots-export'].path, guard, async (c) => {
    const req = await parse(c, exportBotRequest)
    if (!req.ok) return respond(c, req, exportBotData)
    // 相对路径会落到中枢自己的工作目录下，不是调用方想的地方。
    if (!isAbsolute(req.data.to)) {
      return respond(
        c,
        fail('usage', 'export_target_invalid', '取到哪个文件夹要写完整路径，以 / 开头'),
        exportBotData,
      )
    }
    return respond(
      c,
      await bots.export(c.req.param('id'), req.data.to, req.data.commit),
      exportBotData,
    )
  })
  app.get(ENDPOINTS['bots-restore-plan'].path, guard, async (c) => {
    const q = botRestorePlanRequest.safeParse(c.req.query())
    if (!q.success) {
      return respond(
        c,
        fail('usage', 'invalid_arguments', '只能写 path：要看全的那个文件'),
        botRestorePlanData,
      )
    }
    const { path } = q.data
    const r = await bots.restorePlan(
      c.req.param('id'),
      c.req.param('commit'),
      path === undefined ? {} : { path },
    )
    return respond(c, r, botRestorePlanData)
  })
  app.post(ENDPOINTS['bots-restore'].path, guard, async (c) => {
    const req = await parse(c, restoreBotRequest)
    if (!req.ok) return respond(c, req, restoreBotData)
    return respond(c, await bots.restore(c.req.param('id'), req.data), restoreBotData)
  })
  return app
}
