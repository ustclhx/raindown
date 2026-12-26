import { afterAll, describe, expect, test } from 'bun:test'
import { rmSync } from 'node:fs'
import { join } from 'node:path'
import { parse } from 'yaml'
import { git } from '../src/git.ts'
import type { KbReader } from '../src/kb/access.ts'
import { patchHeader, rewriteHeader } from '../src/kb/header-edit.ts'
import { appendToKb, applyKbEdits, editKbEntry, headerComments } from '../src/write/edits.ts'
import {
  internalHeaderOf,
  normHeaderOf,
  skillHeaderOf,
  tempHome,
  writeKbFile,
  writeText,
} from './helpers.ts'

/** 只写改哪一段（add-knowledge-evolution D3）：替换、取目标、隐藏内容。 */

const homes: string[] = []
afterAll(() => {
  for (const h of homes) rmSync(h, { recursive: true, force: true })
})
const MAX = 65_536
const text = (r: { ok: boolean; data?: unknown }) => (r.ok ? (r.data as string) : null)
const why = (r: { ok: boolean; error?: { code: string; message: string } }) =>
  r.ok ? null : `${r.error?.code} ${r.error?.message}`

describe('依次替换', () => {
  test('按字面替换：正则符号、$ 与 \\ 原样写进去；后一处看得到前一处改完的样子', () => {
    expect(
      text(applyKbEdits('a.b axb', [{ find: 'a.b', replace: "$& $1 $$ $` $' \\n" }], MAX)),
    ).toBe("$& $1 $$ $` $' \\n axb")
    const chained = [
      { find: '一', replace: '二二' },
      { find: '二二', replace: '三' },
    ]
    expect(text(applyKbEdits('一\n', chained, MAX))).toBe('三\n')
  })

  test('没出现、出现两次、重叠着出现、为空：写明第几处与次数，不回显原文', () => {
    const at = (body: string, find: string) =>
      why(
        applyKbEdits(
          body,
          [
            { find: '头', replace: '头' },
            { find, replace: '' },
          ],
          MAX,
        ),
      )
    expect(at('头 甲', '乙')).toContain('第 2 处的 find 在原文里出现了 0 次')
    expect(at('头 甲 甲', '甲')).toContain('第 2 处的 find 在原文里出现了 2 次')
    expect(at('头 aaa', 'aa')).toContain('出现了 2 次')
    expect(at('头', '')).toContain('第 2 处的 find 不能为空')
    expect(at('头 机密一 机密一', '机密一')).not.toContain('机密')
  })

  test('每替换一处都核大小：中途超了就停，后面改小也不行；正好到上限可以', () => {
    const edits = [
      { find: 'x', replace: '汉汉汉汉' },
      { find: '汉汉汉汉', replace: 'x' },
    ]
    expect(why(applyKbEdits('x', edits, 11))).toContain('改完第 1 处以后有 12 字节')
    expect(text(applyKbEdits('x', edits, 12))).toBe('x')
  })
})

test('头部注释：引号与块文字里的 # 不算', () => {
  expect(headerComments('a: 1 # 甲\n# 乙\nb: "# 丙"\nc: |\n  # 丁\nd: x#y\n')).toEqual([
    '# 甲',
    '# 乙',
  ])
})

