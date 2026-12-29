import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { answersDigest, confirmAnswers, readBots } from '@raindown/core'
import {
  answersConfig,
  askData,
  entry,
  type FakePlatform,
  fakePlatform,
  givesRecords,
  OWNER,
  page,
  record,
} from '../../core/test/bot-progress-helpers.ts'
import type { HubBotProgress } from '../src/bot-progress/service.ts'
import type { EvidenceService } from '../src/delivery/evidence.ts'
import { type RunHubOptions, type RunningHub, runHub } from '../src/index.ts'
import type { HubPlatformSignOff } from '../src/platform-signoff/service.ts'
import { specPage } from './brain-pages.ts'
import { browserForms, type FormFields } from './browser-form.ts'
import { must } from './ledger-helpers.ts'
import {
  collectingLogger,
  E2eClock,
  httpCall,
  type LogLines,
  userTokenOf,
} from './roles-e2e-fixtures.ts'
import {
  roleHome,
  roleRecord,
  roleSecret,
  writePrincipal,
  writeRegistry,
} from './roles-fixtures.ts'
import { tidyHtml } from './tidy-html.ts'

/**
 * 平台签收端到端（add-platform-signoff 第 6 节）：真实的中枢、账本、登记文件和假的平台程序。
 * 角色 aa（凭据 2）、bb（凭据 3）交单；登记 `demo-bot` 对应 aa，`demo-two` 对应 bb。
 */

export const AA = 2
export const BB = 3
export const MINUTE = 60_000
export const WS = 'ws/demo'

