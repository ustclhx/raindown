import { describe, expect, test } from 'bun:test'
import type { ReactNode } from 'react'
import { renderToStaticMarkup } from 'react-dom/server'
import {
  AppShell,
  Checkbox,
  CopyBlock,
  DiffView,
  EmptyState,
  ItemRow,
  ItemRows,
  KeyValue,
  MetaLine,
  PageHeader,
  SignOffBar,
  STATUSES,
  StatusBadge,
  StatusIcon,
  sectionCrumb,
  statusLabel,
  TaskCard,
  TaskRow,
  TaskRows,
  TextLink,
} from '../src/index.ts'
import type { AppShellProps } from '../src/raindown/app-shell.tsx'

const html = (node: ReactNode) => renderToStaticMarkup(node)

describe('外壳', () => {
  const shell = (o: Partial<AppShellProps> = {}) =>
    html(
      <AppShell
        current="projects"
        title="演示项目"
        waiting={3}
        projects={[
          { href: '/ui/projects/a', label: '甲' },
          { href: '/ui/projects/b', label: '乙' },
        ]}
        {...o}
      >
        <p>正文</p>
      </AppShell>,
    )
  /** 侧栏和底部栏各标出哪几项。 */
  const marked = (h: string) =>
    h
      .split('</main>')
      .map((part) => [...part.matchAll(/<a href="([^"]*)" aria-current="page"/g)].map((m) => m[1]))

  test('没有上级时标题是一级标题；有上级时写成位置，一级标题留给正文', () => {
    expect(shell()).toMatch(/<h1[^>]*>演示项目<\/h1>/)
    const deep = shell({ crumbs: [sectionCrumb('projects')] })
    expect(deep).not.toContain('<h1')
    expect(deep).toMatch(/<nav aria-label="位置"[\s\S]*href="\/ui\/projects"[\s\S]*演示项目/)
  })

  test('两处导航各只标一项：项目页标那个项目，别的页面说到项目时不抢', () => {
    const b = { href: '/ui/projects/b', label: '乙', current: true }
    expect(marked(shell())).toEqual([['/ui/projects'], ['/ui/projects']])
    expect(marked(shell({ projects: [b] }))).toEqual([['/ui/projects/b'], ['/ui/projects']])
    expect(marked(shell({ projects: [b], current: 'board' }))).toEqual([
      ['/ui/board'],
      ['/ui/board'],
    ])
    // 日报不在手机底部栏里，标看板。
    expect(marked(shell({ current: 'reports' }))).toEqual([['/ui/reports'], ['/ui/board']])
  })

  test('等你的数量：两处都有；0 和读不到时不显示，其余照旧', () => {
    expect(shell().match(/等你 <\/span>3/g)).toHaveLength(2)
    expect(shell({ waiting: 120 })).toContain('99+')
    for (const waiting of [0, null]) {
      const h = shell({ waiting, projects: [] })
      expect(h).not.toContain('等你')
      expect(h).toContain('正文')
      expect(h).toContain('href="/ui/roles"')
    }
  })
})

describe('状态', () => {
  test('名称不重复，每种都有图标和名称', () => {
    expect(new Set(STATUSES.map(statusLabel)).size).toBe(STATUSES.length)
    for (const s of STATUSES) {
      const h = html(<StatusBadge status={s} />)
      expect(h).toContain('<svg')
      expect(h).toContain(`data-status="${s}">${statusLabel(s)}`)
    }
  })

  test('图标旁边有字时读屏不念，单独用时念名称', () => {
    expect(html(<StatusIcon status="doing" />)).toContain('aria-hidden="true"')
    expect(html(<StatusIcon status="doing" alone />)).toContain('aria-label="进行中"')
  })
})

test('签收条：签收和退回是同一个表单的两个按钮，备注框连着错误说明', () => {
  const h = html(
    <SignOffBar
      action="/ui/tasks/t1/accept"
      returnAction="/ui/tasks/t1/return"
      fields={{ _submission: 's1' }}
      note={{ limit: 200, defaultValue: '再看看', error: '写明原因' }}
    >
      <Checkbox name="checked" label="打开看过了" />
    </SignOffBar>,
  )
  expect(h.match(/<form/g)).toHaveLength(1)
  expect(h).toContain('action="/ui/tasks/t1/accept"')
  expect(h).toMatch(/<button[^>]*formAction="\/ui\/tasks\/t1\/return"[^>]*>退回/i)
  expect(h).toContain('name="_submission" value="s1"')
  expect(h).toMatch(/<textarea[^>]*aria-describedby="sign-off-note-error/)
  expect(h).toContain('>再看看</textarea>')
  // 没填过的人看得到上限，和正文一样宽、一样的边距。
  expect(h).toContain('placeholder="备注（退回时写原因），最多 200 字"')
  expect(h).toMatch(
    /<form[^>]*>(?:<input[^>]*>)*<div class="[^"]*max-w-detail[^"]*px-4[^"]*md:px-6/,
  )
  // 两个按钮提交的是同一个字段。
  expect(h.match(/<textarea/g)).toHaveLength(1)
  expect(h).toMatch(/<textarea[^>]*name="_note"/)
})

test('签收条：按钮的字、提示字能换；没给地址的那一侧没有按钮', () => {
  const buttons = (h: string) => [...h.matchAll(/<button[^>]*>([^<]*)</g)].map((m) => m[1])
  const words = { submitLabel: '批准', returnLabel: '驳回' }
  const note = { limit: 200, placeholder: '备注（驳回时写原因）' }
  const both = html(<SignOffBar action="/ok" returnAction="/no" {...words} note={note} />)
  expect(buttons(both)).toEqual(['驳回', '批准'])
  expect(both).toContain('placeholder="备注（驳回时写原因），最多 200 字"')
  expect(buttons(html(<SignOffBar action="/ok" note={{ limit: 200 }} />))).toEqual(['签收'])
  const no = html(<SignOffBar returnAction="/no" {...words} note={note} />)
  expect(buttons(no)).toEqual(['驳回'])
  expect(no).toMatch(/<form[^>]* action="\/no"/)
})

test('没有的内容不占位：标题下一行、名称和值、空页面', () => {
  expect(html(<MetaLine who="小助手" project={null} time="昨天" />).match(/·/g)).toHaveLength(1)
  const kv = html(
    <KeyValue
      items={[
        { label: '项目', value: '甲' },
        { label: '期限', value: null },
      ]}
    />,
  )
  expect(kv).toContain('项目')
  expect(kv).not.toContain('期限')
  expect(html(<EmptyState kind="error" title="没读到" />)).toContain('role="alert"')
  expect(html(<EmptyState kind="empty" title="还没有任务" />)).not.toContain('role="alert"')
  expect(html(<PageHeader title="甲" level={2} />)).toMatch(/^<header[^>]*><h2/)
})

test('差异：加的、删的除颜色外还有记号和读屏文字', () => {
  const h = html(
    <DiffView
      label="规范"
      rows={[
        { op: 'del', text: '旧', noEol: false },
        { op: 'add', text: '新', noEol: true },
      ]}
    />,
  )
  expect(h).toMatch(/data-op="del"[\s\S]*−[\s\S]*删掉：[\s\S]*旧/)
  expect(h).toMatch(/data-op="add"[\s\S]*\+[\s\S]*加上：[\s\S]*新[\s\S]*末尾没有换行/)
})

test('任务卡片和任务行：标题是链接，选中的一条标出来，等你的写明要做什么', () => {
  const one = { href: '/ui/tasks/t1', title: '写说明', meta: <MetaLine who="小助手" /> }
  expect(html(<TaskCard {...one} problem="自动检查没通过" />)).toMatch(
    /<a href="\/ui\/tasks\/t1"[^>]*>写说明<\/a>[\s\S]*自动检查没通过/,
  )
  const list = html(
    <TaskRows kind="list">
      <TaskRow {...one} look={{ kind: 'list', status: 'doing', selected: true }} />
    </TaskRows>,
  )
  expect(list).toMatch(/^<ul[^>]*><li/)
  expect(list).toContain('aria-current="true"')
  expect(list).toContain('role="img" aria-label="进行中"')
  const mine = html(<TaskRow {...one} look={{ kind: 'waiting', reason: '看结果', go: '去看' }} />)
  expect(mine).toContain('看结果')
  expect(mine).toMatch(/<a [^>]*>去看<\/a>/)
})

test('一行一条的列表：能点的标题是链接，不能点的没有链接；操作和正文都在', () => {
  const h = html(
    <ItemRows data-list="sources">
      <ItemRow href="/ui/sources/a" title="甲" status="有效" problem="读不到" data-source="a">
        正文
      </ItemRow>
      <ItemRow title="乙" action={<button type="button">撤销</button>} />
    </ItemRows>,
  )
  expect(h).toMatch(/^<ul data-list="sources"[^>]*><li data-source="a"/)
  expect(h.match(/<a /g)).toHaveLength(1)
  expect(h).toMatch(/有效[\s\S]*<a href="\/ui\/sources\/a"[^>]*>甲<\/a>[\s\S]*读不到[\s\S]*正文/)
  expect(h).toMatch(/乙[\s\S]*撤销/)
})

test('正文里的链接：去别的网站的在新标签页打开', () => {
  expect(html(<TextLink href="/ui/tasks">任务</TextLink>)).not.toContain('target')
  expect(
    html(
      <TextLink href="https://example.com" external>
        外面
      </TextLink>,
    ),
  ).toContain('target="_blank" rel="noopener noreferrer"')
})

test('要复制的文字：没有脚本时不出按钮，文字只出一份，点一下能全部选中', () => {
  const out = html(
    <CopyBlock copy="复制命令" data-line="add">
      {'bun "a"'}
    </CopyBlock>,
  )
  expect(out).toMatch(
    /<pre class="[^"]*\bselect-all\b[^"]*" data-line="add">bun &quot;a&quot;<\/pre>/,
  )
  expect(out.split('bun &quot;a').length).toBe(2)
  expect(out).not.toContain('<button')
})