describe('取目标', () => {
  const role = (workspaces: string[], reads_external = false): KbReader => ({
    kind: 'role',
    principal: { id: 'curator', workspaces, reads_external, can: ['kb_propose'] },
  })
  const demo = role(['ws/demo'])
  const OWN = { workspace: 'ws/demo' }

  async function setup() {
    const home = tempHome('kb-edits-')
    homes.push(home)
    const brain = join(home, 'brain')
    writeKbFile(home, 'norms/rule.md', normHeaderOf(OWN))
    writeKbFile(home, 'internal/mine.md', internalHeaderOf('note', OWN), '甲句\n乙句\n')
    writeKbFile(
      home,
      'internal/other.md',
      internalHeaderOf('note', { workspace: 'ws/other' }),
      '甲句\n',
    )
    const rid = 'research/demo/r-0123456789ab'
    writeKbFile(
      home,
      'internal/cites.md',
      internalHeaderOf('resource', { ...OWN, sources: ['docs/a.md', rid] }),
      '甲句\n',
    )
    writeText(
      join(brain, 'internal/remark.md'),
      '---\ntype: note\ntitle: 甲\nsummary: 乙 # 给本人看的\nworkspace: ws/demo\n---\n甲句\n',
    )
    writeKbFile(
      home,
      'internal/old.md',
      internalHeaderOf('note', { ...OWN, superseded_by: 'internal/other' }),
      '甲句\n',
    )
    writeKbFile(
      home,
      'internal/older.md',
      internalHeaderOf('note', { ...OWN, superseded_by: 'internal/mine' }),
      '甲句\n',
    )
    for (const [name, sources] of [
      ['bare', []],
      ['only-research', [rid]],
    ] as const)
      writeKbFile(
        home,
        `internal/${name}.md`,
        internalHeaderOf('note', { ...OWN, sources }),
        '甲句\n',
      )
    // 连入口共 51 个文件，超过上限，谁也读不到。
    writeKbFile(home, 'skills/big/SKILL.md', skillHeaderOf('big', { metadata: OWN }))
    for (let i = 0; i < 50; i++) writeText(join(brain, `skills/big/f${i}.md`), '甲句\n')
    for (const [name, workspace] of [
      ['ours', 'ws/demo'],
      ['theirs', 'ws/other'],
    ] as const) {
      writeKbFile(home, `skills/${name}/SKILL.md`, skillHeaderOf(name, { metadata: { workspace } }))
      writeText(join(brain, `skills/${name}/steps.md`), '甲句\n')
    }
    const run = async (...args: string[]) => {
      const r = await git(brain, ['-c', 'user.name=t', '-c', 'user.email=t@example.test', ...args])
      if (r.code !== 0) throw new Error(args[0])
      return r.stdout.trim()
    }
    await run('init', '-q')
    const commit = async () => {
      await run('add', '-A')
      await run('commit', '-qm', '样例')
      return run('rev-parse', 'HEAD')
    }
    return { home, commit, first: await commit() }
  }
  const FIND = { find: '甲句', replace: '丙句' }
  const ABSENT = { find: '没有的话', replace: '丙句' }

  test('看不到的条目、别的项目技能里的文件、不存在：不管 find 有没有，说明逐字相同', async () => {
    const { home } = await setup()
    const got = await Promise.all(
      [
        'internal/other',
        'internal/none',
        'skills/theirs/steps.md',
        'skills/none/steps.md',
        'skills/ours/none.md',
        'skills/big',
        'skills/big/f0.md',
      ].flatMap((id) =>
        [FIND, ABSENT].map(async (e) =>
          JSON.stringify(await editKbEntry(home, id, { edits: [e] }, demo)),
        ),
      ),
    )
    expect(new Set(got).size).toBe(1)
    expect(got[0]).toContain('not_found')
    const mine = await editKbEntry(home, 'skills/ours/steps.md', { edits: [FIND] }, demo)
    expect(mine.ok && mine.data.after).toBe('丙句\n')
  })

  test('原文里有隐藏内容：不看 find 就拒绝；本人照常；看得到取代目标的照常', async () => {
    const { home } = await setup()
    // 明写着没有出处，不算有隐藏内容。
    const bare = await editKbEntry(home, 'internal/bare', { edits: [FIND] }, demo)
    expect(bare.ok && bare.data.after).toContain('sources: []')
    for (const id of [
      'internal/cites',
      'internal/remark',
      'internal/old',
      'internal/only-research',
    ]) {
      const [hit, miss] = await Promise.all(
        [FIND, ABSENT].map((e) => editKbEntry(home, id, { edits: [e] }, role(['ws/demo'], true))),
      )
      expect([id, JSON.stringify(hit)]).toEqual([id, JSON.stringify(miss)])
      expect(why(hit as never)).toContain('由使用者来改')
      expect((await editKbEntry(home, id, { edits: [FIND] }, { kind: 'user' })).ok).toBe(true)
    }
    expect((await editKbEntry(home, 'internal/older', { edits: [FIND] }, demo)).ok).toBe(true)
    // 取代目标换到看得到的范围就不算隐藏。
    expect(
      (await editKbEntry(home, 'internal/old', { edits: [FIND] }, role(['ws/demo', 'ws/other'])))
        .ok,
    ).toBe(true)
  })

  test('append 与 edits 走同一条路：看不到、有隐藏内容回得一样；没有那一项的种类写明', async () => {
    const { home } = await setup()
    const run = (id: string, append: object) =>
      editKbEntry(home, id, { append: { text: '乙', ...append } }, demo)
    for (const id of [
      'internal/other',
      'internal/none',
      'skills/big',
      'internal/cites',
      'internal/old',
    ])
      expect(JSON.stringify(await run(id, {}))).toBe(
        JSON.stringify(await editKbEntry(home, id, { edits: [ABSENT] }, demo)),
      )
    const ok = await run('internal/bare', { sources: ['task:t-1'] })
    expect(ok.ok && ok.data.after).toContain('sources:')
    expect(ok.ok && ok.data.after.endsWith('甲句\n\n乙\n')).toBe(true)
    expect((await run('skills/ours', {})).ok).toBe(true)
    const file = await run('skills/ours/steps.md', {})
    expect(file.ok && file.data.after).toBe('甲句\n\n乙\n')
    expect(why((await run('skills/ours', { verified_on: '2026-12-27' })) as never)).toContain(
      '技能不能用 append 写 verified_on',
    )
    expect(
      why((await run('skills/ours/steps.md', { sources: ['a'], aliases: ['b'] })) as never),
    ).toContain('附件不能用 append 写 sources、aliases')
    expect(why((await run('norms/rule', {})) as never)).toContain('不能用 append')
  })

  test('行尾是回车换行的文件：两种提法都说明原因，不看 find；看不到的照旧按不存在', async () => {
    const { home, commit } = await setup()
    const crlf = (workspace: string) =>
      `---\ntype: note\ntitle: 甲\nsummary: 乙\nworkspace: ${workspace}\n---\n甲句\n`.replaceAll(
        '\n',
        '\r\n',
      )
    writeText(join(home, 'brain/internal/crlf.md'), crlf('ws/demo'))
    writeText(join(home, 'brain/internal/crlf-other.md'), crlf('ws/other'))
    await commit()
    for (const change of [{ edits: [FIND] }, { edits: [ABSENT] }, { append: { text: '乙' } }]) {
      expect(why((await editKbEntry(home, 'internal/crlf', change, demo)) as never)).toContain(
        '行尾是回车加换行',
      )
      expect(
        why((await editKbEntry(home, 'internal/crlf-other', change, demo)) as never),
      ).toContain('not_found')
    }
  })

  test('全文与返回的提交号是同一个：按旧提交取就用旧原文，工作区没提交的改动不算', async () => {
    const { home, commit, first } = await setup()
    writeKbFile(home, 'internal/mine.md', internalHeaderOf('note', OWN), '甲句\n新的乙句\n')
    const dirty = await editKbEntry(home, 'internal/mine', { edits: [FIND] }, demo)
    expect(dirty.ok && dirty.data.after.endsWith('丙句\n乙句\n')).toBe(true)
    const second = await commit()
    const [old, now] = await Promise.all([
      editKbEntry(home, 'internal/mine', { edits: [FIND] }, demo, { commit: first }),
      editKbEntry(home, 'internal/mine', { edits: [FIND] }, demo),
    ])
    expect(old.ok && [old.data.commit, old.data.after.endsWith('丙句\n乙句\n')]).toEqual([
      first,
      true,
    ])
    expect(now.ok && [now.data.commit, now.data.after.endsWith('丙句\n新的乙句\n')]).toEqual([
      second,
      true,
    ])
  })
})