export async function signOffWorld(
  roots: string[],
  o: {
    wake?: Record<string, unknown>
    prepare?: (home: string) => void
    hub?: Partial<RunHubOptions>
  } = {},
) {
  const home = await roleHome(roots, 'raindown-signoff-')
  const role = (name: string, over: object = {}) => ({
    name,
    kind: 'automated',
    workspaces: [WS],
    ...over,
  })
  writePrincipal(home, 'aa', role('甲', o.wake ? { wake: o.wake } : {}))
  writePrincipal(home, 'bb', role('乙'))
  writeRegistry(home, [roleRecord(AA, 'aa', 'automated'), roleRecord(BB, 'bb', 'automated')])
  o.prepare?.(home)
  const clock = new E2eClock()
  const logs: LogLines = []
  const platform = fakePlatform(dirname(home))
  const statePath = join(home, 'state', 'platform-signoff.json')
  let hub: RunningHub | undefined
  let evidence: EvidenceService | undefined
  let services: { progress: HubBotProgress; signOff: HubPlatformSignOff } | undefined

  async function start() {
    const started = await runHub({
      home,
      port: 0,
      clock,
      logger: collectingLogger(logs) as never,
      secrets: { watch: false },
      inbox: { watch: false, channels: [] },
      ...o.hub,
      probe: {
        onReady: (s) => {
          evidence = s.evidence
        },
      },
      botProgress: {
        onReady: (s) => {
          services = s
        },
      },
    })
    if (!started.ok) throw new Error(started.error.code)
    hub = started.data
    await settled()
  }
  const running = () => {
    if (!services) throw new Error('中枢没起来')
    return services
  }
  /** 读一轮进度，再等接着的那一轮签收读完。 */
  async function settled() {
    await running().progress.readAll()
    await running().signOff.readAll()
  }
  const user = async (path: string, body?: unknown) =>
    httpCall((hub as RunningHub).url, path, userTokenOf(home), body === undefined ? {} : { body })
  const bot = async (cred: number, path: string, body: unknown = {}) =>
    httpCall((hub as RunningHub).url, path, roleSecret(cred), { body })
  const good = async (r: ReturnType<typeof user>) => {
    const { body, text } = await r
    if (!body.ok) throw new Error(text)
    return body.data
  }

  /** 平台上的事项列表；`note` 缺省写着任务编号。 */
  const lists = (...items: Record<string, unknown>[]) => platform.gives('open', page(items))

  const w = {
    home,
    clock,
    logs,
    platform,
    statePath,
    user,
    bot,
    good,
    lists,
    start,
    settled,
    services: running,
    evidence() {
      if (!evidence) throw new Error('中枢没起来')
      return evidence
    },
    stop: async () => {
      await hub?.stop()
      hub = undefined
    },
    /** 过一分钟，把这一轮读完。 */
    async round(minutes = 1) {
      await clock.advance(minutes * MINUTE)
      await settled()
    },
    /** 登记一个 bot；`answers` 为 false 时只看进度。 */
    register: (id = 'demo-bot', roles = ['aa'], answers = true, p: FakePlatform = platform) =>
      good(
        user('/v1/bots', {
          id,
          name: '示例 bot',
          roles,
          progress: p.config(answers ? { answers: answersConfig(p) } : {}),
        }),
      ),
    /** 本人确认启用（试读与确认的接口见 `bot-check-answers.test.ts`）。 */
    async enable(id = 'demo-bot') {
      const found = must(readBots(home)).bots.find((b) => b.id === id)
      if (!found) throw new Error('没有登记')
      must(await confirmAnswers({ home }, id, answersDigest(found), new Date(clock.now())))
      // 只认启用之后交的：时间不能落在同一毫秒。
      await clock.advance(1000)
    },
    /** 建、领、交一张要本人签收的任务；`at(n)` 是交单之后第 n 个十分之一秒。 */
    async submitted(over: Record<string, unknown> = {}, cred = AA) {
      const { task } = await good(
        user('/v1/delivery-tasks', {
          goal: '把示例页面发布出去',
          workspace: WS,
          owner_sign_off: true,
          assignee: cred === AA ? 'aa' : 'bb',
          ...over,
        }),
      )
      const id = task.id as string
      const claim_id = (await good(bot(cred, `/v1/tasks/${id}/claim`))).claim.claim_id as string
      if (over.playbook)
        await good(bot(cred, '/v1/kb/get', { id: `skills/${over.playbook}`, task: id }))
      const submit = async (claim = claim_id, summary = '做好了') => {
        const { submission } = await good(
          bot(cred, `/v1/tasks/${id}/report`, {
            claim_id: claim,
            status: 'ready',
            summary,
            fields: { output: '见共享文档' },
          }),
        )
        const shown = (await w.show(id)).delivery.submissions.at(-1)
        const t0 = Date.parse(shown.submitted_at)
        return {
          receipt: submission,
          submission_id: submission.submission_id as string,
          prompt: submission.ask_owner?.prompt as string,
          at: (n: number) => new Date(t0 + n * 100).toISOString(),
        }
      }
      return { id, claim_id, submit, ...(await submit()) }
    },
    show: (id: string) => good(user(`/v1/tasks/${id}`)),
    status: async (id: string) => (await w.show(id)).task.status as string,
    /** 本人读到的"平台那边到哪一步了"。 */
    signOff: async (id: string) => (await w.show(id)).delivery.platform_sign_off,
    events: async (id: string) =>
      (await good(user(`/v1/tasks/${id}?section=events`))).events as {
        type: string
        actor: string
        payload: Record<string, unknown>
      }[],
    types: async (id: string) => (await w.events(id)).map((e) => e.type),
    /** 读事项记录的命令，按先后。 */
    reads: () =>
      existsSync(join(platform.dir, 'calls'))
        ? platform.calls().filter((c) => c.startsWith('show-'))
        : [],
    /** 一个事项的几页记录；从一页中间的某条之后接着读，给出这一页剩下的。 */
    records(item: string, ...pages: { id: unknown }[][]) {
      givesRecords(platform, item, ...pages)
      for (const events of pages) {
        for (const [i, r] of events.slice(0, -1).entries()) {
          platform.gives(`show-${item}-${r.id}`, { result: { events: events.slice(i + 1) } })
        }
      }
    },
    /** 网页会话：真实登录码换 cookie；打开页面、交表单。 */
    async browser() {
      const url = (hub as RunningHub).url
      const { login_path } = await good(user('/v1/ui/login-code', {}))
      const login = await fetch(`${url}${login_path}`, { redirect: 'manual' })
      const value = /raindown_ui_session=([^;]+)/.exec(login.headers.get('set-cookie') ?? '')?.[1]
      if (!value) throw new Error('没有会话 cookie')
      const Cookie = `raindown_ui_session=${value}`
      const get = async (path: string) => {
        const html = await (await fetch(`${url}${path}`, { headers: { Cookie } })).text()
        forms.see(path, tidyHtml(html))
        return html
      }
      const forms = browserForms(get)
      return {
        get,
        async post(path: string, fields: FormFields) {
          const form = await forms.fill(path, fields)
          const headers = { ...form.headers, Cookie, Origin: url }
          const res = await fetch(`${url}${path}`, {
            method: 'POST',
            headers,
            body: form.body,
            redirect: 'manual',
          })
          return res.status
        },
      }
    },
    state: () => JSON.parse(readFileSync(statePath, 'utf8')),
  }
  return w
}
export type World = Awaited<ReturnType<typeof signOffWorld>>

export { askData, entry, record }
/** 本人的一条答复。 */
export const says = (id: string, at: string, ask: string, text: string, who: unknown = OWNER) =>
  record(id, at, { answers: ask, text }, who)

export type Sheet = Awaited<ReturnType<World['submitted']>>
/** bot 照原文在事项 i-1 里问了；`more` 是之后的记录。 */
export function asked(
  w: World,
  t: Pick<Sheet, 'id' | 'at' | 'prompt'>,
  ...more: { id: unknown }[]
) {
  w.lists(entry('i-1', { updatedAt: t.at(3), description: t.id }))
  w.records('i-1', [record('e-1', t.at(1), askData(t.prompt)), ...more])
}

/** 带中枢取证的约定 `probed`，查的是 `url`。 */
export const withProbe = (url: string) => (home: string) => {
  const config = join(home, 'config')
  mkdirSync(join(config, 'sources'), { recursive: true })
  writeFileSync(
    join(config, 'sources', 'site.yaml'),
    `name: 站点\nworkspace: ${WS}\norigin: internal\nprobe:\n  url: ${url}\n  every_minutes: 1440\n`,
  )
  specPage(
    { home, workspace: WS },
    'probed',
    'title: 测试约定\nfields:\n  - { name: output, label: 产出, type: text }\nchecks:\n  - { checker: required_fields, params: { fields: [output] } }\n  - { checker: hub_probe, params: { source: site } }\n',
  )
}
