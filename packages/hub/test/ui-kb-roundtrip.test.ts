import { expect, test } from 'bun:test'
import { execFileSync } from 'node:child_process'
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { Hono } from 'hono'
import { diffRows } from '../src/ui/kb-review-views.tsx'
import { mountKnowledgePages } from '../src/ui/knowledge-routes.tsx'
import { barePage } from './bare-page.ts'
import { tidyHtml } from './tidy-html.ts'

test('差异能区分空白、不可见字符与字面转义，长行不截断', () => {
  const lines = [
    '',
    ' ',
    '\t',
    '\u200b',
    '\\u{200b}',
    '\ufe0f',
    '\u202e',
    '\u00a0',
    '\u2028',
    '长'.repeat(20000),
  ]
  const rows = diffRows(`${['--- a', '+++ b', ...lines.map((l) => `+${l}`)].join('\n')}\n`)
  expect(new Set(rows.map((r) => r.text)).size).toBe(lines.length)
  expect(rows.slice(1, -1).every((r) => r.text.startsWith('\\u{'))).toBe(true)
  expect(rows.at(-1)?.text === lines.at(-1)).toBe(true)
})

test('技能编辑不提交名字，保留附加字段和正文首行，再交旧表单不覆盖', async () => {
  const home = mkdtempSync(join(tmpdir(), 'rk-edit-'))
  try {
    const brain = join(home, 'brain'),
      dir = join(brain, 'skills', 'demo'),
      file = join(dir, 'SKILL.md')
    mkdirSync(dir, { recursive: true })
    const head = '---\nname: demo\ndescription: 示例\nmetadata:\n  custom: "abc" # 留下\n---\n'
    writeFileSync(file, `${head}\n原文`)
    mkdirSync(join(brain, 'norms'))
    writeFileSync(
      join(brain, 'norms', 'rule.md'),
      '---\ntitle: 适用范围\nsummary: 不可扩大\nowner: user\neffective_on: 2026-12-01\nversion: 1\ndeliverables: [removed]\n---\n内容',
    )
    mkdirSync(join(brain, 'internal'))
    writeFileSync(join(brain, 'internal', 'bad.md'), '没有头部')
    const git = (...args: string[]) =>
      execFileSync(
        'git',
        [
          '-c',
          'user.name=test',
          '-c',
          'user.email=test@example.org',
          '-c',
          'commit.gpgsign=false',
          ...args,
        ],
        { cwd: brain },
      )
    git('init', '-q')
    git('add', '.')
    git('commit', '-qm', 'demo')
    let mask = false
    const app = new Hono().basePath('/ui')
    mountKnowledgePages(
      app,
      {
        home,
        now: Date.now,
        registeredSecrets: (s) => (mask ? s.replaceAll('新文', '***') : s),
        ledger: {
          listSuggestions: () => [],
          autoAppliedSuggestions: () => [],
          dailyReport: () => null,
          getTask: () => null,
          taskEvents: () => [],
          tasksPinning: () => [],
          latestTaskEvent: () => null,
          taskObservation: () => null,
          pendingSubmission: () => null,
          submissionSettlement: () => null,
        },
      },
      {
        authed: () => true,
        sameOrigin: () => true,
        login: (c) => c.text('login', 401),
        page: barePage,
      },
    )
    const norm = tidyHtml(await (await app.request('/ui/knowledge/entry/norms/rule/edit')).text())
    expect(/name="deliverables" value="removed" checked/.test(norm)).toBe(true)
    const patrol = tidyHtml(await (await app.request('/ui/knowledge/patrol')).text())
    expect(patrol.includes('internal/bad')).toBe(true)
    expect(patrol.includes('href="/ui/knowledge/entry/internal/bad"')).toBe(true)
    const path = '/ui/knowledge/entry/skills/demo/edit'
    const html = tidyHtml(await (await app.request(path)).text())
    const base = html.match(/name="_base" value="([^"]+)/)?.[1] ?? ''
    expect(base).not.toBe('')
    const post = (body: string) =>
      app.request(path, {
        method: 'POST',
        body: new URLSearchParams({ _base: base, description: '示例', body }),
      })
    expect((await post('新文')).status).toBe(303)
    expect(readFileSync(file, 'utf8')).toBe(`${head}新文\n`)
    expect(html.includes('>\n\n原文</textarea>')).toBe(true)
    const stale = await post('另一份草稿')
    expect(stale.status).toBe(409)
    const staleHtml = tidyHtml(await stale.text())
    // 草稿按表单上的叫法列出，不露英文字段名。
    expect([
      staleHtml.includes('正文：另一份草稿'),
      staleHtml.includes('描述：示例'),
      /\b(body|description)：/.test(staleHtml),
    ]).toEqual([true, true, false])
    expect(readFileSync(file, 'utf8')).toBe(`${head}新文\n`)
    expect((await post('a'.repeat(150000))).status).toBe(413)
    mask = true
    const blocked = await app.request(path)
    expect(blocked.status).toBe(409)
    expect((await blocked.text()).includes('data-form="kb-edit"')).toBe(false)
  } finally {
    rmSync(home, { recursive: true, force: true })
  }
})

test('未登录时条目是否存在不影响任何知识路由的响应', async () => {
  const app = new Hono().basePath('/ui')
  mountKnowledgePages(
    app,
    {
      home: tmpdir(),
      now: Date.now,
      registeredSecrets: (s) => s,
      ledger: {
        listSuggestions: () => [],
        autoAppliedSuggestions: () => [],
        dailyReport: () => null,
        getTask: () => null,
        taskEvents: () => [],
        tasksPinning: () => [],
        latestTaskEvent: () => null,
        taskObservation: () => null,
        pendingSubmission: () => null,
        submissionSettlement: () => null,
      },
    },
    {
      authed: () => false,
      sameOrigin: () => true,
      login: (c) => c.text('login', 401),
      page: barePage,
    },
  )
  for (const path of [
    '',
    '/patrol',
    '/internal',
    '/research',
    '/new',
    '/entry/internal/missing',
    '/entry/internal/missing/edit',
  ]) {
    for (const method of path === '/new' || path.endsWith('/edit') ? ['GET', 'POST'] : ['GET']) {
      const r = await app.request(`/ui/knowledge${path}`, { method })
      expect([r.status, await r.text()]).toEqual([401, 'login'])
    }
  }
})