describe('在文末补一段', () => {
  const HEAD = `type:   note
title: "带 # 号: 的标题"
summary: '单引号'
sources:
    - "docs/a.md"
    - 'task:t-0'
workspace:    ws/demo
verified_on: 2026-12-01
`
  const FILE = `---\n${HEAD}---\n甲\n`
  const header = {
    type: 'note',
    title: '带 # 号: 的标题',
    summary: '单引号',
    sources: ['docs/a.md', 'task:t-0'],
    workspace: 'ws/demo',
    verified_on: '2026-12-01',
  }
  const without = (yaml: string, ...keys: string[]) => {
    let skip = false
    return yaml
      .split('\n')
      .filter((l) => {
        if (/^\S/.test(l)) skip = keys.some((k) => l.startsWith(`${k}:`))
        return !skip
      })
      .join('\n')
  }

  test('只加没有的出处：别的行连引号和空格都不变，原来的几条留着原来的引号；正文前面空一行', () => {
    const out = text(
      appendToKb(
        FILE,
        header,
        { text: '\n乙\n\n', sources: ['task:t-0', 'task:t-1', 'task:t-1'] },
        MAX,
      ),
    ) as string
    const [, yaml = '', body] = /^---\n([\s\S]*?)---\n([\s\S]*)$/.exec(out) ?? []
    expect(body).toBe('甲\n\n乙\n')
    expect(without(yaml, 'sources')).toBe(without(HEAD, 'sources'))
    expect(
      /sources:\n([\s\S]*?)workspace/
        .exec(yaml)?.[1]
        ?.split('\n')
        .map((l) => l.trim()),
    ).toEqual(['- "docs/a.md"', "- 'task:t-0'", '- task:t-1', ''])
  })

  test('问法原来没有就加在最后，核实日期直接换；都不写或写的都已经有，头部一字不动', () => {
    const more = { text: '乙', aliases: ['问法'], verified_on: '2026-12-27' }
    expect(text(appendToKb(FILE, header, more, MAX))).toBe(
      `---\n${HEAD.replace('2026-12-01', '2026-12-27')}aliases:\n  - 问法\n---\n甲\n\n乙\n`,
    )
    for (const same of [{}, { sources: ['docs/a.md'], verified_on: '2026-12-01' }])
      expect(text(appendToKb(FILE, header, { text: '乙', ...same }, MAX))).toBe(`${FILE}\n乙\n`)
  })

  test('正文末尾：没有换行、已经空着一行、空正文；只有制表符的一行不算空行，全角空格是字', () => {
    const tail = (body: string) => text(appendToKb(body, null, { text: '乙\n丙' }, MAX))
    expect(tail('甲')).toBe('甲\n\n乙\n丙\n')
    expect(tail('甲\n\n')).toBe('甲\n\n乙\n丙\n')
    expect(tail('')).toBe('乙\n丙\n')
    expect(tail('甲\n\t\n')).toBe('甲\n\t\n\n乙\n丙\n')
    expect(text(appendToKb('甲\n', null, { text: '\u3000乙\u3000\n' }, MAX))).toBe(
      '甲\n\n\u3000乙\u3000\n',
    )
  })

  test('空白的 text、超过大小：不行；正好到上限可以', () => {
    expect(why(appendToKb('甲\n', null, { text: ' \n ' }, MAX))).toContain('不能是空白')
    expect(why(appendToKb('甲\n', null, { text: '乙' }, 8))).toContain('补完以后有 9 字节')
    expect(appendToKb('甲\n', null, { text: '乙' }, 9).ok).toBe(true)
  })

  test('头部的写法拆不开、换不回原文：不能用 append 改头部，只补正文的可以；表单照旧整个重排', () => {
    for (const yaml of [
      '{type:   note, title:  "甲", sources: [docs/a.md]}',
      'type: note\nsources: [docs/a.md]\ntitle: |+\n  甲\n',
    ]) {
      const file = `---\n${yaml}\n---\n甲\n`
      // 第二种在中间改出处换得回，往最后加一项才换不回。
      const inline = yaml.startsWith('{') ? [{ sources: ['b'] }] : []
      for (const more of [...inline, { aliases: ['乙'] }, { verified_on: '2026-12-27' }])
        expect(why(appendToKb(file, parse(yaml), { text: '乙', ...more }, MAX))).toContain(
          '由使用者来改',
        )
      expect(text(appendToKb(file, parse(yaml), { text: '乙' }, MAX))).toBe(`${file}\n乙\n`)
      expect(patchHeader(yaml, parse(yaml), { ...parse(yaml), aliases: ['乙'] })).toBe(null)
      expect(parse(rewriteHeader(yaml, parse(yaml), { ...parse(yaml), aliases: ['乙'] }))).toEqual({
        ...parse(yaml),
        aliases: ['乙'],
      })
    }
    const noted = 'title:   甲 # 一\nsources:\n  - a # 二\n# 三\nsummary:   乙\n# 末尾'
    const next = rewriteHeader(noted, parse(noted), { ...parse(noted), sources: ['a', 'b'] })
    expect(next).toBe('title:   甲 # 一\nsources:\n  - a # 二\n  - b\n# 三\nsummary:   乙\n# 末尾')
  })
})
