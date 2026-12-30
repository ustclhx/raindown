/**
 * 升级检查用的旧数据（add-playbook-pages 5.2）：对着正在运行的**旧版**中枢，经它自己的命令行、接口和网页造出来。
 * `world` 用的是旧版检出里的那份夹具，所以这里只写旧版认得的写法。内容全是虚构的。
 */
import { readFileSync, renameSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { HOUR, type Json, type World } from './observations-e2e-fixtures.ts'

const WS = 'ws/demo'
const GLOBAL = 'ws/global'

/** 旧版的夹具模块里要用到的几样。 */
export type OldFixtures = Pick<
  typeof import('./observations-e2e-fixtures.ts'),
  'createWorld' | 'target' | 'tempFile' | 'webSession'
>

export interface Held {
  role: string
  task: string
  claim: string
}
export interface Seeded {
  /** 每个角色那份凭据的编号。 */
  credentials: Record<string, string>
  /** 每张任务的编号，按状态起的名字。 */
  tasks: Record<string, string>
  held: Record<string, Held>
  tokens: Record<string, string>
  suggestions: Record<string, string>
  run: string
  reportDate: string
}

const front = (header: Record<string, unknown>, body: string) =>
  `---\n${Object.entries(header)
    .map(([k, v]) => `${k}: ${JSON.stringify(v)}\n`)
    .join('')}---\n${body}\n`

export const NORM_PLAIN = 'norms/report-how-verified'
export const NORM_CHECKER = 'norms/report-output'
export const NOTE = 'internal/release-steps'
export const normDoc = (version: number, body: string, over: Record<string, unknown> = {}) =>
  front(
    {
      title: '结果单写明怎么核实',
      summary: '交结果单时写明怎么核实的',
      version,
      effective_on: '2026-01-01',
      owner: 'user',
      ...over,
    },
    body,
  )
export const noteDoc = (body: string) =>
  front(
    {
      type: 'note',
      title: '发布步骤',
      summary: '先发到预览地址，看过再正式发',
      workspace: WS,
      sources: ['https://example.com/release'],
      verified_on: '2026-12-01',
    },
    body,
  )
export const skillDoc = (name: string, body: string, metadata?: Record<string, string>) =>
  front({ name, description: `${name} 的步骤`, ...(metadata ? { metadata } : {}) }, body)

/** 自己写的一份交付约定：要写一段说明，还要使用者确认。 */
const LONG_TEXT = `title: 写一段说明
fields:
  - { name: words, label: 说明, type: text }
checks:
  - { checker: required_fields, params: { fields: [words] } }
  - { checker: human_confirm, params: { prompt: 看一遍说明写得对不对 } }
`
/** 旧写法的规则：到点就开的，和数据出错时按自定义约定开的；另有一条没写约定的照常。 */
const down = (id: string, n: number, then: Record<string, unknown> = {}) => ({
  id,
  when: { on: 'data', source: 'site' },
  if: { check: 'consecutive_failures', n },
  // biome-ignore lint/suspicious/noThenProperty: 规则里定死的字段名
  then: { open: 'triage', goal: '看看 {source} 怎么了', ...then },
})
const RULES = [
  {
    id: 'morning',
    when: { on: 'schedule', daily_at: '15:00', workspace: WS },
    if: { check: 'always' },
    // biome-ignore lint/suspicious/noThenProperty: 规则里定死的字段名
    then: { open: 'task', goal: '看一遍昨天的情况' },
  },
  down('site-down', 3),
  down('site-long', 4, { deliverable: 'long-text' }),
]

/** 有做法页以后，规范要写明怎么核；这时另造一张按做法建的、做到一半的任务。 */
export const BOOK = `---
name: site-note
description: 给首页写一段介绍
metadata: { workspace: ${WS} }
---
先看发布步骤，再写。

\`\`\`yaml raindown-run
kind: site-note
gives:
  - { name: words, label: 介绍, type: text, max_length: 2000, required: true }
reads: [${NOTE}]
\`\`\`
`

const SIGNED = [
  'title: 要人签收的活',
  'fields:',
  '  - { name: output, label: 产出, type: text }',
  'checks:',
  '  - { checker: required_fields, params: { fields: [output] } }',
]

/** 对着正在运行的中枢建角色、建任务、领、交；编号都记进 `ids`。 */
function tools(w: World) {
  const call = async (method: 'GET' | 'POST', path: string, body?: unknown, token?: string) => {
    const r = await w.api(method, path, body, token)
    if (r.body?.ok !== true) throw new Error(`${method} ${path} ${r.status} ${r.text}`)
    return r.body.data as Json
  }
  const tokens: Record<string, string> = {}
  const credentials: Record<string, string> = {}
  const role = async (id: string, workspaces: string[], more: Record<string, unknown> = {}) => {
    const base = {
      id,
      name: `角色 ${id}`,
      kind: 'automated',
      claim_minutes: 10_080,
      max_active: 20,
    }
    await call('POST', '/v1/roles', { ...base, workspaces, ...more })
    const { credential } = await call('POST', `/v1/roles/${id}/credentials`, { note: '升级检查' })
    tokens[id] = readFileSync(credential.file, 'utf8').trim()
    credentials[id] = credential.id
  }
  const tasks: Record<string, string> = {}
  const held: Record<string, Held> = {}
  const open = async (name: string, body: Record<string, unknown> = {}) => {
    const made = await call('POST', '/v1/delivery-tasks', {
      goal: `${name} 的活`,
      workspace: WS,
      ...body,
    })
    tasks[name] = made.task.id
    return tasks[name]
  }
  const take = async (name: string, by = 'aa') => {
    const task = tasks[name] as string
    const got = await call('POST', `/v1/tasks/${task}/claim`, {}, tokens[by])
    held[name] = { role: by, task, claim: got.claim.claim_id }
  }
  const say = (name: string, body: Record<string, unknown>) => {
    const h = held[name] as Held
    const said = { claim_id: h.claim, idempotency_key: `old-${name}`, ...body }
    return call('POST', `/v1/tasks/${h.task}/report`, said, tokens[h.role])
  }
  const hand = (name: string) =>
    say(name, { status: 'ready', summary: '做好了', fields: { output: '见示例文档' } })
  return { call, role, open, take, say, hand, ids: { credentials, tasks, held, tokens } }
}

/** 总入口：派出去的活按 `deliverable` 这份约定。旧程序存总入口也是写这一段。 */
function setEntry(w: World, deliverable: string) {
  const file = join(w.home, 'config', 'workspaces', `${WS.slice('ws/'.length)}.yaml`)
  writeFileSync(
    file,
    `${readFileSync(file, 'utf8')}entry:\n  role: lead\n  deliverable: ${deliverable}\n`,
  )
}

/** 只用自带设置的一份：一个项目、一个总入口、几张没做完的任务。 */
export async function seedPlain(w: World): Promise<Seeded> {
  const { role, open, take, hand, ids } = tools(w)
  await role('aa', [WS])
  await role('lead', [WS], { can: ['task_create'] })
  setEntry(w, 'general')
  await open('queued')
  await open('running')
  await take('running')
  await open('verifying', { owner_sign_off: true })
  await take('verifying')
  await hand('verifying')
  return { ...ids, suggestions: {}, run: '', reportDate: '' }
}

export async function seedOld(
  w: World,
  old: OldFixtures,
  siteUrl: string,
  books: boolean,
): Promise<Seeded> {
  const { call, role, open, take, say, hand, ids } = tools(w)
  const { tokens, tasks, held, credentials } = ids
  const ok = async (what: string, args: string[]) => {
    const r = await w.rd(args)
    if (r.code !== 0) throw new Error(`${what}：${r.out}`)
    return r.json.data as Json
  }
  let files = 0
  const kb = (id: string, text: string) =>
    ok(`写 ${id}`, ['kb', 'write', id, '--file', old.tempFile(w, `kb-${++files}.md`, text)])

  // ---------- 角色和凭据、知识、数据源 ----------
  const remind = books ? { check: 'remind' } : {}
  // 角色和知识各写各的库，分开并行；同一个库里仍一条条写。
  const people = async () => {
    await role('aa', [WS, GLOBAL], { model: 'model-a' })
    await role('bb', [WS, GLOBAL], { model: 'model-b' })
    await role('near', [WS])
    await role('curator', [WS, GLOBAL], { can: ['kb_propose', 'task_propose'] })
    await role('lead', [WS], { can: ['task_create'] })
  }
  const pages = async () => {
    await kb(NORM_PLAIN, normDoc(1, '写清楚跑了什么、看到了什么。', remind))
    await kb(
      NORM_CHECKER,
      normDoc(
        1,
        '产出一栏要写交付物在哪。',
        books
          ? {
              deliverables: ['general'],
              check: { checker: 'required_fields', fields: ['output'] },
            }
          : { enforced_by: { checker: 'required_fields' } },
      ),
    )
    await kb(NOTE, noteDoc('先发预览地址，看过再正式发。'))
    await kb('skills/plain', skillDoc('plain', '没有写版本的技能。'))
    await kb(
      'skills/numbered',
      skillDoc('numbered', '写了版本的技能。', { version: '3', workspace: WS }),
    )
  }
  await Promise.all([people(), pages()])
  await ok('登记数据源', [
    ...['source', 'add', 'site', '--name', '示例站点', '--workspace', WS, '--origin', 'internal'],
    ...[`--probe-url=${siteUrl}`, '--every', '1440'],
  ])
  writeFileSync(
    join(w.home, 'config', 'deliverables', 'probed.yaml'),
    [...SIGNED, '  - { checker: hub_probe, params: { source: site } }', ''].join('\n'),
  )

  writeFileSync(join(w.home, 'config', 'deliverables', 'long-text.yaml'), LONG_TEXT)
  // 规则要引用上面的数据源和约定，所以最后建。
  await role('helper', [WS, GLOBAL], { automation: RULES })
  setEntry(w, 'long-text')

  // ---------- 各种状态的任务 ----------
  await open('queued')
  await Promise.all([
    open('assigned', { assignee: 'bb' }),
    (async () => {
      await open('running', { skills: ['numbered'] })
      await take('running')
    })(),
    // 只能进这个项目，却领着带全局技能的任务：新版不再让它读这页。
    (async () => {
      if (books) return
      await open('global_skill', { skills: ['plain'] })
      await take('global_skill', 'near')
    })(),
    (async () => {
      await open('verifying', { owner_sign_off: true })
      await take('verifying')
      await hand('verifying')
    })(),
    (async () => {
      await open('returned', { owner_sign_off: true })
      await take('returned')
      const submission_id = (await hand('returned')).submission.submission_id
      const back = { submission_id, reason: '再写细一点' }
      await call('POST', `/v1/tasks/${tasks.returned}/return`, back)
    })(),
    (async () => {
      await open('asking')
      await take('asking')
      const options = [
        { label: '表格', description: '好对比' },
        { label: '列表', description: '好读' },
      ]
      const ask = { question: '用哪种格式？', options, recommended: '表格' }
      await say('asking', { status: 'question', summary: '要问一句', ...ask })
    })(),
    (async () => {
      await open('blocked')
      await take('blocked')
      const why = { missing: '一份说明', tried: '找过了' }
      await say('blocked', { status: 'blocked', summary: '缺材料', ...why })
    })(),
    (async () => {
      await open('custom', { deliverable: 'long-text' })
      await take('custom')
    })(),
    (async () => {
      if (!books) return
      await kb('skills/site-note', BOOK)
      const task = await open('playbook', { playbook: 'site-note' })
      await take('playbook')
      for (const id of ['skills/site-note', NOTE])
        await call('POST', '/v1/kb/get', { id, task }, tokens.aa)
    })(),
    (async () => {
      await open('done')
      await take('done')
      await hand('done')
    })(),
    (async () => {
      await open('failed')
      await take('failed')
      await say('failed', { status: 'failed', summary: '做不成', reason: '对方关了接口' })
    })(),
    (async () => {
      await open('cancelled')
      await call('POST', `/v1/tasks/${tasks.cancelled}/cancel`, { reason: '不做了' })
    })(),
  ])

  // 读不到知识库时建的；有做法页的那版这时不让建。
  if (!books) {
    const git = join(w.home, 'brain', '.git')
    renameSync(git, `${git}-away`)
    try {
      await open('no_kb')
    } finally {
      renameSync(`${git}-away`, git)
    }
    await take('no_kb')
  }

  // ---------- 待批的知识修改和任务建议 ----------
  const suggestions: Record<string, string> = {}
  const suggest = async (name: string, body: Record<string, unknown>) => {
    const made = await call('POST', '/v1/suggestions', body, tokens.curator)
    suggestions[name] = made.suggestion.id
  }
  const diff = (path: string, after: string) => ({
    kind: 'kb_diff',
    kb_diff: { path, after },
    why: '把做法写清楚',
  })
  await suggest('note', diff(NOTE, noteDoc('先发预览地址，看过再正式发。发完再看一眼首页。')))
  await suggest('skill', diff('skills/plain', skillDoc('plain', '补了一步。')))
  await suggest(
    'norm',
    diff(NORM_PLAIN, normDoc(2, '写清楚跑了什么、看到了什么，没验证的写明。', remind)),
  )
  await suggest('task', {
    workspace: WS,
    kind: 'task',
    task: { goal: '整理旧笔记' },
    why: '笔记乱了',
    touches: ['other'],
  })

  // ---------- 进行到一半的工作流：第一步做完，第二步领着 ----------
  const web = await old.webSession(w)
  const page = '/ui/projects/demo/new-flow?template=make-and-check'
  await web.get(page)
  const ticked = Object.fromEntries(
    [...(await web.get(page)).html.matchAll(/name="(differ\.[^"]+)" value="yes" checked/g)].map(
      ([, name]) => [name as string, 'yes'],
    ),
  )
  const go = async (path: string, fields: Record<string, string>) => {
    const r = await web.post(path, fields)
    if (r.status !== 303 || r.location === null) throw new Error(`${path} ${r.status}`)
    return r.location
  }
  const flow = (
    await go(page, { do: 'save', ...ticked, 'who.maker.1': 'aa', 'who.checker.1': 'bb' })
  ).replace(/\?.*$/, '')
  await web.get(flow)
  const run = (await go(`${flow}/start`, { ask: '给首页写一段介绍' })).replace('/ui/runs/', '')
  const nextOf = async (name: string, by: string) => {
    const { tasks: all } = await call('GET', '/v1/tasks?status=queued')
    const mine = all.find(
      (t: Json) => (t.assignee === by || t.assignee === `role:${by}`) && t.id !== tasks.assigned,
    )
    tasks[name] = mine.id
    await take(name, by)
  }
  await nextOf('flow_make', 'aa')
  await say('flow_make', {
    status: 'ready',
    summary: '写好了一段',
    fields: { result: '示例网店卖手工蜡烛。' },
    model: 'model-a',
  })
  await nextOf('flow_check', 'bb')

  // ---------- 过一夜，有一份日报；最后交一张等取证的 ----------
  await w.advance(11 * HOUR)
  const daily = await ok('日报', ['report', 'show'])
  return {
    credentials,
    tasks,
    held,
    tokens,
    suggestions,
    run,
    reportDate: daily.report?.date ?? daily.date,
  }
}

/** 等取证的那张：中枢起的时候要让取证先排着，交完就停。 */
export async function seedEvidence(w: World, s: Seeded) {
  const post = async (path: string, body: unknown, token?: string) => {
    const r = await w.api('POST', path, body, token)
    if (r.body?.ok !== true) throw new Error(`${path} ${r.status} ${r.text}`)
    return r.body.data as Json
  }
  const goal = { goal: '修好示例站点', workspace: WS, deliverable: 'probed' }
  const task = (await post('/v1/delivery-tasks', goal)).task.id as string
  const claim = (await post(`/v1/tasks/${task}/claim`, {}, s.tokens.aa)).claim.claim_id as string
  const fields = { output: '见示例文档' }
  await post(
    `/v1/tasks/${task}/report`,
    { claim_id: claim, status: 'ready', summary: '修好了', fields, idempotency_key: 'old-ev' },
    s.tokens.aa,
  )
  s.tasks.evidence = task
  s.held.evidence = { role: 'aa', task, claim }
}
