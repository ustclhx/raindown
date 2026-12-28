import { afterEach, describe, expect, setDefaultTimeout, test } from 'bun:test'
import { execFileSync } from 'node:child_process'
import {
  chmodSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  statSync,
  writeFileSync,
} from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { parse } from 'yaml'
import {
  editWorkspaceEntry,
  fail,
  initRaindownHome,
  ok,
  raindownPaths,
  readWorkspaceEntrySync,
  saveWorkspaceEntry,
  WORKSPACE_FILE_MAX_BYTES,
  type WorkspaceEntry,
} from '../src/index.ts'

/** 项目文件里的总入口（add-conversation 4.1）：只改 `entry` 那一段，别的一个字节不动。 */

setDefaultTimeout(20_000)

const NEW: WorkspaceEntry = { role: 'demo-bot', can_send_to: ['aa', 'cc'], deliverable: 'general' }
const BASE = `# 最上面
id: demo-app
kind: product   # 种类
name: "演示"

# 仓库在哪
repos:
  - /x   # 第一个
notes: |
  第一行
    第二行
mine: {a: 1, b: [2, 3]}
`
const commentsOf = (text: string) => text.match(/#.*/g) ?? []

/** 原文里 `entry` 写成的各种样子，都放在 `name` 和 `repos` 之间。 */
const WRITTEN: Record<string, string> = {
  没写: '',
  一个词: 'entry: index.ts\n',
  一个词带注释: 'entry: index.ts # 打包从这里开始\n',
  带引号: 'entry: "a: b # 不是注释"\n',
  空着: 'entry:\n',
  多行文字: 'entry: |\n  a\n  b\n\n',
  折行的引号: 'entry: "in\n  dex"\n',
  列表: 'entry:\n  - a.ts # 甲\n  - b.ts\n',
  顶格的列表: 'entry:\n- a.ts\n- b.ts\n',
  写在一行里: 'entry: {role: aa, can_send_to: [bb]} # 总\n',
  别的几项: 'entry:\n  main: index.ts\n  # 里面的\n',
  总入口: `entry: # 总\n  role: aa # 谁\n  can_send_to: # 派给\n    - bb # 二\n    # 说明\n    - cc # 三\n  paused: true # 先停着\n  # 以后再加\n`,
  缩进四格: `entry:\n    role: aa\n    can_send_to: [bb, cc]   # 两个\n    deliverable: other\n`,
}
const withEntry = (written: string) => BASE.replace('\n# 仓库', `${written}\n# 仓库`)

describe('改原文', () => {
  test.each(Object.entries(WRITTEN))('%s：设、取消，别的字节都不变', (_, written) => {
    for (const eol of ['\n', '\r\n']) {
      const [head = '', tail = ''] = [
        BASE.split('\n# 仓库')[0],
        `\n# 仓库${BASE.split('\n# 仓库')[1]}`,
      ].map((x) => String(x).replaceAll('\n', eol))
      const text = head + written.replaceAll('\n', eol) + tail
      const none = editWorkspaceEntry(text, null) as string
      // 文字末尾的空行算在那段文字里，跟着走。
      expect(none.replace(/(\r?\n)+/g, '\n')).toBe((head + tail).replace(/(\r?\n)+/g, '\n'))
      expect('entry' in parse(none)).toBe(false)

      const set = editWorkspaceEntry(text, NEW) as string
      if (written !== '') {
        expect(set.startsWith(head)).toBe(true)
        expect(set.endsWith(tail.trimStart())).toBe(true)
      }
      const after = parse(set)
      // 约定写的就是缺省的，没写过就不添。
      expect({
        deliverable: 'general',
        ...after.entry,
        can_send_to: after.entry.can_send_to.toSorted(),
      }).toEqual({ ...NEW, ...(after.entry.paused === undefined ? {} : { paused: false }) })
      expect({ ...after, entry: 0 }).toEqual({ ...parse(text), entry: 0 })
      expect(set.replaceAll('\r\n', '').includes('\r')).toBe(false)
      if (eol === '\r\n') expect(set.replaceAll('\r\n', '')).not.toContain('\n')
      // 再设一遍一样的，一个字节不动；取消以后和直接取消一样。
      expect(editWorkspaceEntry(set, NEW)).toBe(set)
      if (written !== '') expect(editWorkspaceEntry(set, null)).toBe(none)
    }
  })

  test('总入口里写的注释：留下的那几项都还在，只少了去掉的那一行', () => {
    const text = withEntry(WRITTEN.总入口 as string)
    const kept = editWorkspaceEntry(text, {
      role: 'dd',
      can_send_to: ['bb', 'cc'],
      paused: false,
    }) as string
    expect(commentsOf(kept)).toEqual(commentsOf(text))
    expect(kept).toBe(text.replace('role: aa', 'role: dd').replace('paused: true', 'paused: false'))
    const one = editWorkspaceEntry(text, { role: 'aa', can_send_to: ['cc', 'ee'] }) as string
    expect(one).toBe(
      text
        .replace('    - bb # 二\n', '')
        .replace('- cc # 三\n', '- cc # 三\n    - ee\n')
        .replace('paused: true', 'paused: false'),
    )
  })

  test('写在最后、文件末尾没有换行', () => {
    const set = editWorkspaceEntry('id: a\nentry:\n  role: aa', { role: 'bb' }) as string
    expect(set).toBe('id: a\nentry:\n  role: bb')
    expect(editWorkspaceEntry('id: a', { role: 'bb' })).toBe('id: a\nentry:\n  role: bb\n')
    expect(editWorkspaceEntry('id: a\nentry: x', null)).toBe('id: a\n')
  })

  test('像真假、像空的标识加引号，读回来还是字', () => {
    for (const role of ['true', 'null', 'no', 'yes'])
      expect(
        parse(editWorkspaceEntry('id: a\n', { role, can_send_to: [role, 'aa'] }) as string).entry,
      ).toEqual({ role, can_send_to: [role, 'aa'] })
  })

  test('认不出来、改了会动到别处的，不改', () => {
    for (const text of [
      '{id: a, entry: x}',
      'id: a\nentry: x\nentry: y\n',
      'id: a\nentry: &x index.ts\nmain: *x\n',
      '? entry\n: x\nid: a\n',
      'id: a\n  bad: [',
    ]) {
      const r = editWorkspaceEntry(text, NEW)
      if (r !== null) expect({ ...parse(r), entry: 0 }).toEqual({ ...parse(text), entry: 0 })
      if (!text.startsWith('?')) expect(r).toBeNull()
    }
  })
})

const roots: string[] = []
afterEach(() => {
  for (const r of roots.splice(0)) rmSync(r, { recursive: true, force: true })
})
const REF = 'ws/demo-app'
const VALID = BASE.replace('name:', 'description: 说明\nname:')
async function setup(text = VALID, name = 'demo-app.yaml') {
  const root = mkdtempSync(join(tmpdir(), 'raindown-ws-entry-'))
  roots.push(root)
  const home = join(root, 'home')
  const made = await initRaindownHome(home)
  if (!made.ok) throw new Error(made.error.message)
  const { config } = raindownPaths(home)
  const file = join(config, 'workspaces', name)
  const git = (...args: string[]) =>
    execFileSync('git', ['-C', config, ...args], { encoding: 'utf8' }).trim()
  writeFileSync(file, text)
  git('add', '-A')
  git('-c', 'user.name=t', '-c', 'user.email=t@t', 'commit', '-qm', 'x')
  const read = () => readWorkspaceEntrySync(home, REF)
  const save = (
    next: WorkspaceEntry | null,
    seen = read()?.version ?? '',
    check = () => ok(null),
  ) => saveWorkspaceEntry(home, REF, next, seen, check)
  return { home, config, file, git, read, save, text: () => readFileSync(file, 'utf8') }
}

describe('只改变的那个值', () => {
  const put = (entry: string, next: WorkspaceEntry) => {
    const out = editWorkspaceEntry(withEntry(`${entry}\n`), next)
    return out === null ? null : out.slice(withEntry('').indexOf('\n# 仓库')).split('\n\n# 仓库')[0]
  }
  test('没变就一个字节不动：引号、注释、写着缺省的、名单换了次序', () => {
    for (const [entry, next] of [
      ['entry: {role: "aa"} # IMPORTANT', { role: 'aa' }],
      ['entry: {role: aa, paused: false}', { role: 'aa', deliverable: 'general' }],
      [
        'entry:\n  role: "aa"\n  can_send_to: [bb, "cc"] # 两个',
        { role: 'aa', can_send_to: ['cc', 'bb'] },
      ],
    ] as [string, WorkspaceEntry][])
      expect(put(entry, next)).toBe(entry)
    expect(editWorkspaceEntry('{id: a, entry: {role: aa}}', { role: 'aa' })).toBe(
      '{id: a, entry: {role: aa}}',
    )
  })

  test('写在括号里的就在括号里改，引号和行尾注释留着', () => {
    const from = `entry: {role: "aa", can_send_to: [bb, 'cc'], paused: true} # IMPORTANT`
    const all = { role: 'aa', can_send_to: ['bb', 'cc'], paused: true }
    for (const [next, want] of [
      [{ ...all, role: 'dd' }, from.replace('"aa"', '"dd"')],
      [{ ...all, paused: false }, from.replace('true', 'false')],
      [{ ...all, can_send_to: ['cc'] }, from.replace("bb, 'cc'", "'cc'")],
      [{ ...all, can_send_to: ['bb', 'ee'] }, from.replace("'cc'", 'ee')],
      [{ ...all, can_send_to: ['ee'] }, from.replace("bb, 'cc'", 'ee')],
      [{ ...all, deliverable: 'other' }, from.replace('true}', 'true, deliverable: other}')],
      [{ role: 'aa', paused: true }, from.replace("can_send_to: [bb, 'cc'], ", '')],
    ] as [WorkspaceEntry, string][])
      expect(put(from, next)).toBe(want)
  })

  test('留不住注释、写成引用的整段：不改', () => {
    const rows = 'entry:\n  role: aa\n  can_send_to: [\n    bb, # 二\n    cc,\n  ]'
    expect(put(rows, { role: 'aa', can_send_to: ['cc'] })).toBeNull()
    expect(put(rows, { role: 'dd', can_send_to: ['bb', 'cc'] })).toContain('bb, # 二')
    const alias = `id: a\nmine: &e {role: aa}\nentry: *e # 说明\n`
    expect(editWorkspaceEntry(alias, { role: 'aa' })).toBe(alias)
    expect(editWorkspaceEntry(alias, { role: 'bb' })).toBeNull()
  })
})

describe('保存', () => {
  test('设、改、取消各提交一次，只带这一个文件；一样的不写也不提交', async () => {
    const s = await setup()
    writeFileSync(join(s.config, 'other.txt'), '别的')
    const count = () => Number(s.git('rev-list', '--count', 'HEAD'))
    const n = count()
    expect(await s.save(NEW)).toMatchObject({ ok: true, data: { entry: NEW, leftover: null } })
    expect(count()).toBe(n + 1)
    expect(s.git('show', '--name-only', '--format=%an')).toContain('workspaces/demo-app.yaml')
    expect(s.git('status', '--porcelain')).toBe('?? other.txt')
    await s.save(NEW)
    expect(count()).toBe(n + 1)
    expect(await s.save({ ...NEW, paused: true })).toMatchObject({
      data: { entry: { paused: true } },
    })
    expect(await s.save(null)).toMatchObject({ ok: true, data: { entry: null, version: 'none' } })
    expect(s.text()).toBe(VALID)
    expect(readdirSync(join(s.config, 'workspaces')).filter((f) => f.endsWith('.tmp'))).toEqual([])
  })

  test('原来写着别的：给出原文，换掉以后没有了', async () => {
    const s = await setup(VALID.replace('repos:', 'entry: "index.ts" # 打包\nrepos:'))
    expect(s.read()).toMatchObject({ entry: null, leftover: '"index.ts" # 打包' })
    await s.save(NEW)
    expect(s.read()).toMatchObject({ entry: NEW, leftover: null })
    expect(s.text()).not.toContain('index.ts')
  })

  test('看到的不是最新的：保存、暂停、取消都不写；别处改了不算变', async () => {
    const s = await setup()
    const old = s.read()?.version as string
    await s.save(NEW)
    const before = s.text()
    for (const next of [NEW, { ...NEW, paused: true }, null])
      expect(await s.save(next, old)).toMatchObject({ error: { code: 'chat_changed' } })
    expect(s.text()).toBe(before)
    const seen = s.read()?.version as string
    writeFileSync(s.file, before.replace('种类', '改过的注释'))
    expect(await s.save({ ...NEW, paused: true }, seen)).toMatchObject({ ok: true })
    expect(s.text()).toContain('改过的注释')
  })

  test('名单写成引用、改的是别处：旧页面保存、暂停、取消都不写', async () => {
    const at = (who: string) =>
      `${VALID}targets: &lst [${who}]\nentry:\n  role: demo-bot\n  can_send_to: *lst # 引用\n`
    const s = await setup(at('aa'))
    const seen = s.read()?.version
    expect(s.read()?.entry?.can_send_to).toEqual(['aa'])
    writeFileSync(s.file, at('cc'))
    const old = { role: 'demo-bot', can_send_to: ['aa'] }
    for (const next of [old, { ...old, paused: true }, null])
      expect(await s.save(next, seen)).toMatchObject({ error: { code: 'chat_changed' } })
    expect(s.text()).toBe(at('cc'))
    expect(await s.save(old)).toMatchObject({ ok: true })
    expect(s.text()).toBe(at('cc').replace('*lst #', '[aa] #'))
  })

  test('写了会读不回来：不写，文件和历史都不动；刚好到上限的照样写', async () => {
    const size = (n: number) => `${VALID}# ${'x'.repeat(n - Buffer.byteLength(VALID) - 3)}\n`
    const s = await setup(size(WORKSPACE_FILE_MAX_BYTES - 4))
    const [before, head] = [s.text(), s.git('rev-parse', 'HEAD')]
    const r = await s.save({ role: 'demo-bot' })
    expect(r).toMatchObject({ error: { code: 'workspace_write_failed' } })
    expect(r.ok ? '' : r.error.message).toContain('太大了')
    expect([s.text(), s.git('rev-parse', 'HEAD'), s.git('status', '--porcelain')]).toEqual([
      before,
      head,
      '',
    ])
    const more = Buffer.byteLength('entry:\n  role: demo-bot\n')
    for (const [mark, over] of [
      ['', 0],
      ['\uFEFF', 1],
    ] as [string, number][]) {
      const t = await setup(mark + size(WORKSPACE_FILE_MAX_BYTES - more - 3 * mark.length + over))
      expect((await t.save({ role: 'demo-bot' })).ok).toBe(over === 0)
      expect(t.read()?.entry ?? null).toEqual(over === 0 ? { role: 'demo-bot' } : null)
    }
  })

  test('存成、撤回以后，文件的权限都和原来一样', async () => {
    const s = await setup()
    const mode = () => statSync(s.file).mode & 0o777
    for (const want of [0o600, 0o640, 0o664]) {
      chmodSync(s.file, want)
      expect((await s.save({ role: `r${want}` })).ok).toBe(true)
      expect(mode()).toBe(want)
    }
    chmodSync(s.file, 0o600)
    const before = s.text()
    writeFileSync(join(s.config, '.git/hooks/pre-commit'), '#!/bin/sh\nexit 1\n', { mode: 0o755 })
    expect((await s.save(NEW)).ok).toBe(false)
    expect([s.text(), mode()]).toEqual([before, 0o600])
  })

  test('两份同时保存，看到的一样：只成一个', async () => {
    const s = await setup()
    const seen = s.read()?.version as string
    const r = await Promise.all([s.save({ role: 'aa' }, seen), s.save({ role: 'bb' }, seen)])
    expect(r.filter((x) => x.ok)).toHaveLength(1)
  })

  test('写之前核不过、提交不进去、有暂存的：文件和原来一样', async () => {
    const s = await setup()
    const no = () => fail('usage', 'invalid_arguments', '不行')
    expect(await s.save(NEW, undefined, no as never)).toMatchObject({
      error: { code: 'invalid_arguments' },
    })
    expect(s.text()).toBe(VALID)
    const hook = join(s.config, '.git/hooks/pre-commit')
    writeFileSync(hook, '#!/bin/sh\nexit 1\n', { mode: 0o755 })
    expect(await s.save(NEW)).toMatchObject({
      error: { code: 'config_commit_failed', details: { outcome: 'undone' } },
    })
    expect(s.text()).toBe(VALID)
    expect(s.git('status', '--porcelain')).toBe('')
    writeFileSync(s.file, `${VALID}more: 1\n`)
    s.git('add', '-A')
    expect(await s.save(NEW)).toMatchObject({ error: { code: 'workspace_file_staged' } })
  })

  test('文件写坏了、没有这个项目：读不出来，也不写；.yml 一样能改', async () => {
    const s = await setup('id: [')
    expect(s.read()).toBeNull()
    expect(await s.save(NEW)).toMatchObject({ error: { code: 'unknown_workspace' } })
    expect(s.text()).toBe('id: [')
    const y = await setup(`\uFEFF${VALID}`, 'demo-app.yml')
    await y.save(NEW)
    expect(y.read()?.entry).toEqual(NEW)
    expect(y.text().startsWith('\uFEFF# 最上面')).toBe(true)
  })
})
