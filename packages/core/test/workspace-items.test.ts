import { afterEach, describe, expect, setDefaultTimeout, test } from 'bun:test'
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import {
  allWorkspaceItems,
  builtinDeliverable,
  editWorkspaceItem,
  initRaindownHome,
  ok,
  raindownPaths,
  readWorkspaceEntrySync,
  readWorkspaceItemsSync,
  saveWorkspaceItems,
  switchedOn,
  type WorkspaceItemEdit,
} from '../src/index.ts'
import { writeWorkspace } from './helpers.ts'

/** 项目文件里的岗位和做法的开关（add-playbook-flows F3）：逐项读，改一项时别的一个字节不动。 */

setDefaultTimeout(20_000)

const AT = '2026-12-30T15:00:00+08:00'
const FILE = `# 最上面
id: demo-app
kind: product   # 种类
name: "演示"
description: 示例
repos: []
entry: { role: demo-bot, deliverable: general }   # 总入口
posts:
  # 写稿的
  writer: [aa, bb]   # 先甲后乙
  reviewer: [dd]
playbooks:
  daily-check: { auto: ${AT} }   # 每天看一次
notes: 最后
`
const roots: string[] = []
afterEach(() => {
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true })
})
async function homeWith(files: Record<string, string>) {
  const root = mkdtempSync(join(tmpdir(), 'raindown-items-'))
  roots.push(root)
  const home = join(root, 'home')
  const made = await initRaindownHome(home)
  if (!made.ok) throw new Error(made.error.message)
  for (const [id, text] of Object.entries(files))
    writeFileSync(join(raindownPaths(home).workspaces, `${id}.yaml`), text)
  return home
}
const read = (home: string, ref = 'ws/demo-app') => {
  const r = readWorkspaceItemsSync(home, ref)
  if (r === null) throw new Error('读不出来')
  return r
}

describe('逐项读', () => {
  test('写着 deliverable: general 的项目文件照样读得进，总入口还在', async () => {
    const home = await homeWith({ 'demo-app': FILE })
    expect(readWorkspaceEntrySync(home, 'ws/demo-app')?.entry).toMatchObject({ role: 'demo-bot' })
    expect(read(home)).toMatchObject({
      posts: { writer: ['aa', 'bb'], reviewer: ['dd'] },
      playbooks: { 'daily-check': { auto: AT } },
      problems: [],
    })
  })

  test('手改坏一项：只有那一项不生效、写明是哪一项，别的岗位、开关和总入口照常', async () => {
    const home = await homeWith({
      'demo-app': FILE.replace('[aa, bb]', '甲和乙').replace(
        'playbooks:\n',
        'playbooks:\n  feature-plan: { auto: 明天 }\n',
      ),
    })
    const r = read(home)
    expect(r.posts).toEqual({ reviewer: ['dd'] })
    expect(r.playbooks).toEqual({ 'daily-check': { auto: AT } })
    expect(r.problems.map((p) => [p.section, p.item])).toEqual([
      ['posts', 'writer'],
      ['playbooks', 'feature-plan'],
    ])
    expect(readWorkspaceEntrySync(home, 'ws/demo-app')?.entry?.role).toBe('demo-bot')
  })

  test.each([
    ['重复的人', '[aa, aa]', '同一个角色只能写一次'],
    ['没有人', '[]', '至少写一个角色'],
    ['九个人', '[a1, a2, a3, a4, a5, a6, a7, a8, a9]', '最多写 8 个角色'],
  ])('岗位写了%s：写明为什么', async (_, value, message) => {
    const home = await homeWith({ 'demo-app': FILE.replace('[aa, bb]', value) })
    expect(read(home).problems).toEqual([{ section: 'posts', item: 'writer', message }])
  })

  test('开关里引用了自己：只坏那一项，别的岗位、开关、总入口照常，也还能改别的', async () => {
    const home = await homeWith({
      'demo-app': FILE.replace('playbooks:\n', 'playbooks:\n  example: &self [*self]\n'),
    })
    const r = read(home)
    expect(r.playbooks).toEqual({ 'daily-check': { auto: AT } })
    expect(r.problems.map((p) => [p.section, p.item])).toEqual([['playbooks', 'example']])
    expect(readWorkspaceEntrySync(home, 'ws/demo-app')?.entry?.role).toBe('demo-bot')
    const edit = { section: 'posts', item: 'writer', next: ['cc'] } as const
    const saved = await saveWorkspaceItems(home, 'ws/demo-app', [edit], r.version, () => ok(null))
    expect(saved).toMatchObject({ ok: true, data: { posts: { writer: ['cc'] } } })
  })

  test('一次读全部项目；写坏了整份读不出来的不在里面', async () => {
    const home = await homeWith({ 'demo-app': FILE, 'demo-bad': 'id: [' })
    writeWorkspace(home, 'demo-two', {
      ...{ id: 'demo-two', kind: 'product', name: '二', description: '示例', repos: [] },
    })
    const all = allWorkspaceItems(home)
    expect(all.map((w) => w.ref)).toContain('ws/demo-two')
    expect(all.map((w) => w.ref)).not.toContain('ws/demo-bad')
    expect(all.find((w) => w.ref === 'ws/demo-app')?.posts.writer).toEqual(['aa', 'bb'])
  })

  test('打开以后删了又重建的页不算打开；一直在的、没有历史可查的算', () => {
    const at = Date.parse(AT)
    expect([switchedOn(AT, at - 1), switchedOn(AT, at), switchedOn(AT, null)]).toEqual([
      ...[true, true, true],
    ])
    expect([switchedOn(AT, at + 1), switchedOn(undefined, null)]).toEqual([false, false])
  })
})

