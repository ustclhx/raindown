import { afterAll, describe, expect, test } from 'bun:test'
import { rmSync } from 'node:fs'
import { join } from 'node:path'
import { git } from '../src/git.ts'
import type { KbReader } from '../src/kb/access.ts'
import { applyKbEdits, editKbEntry, headerComments } from '../src/write/edits.ts'
import { internalHeaderOf, skillHeaderOf, tempHome, writeKbFile, writeText } from './helpers.ts'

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
      ].flatMap((id) =>
        [FIND, ABSENT].map(async (e) => JSON.stringify(await editKbEntry(home, id, [e], demo))),
      ),
    )
    expect(new Set(got).size).toBe(1)
    expect(got[0]).toContain('not_found')
    const mine = await editKbEntry(home, 'skills/ours/steps.md', [FIND], demo)
    expect(mine.ok && mine.data.after).toBe('丙句\n')
  })

  test('原文里有隐藏内容：不看 find 就拒绝；本人照常；看得到取代目标的照常', async () => {
    const { home } = await setup()
    for (const id of ['internal/cites', 'internal/remark', 'internal/old']) {
      const [hit, miss] = await Promise.all(
        [FIND, ABSENT].map((e) => editKbEntry(home, id, [e], role(['ws/demo'], true))),
      )
      expect([id, JSON.stringify(hit)]).toEqual([id, JSON.stringify(miss)])
      expect(why(hit as never)).toContain('由使用者来改')
      expect((await editKbEntry(home, id, [FIND], { kind: 'user' })).ok).toBe(true)
    }
    expect((await editKbEntry(home, 'internal/older', [FIND], demo)).ok).toBe(true)
    // 取代目标换到看得到的范围就不算隐藏。
    expect(
      (await editKbEntry(home, 'internal/old', [FIND], role(['ws/demo', 'ws/other']))).ok,
    ).toBe(true)
  })

  test('全文与返回的提交号是同一个：按旧提交取就用旧原文，工作区没提交的改动不算', async () => {
    const { home, commit, first } = await setup()
    writeKbFile(home, 'internal/mine.md', internalHeaderOf('note', OWN), '甲句\n新的乙句\n')
    const dirty = await editKbEntry(home, 'internal/mine', [FIND], demo)
    expect(dirty.ok && dirty.data.after.endsWith('丙句\n乙句\n')).toBe(true)
    const second = await commit()
    const [old, now] = await Promise.all([
      editKbEntry(home, 'internal/mine', [FIND], demo, { commit: first }),
      editKbEntry(home, 'internal/mine', [FIND], demo),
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