describe('改一项', () => {
  const cases: [string, WorkspaceItemEdit, string, string][] = [
    [
      '换人',
      { section: 'posts', item: 'writer', next: ['cc', 'aa'] },
      'writer: [aa, bb]',
      'writer: [cc, aa]',
    ],
    [
      '加一个开关',
      { section: 'playbooks', item: 'daily-check', next: { auto: AT, entry: AT } },
      `{ auto: ${AT} }`,
      `{ auto: ${AT}, entry: ${AT} }`,
    ],
  ]
  test.each(cases)('%s：只有那一处变，注释和别的一个字节不动', (_, edit, from, to) => {
    const out = editWorkspaceItem(FILE, edit)?.replaceAll('"', '')
    expect(out).toBe(FILE.replace(from, to).replaceAll('"', ''))
  })

  test('加一个岗位、去掉一个：别的照旧，注释都在', () => {
    const more = editWorkspaceItem(FILE, { section: 'posts', item: 'lead', next: ['cc'] }) ?? ''
    expect(more).toContain('lead: [cc]')
    for (const line of FILE.split('\n')) expect(more).toContain(line)
    const less = editWorkspaceItem(more, { section: 'posts', item: 'lead', next: null })
    expect(less).toBe(FILE)
  })

  test('去掉只剩的一项：写在别处的注释都还在，再加回来也行', () => {
    const text = FILE.replace('  reviewer: [dd]\n', '  # 复核的还没定\n')
    const less = editWorkspaceItem(text, { section: 'posts', item: 'writer', next: null }) ?? ''
    for (const kept of ['# 写稿的', '# 复核的还没定', '# 总入口', '# 每天看一次'])
      expect(less).toContain(kept)
    expect(less).not.toContain('先甲后乙')
    const again = editWorkspaceItem(less, { section: 'posts', item: 'lead', next: ['cc'] }) ?? ''
    expect(again).toContain('lead: [cc]')
    for (const kept of ['# 写稿的', '# 复核的还没定']) expect(again).toContain(kept)
  })

  test.each<[string, WorkspaceItemEdit, string]>([
    ['重复的人', { section: 'posts', item: 'maker', next: ['aa', 'aa'] }, '只能写一次'],
    ['没有人', { section: 'posts', item: 'maker', next: [] }, '至少写一个'],
    ['岗位名不对', { section: 'posts', item: 'Bad Name', next: ['aa'] }, ''],
    ['不是时刻', { section: 'playbooks', item: 'daily-check', next: { auto: '明天' } }, '时刻'],
  ])('%s：不存，写明为什么，文件没动', async (_, edit, why) => {
    const home = await homeWith({ 'demo-app': FILE })
    const { version } = read(home)
    const r = await saveWorkspaceItems(home, 'ws/demo-app', [edit], version, () => ok(null))
    expect(r).toMatchObject({ ok: false, error: { code: 'invalid_arguments' } })
    expect(r.ok ? '' : r.error.message).toContain(why)
    expect(read(home).text).toBe(FILE)
  })

  test('一样的不动；两段都没写过的文件，加在后面', () => {
    const same = { section: 'posts', item: 'writer', next: ['aa', 'bb'] } as const
    expect(editWorkspaceItem(FILE, same)).toBe(FILE)
    const bare = 'id: demo-app\nkind: product\nname: 演示\ndescription: 示例\nrepos: []\n'
    expect(editWorkspaceItem(bare, same)).toBe(`${bare}posts:\n  writer: [aa, bb]\n`)
  })

  test('保存：记进历史；看到的不是最新的不写；核不过的不写', async () => {
    const home = await homeWith({ 'demo-app': FILE })
    const { version } = read(home)
    const edit: WorkspaceItemEdit = { section: 'posts', item: 'writer', next: ['cc'] }
    const save = (seen: string, check = () => ok(null) as ReturnType<typeof ok<null>>) =>
      saveWorkspaceItems(home, 'ws/demo-app', [edit], seen, check)
    const saved = await save(version)
    expect(saved).toMatchObject({ ok: true, data: { posts: { writer: ['cc'] }, recorded: true } })
    const text = () => readFileSync(join(raindownPaths(home).workspaces, 'demo-app.yaml'), 'utf8')
    expect(text()).toContain('# 先甲后乙')
    const now = text()
    expect(await save(version)).toMatchObject({ ok: false })
    expect(text()).toBe(now)
  })

  test('几项一次写入：都写上；有一项不合格就一项也不写', async () => {
    const home = await homeWith({ 'demo-app': FILE })
    const { version } = read(home)
    const save = (...edits: WorkspaceItemEdit[]) =>
      saveWorkspaceItems(home, 'ws/demo-app', edits, version, () => ok(null))
    const writer = { section: 'posts', item: 'writer', next: ['cc'] } as const
    expect(await save(writer, { section: 'posts', item: 'lead', next: [] })).toMatchObject({
      ok: false,
    })
    expect(read(home).text).toBe(FILE)
    await save(writer, { section: 'posts', item: 'reviewer', next: null })
    expect(read(home).posts).toEqual({ writer: ['cc'] })
    expect(read(home).text).toContain('# 先甲后乙')
  })
})

test('随程序自带的 general 和升级前写进数据目录的那份是同一个版本', () => {
  expect(builtinDeliverable('general').version).toBe('6584c6d6fc1d3184')
})
