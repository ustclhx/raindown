import { afterAll, describe, expect, test } from 'bun:test'
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { git } from '../src/git.ts'
import type { SkillHeader } from '../src/kb/schema.ts'
import {
  packSkills,
  pinSkill,
  readSkillPin,
  SKILLS_HINT,
  type SkillPin,
  skillFileReadable,
  skillFolderValid,
  skillsSectionBytes,
  skillVersionOf,
} from '../src/kb/skills.ts'
import { graphemes } from '../src/kb/text.ts'

const ENV = {
  ...process.env,
  GIT_CONFIG_GLOBAL: '/dev/null',
  GIT_CONFIG_NOSYSTEM: '1',
  GIT_AUTHOR_NAME: 't',
  GIT_AUTHOR_EMAIL: 't@localhost',
  GIT_COMMITTER_NAME: 't',
  GIT_COMMITTER_EMAIL: 't@localhost',
}
const opts = { env: ENV }
const roots: string[] = []
afterAll(() => {
  for (const r of roots) rmSync(r, { recursive: true, force: true })
})
const put = (dir: string, path: string, content: string) => {
  mkdirSync(dirname(join(dir, path)), { recursive: true })
  writeFileSync(join(dir, path), content)
}
async function commitAll(dir: string): Promise<string> {
  await git(dir, ['add', '-A'], opts)
  await git(dir, ['-c', 'commit.gpgsign=false', 'commit', '-q', '-m', 'x'], opts)
  return (await git(dir, ['rev-parse', 'HEAD'], opts)).stdout.trim()
}

const header = (over: Partial<SkillHeader> = {}): SkillHeader => ({
  name: 'hello',
  description: '打招呼',
  ...over,
})
const longId = (i: number) => `skills/${'a'.repeat(63)}${i}`

describe('固定记录与版本', () => {
  test('版本：合法的 metadata.version，没写或不合法为 null', () => {
    expect(skillVersionOf(header({ metadata: { version: '3' } }))).toBe('3')
    expect(skillVersionOf(header())).toBeNull()
    expect(skillVersionOf(header({ metadata: { version: '9007199254740992' } }))).toBeNull()
    expect(skillVersionOf(header({ metadata: { version: '0' } }))).toBeNull()
  })
  test('描述短副本不超过 200 字节，不切坏字形', () => {
    const desc = `${'é'.repeat(30)}${'👩🏽‍💻'.repeat(30)}`
    const pin = pinSkill(header({ description: desc }), 't'.repeat(40))
    expect(Buffer.byteLength(pin.description)).toBeLessThanOrEqual(200)
    expect(desc.startsWith(pin.description)).toBe(true)
    const units = graphemes(desc)
    expect(units.slice(0, graphemes(pin.description).length).join('')).toBe(pin.description)
  })
})

describe('技能根', () => {
  test('删掉入口、留下附件：技能无效，附件不可读', () => {
    expect(skillFolderValid('skills/x', ['skills/x/SKILL.md', 'skills/x/a.sh'], true)).toBe(true)
    expect(skillFolderValid('skills/x', ['skills/x/a.sh'], true)).toBe(false)
    expect(skillFolderValid('skills/x', ['skills/x/SKILL.md'], false)).toBe(false)
    const many = ['skills/x/SKILL.md', ...Array.from({ length: 50 }, (_, i) => `skills/x/f${i}`)]
    expect(skillFolderValid('skills/x', many, true)).toBe(false)
    expect(skillFolderValid('skills/x', many.slice(0, 50), true)).toBe(true)
    expect(skillFileReadable('skills/x/a.sh', new Set(['skills/x']))).toBe(true)
    expect(skillFileReadable('skills/orphan/notes.md', new Set(['skills/x']))).toBe(false)
    expect(skillFileReadable('skills/x/.env', new Set(['skills/x']))).toBe(false)
    expect(skillFileReadable('norms/x.md', new Set(['skills/x']))).toBe(false)
  })
})

describe('技能节 512 字节', () => {
  const pins = (version: string | null, description = ''): SkillPin[] =>
    [0, 1, 2].map((i) => ({ id: longId(i), tree: 't'.repeat(40), version, description }))
  test('三个最长标识、三份最大合法显示版本、提示、空描述、omitted 0 合计 503 字节；无版本 461', () => {
    const full = packSkills(pins('9007199254740991'))
    expect(skillsSectionBytes(full)).toBe(503)
    expect(full).toEqual({
      hint: SKILLS_HINT,
      items: [0, 1, 2].map((i) => ({
        id: longId(i),
        version: '9007199254740991',
        description: '',
      })),
      omitted: 0,
    })
    expect(skillsSectionBytes(packSkills(pins(null)))).toBe(461)
  })
  test('描述按余量截短，名字与版本必送，不切坏字形', () => {
    const desc = `引号"与换行\n${'👩🏽‍💻é'.repeat(80)}`
    const s = packSkills(pins('12', desc))
    expect(skillsSectionBytes(s)).toBeLessThanOrEqual(512)
    expect(s.items.map((i) => i.id)).toEqual([longId(0), longId(1), longId(2)])
    expect(s.items.every((i) => i.version === '12' && desc.startsWith(i.description))).toBe(true)
    for (const i of s.items) {
      expect(graphemes(desc).slice(0, graphemes(i.description).length).join('')).toBe(i.description)
    }
    expect(s.items.some((i) => i.description.length > 0)).toBe(true)
  })
  test('一个短技能：描述完整放进去', () => {
    const s = packSkills([{ id: 'skills/hello', tree: 'x', version: null, description: '打招呼' }])
    expect(s.items).toEqual([{ id: 'skills/hello', version: null, description: '打招呼' }])
  })
})

describe('按提交读固定记录（经 git-read）', () => {
  test('只改附件时树编号变、metadata.version 不变；入口不合法或超长版本按不存在', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'raindown-kb-skill-'))
    roots.push(dir)
    await git(dir, ['init', '-q', '-b', 'main'], opts)
    put(
      dir,
      'skills/hello/SKILL.md',
      '---\nname: hello\ndescription: 打招呼\nmetadata:\n  version: "2"\n---\n',
    )
    put(dir, 'skills/hello/scripts/run.sh', 'echo 1\n')
    put(
      dir,
      'skills/bad/SKILL.md',
      '---\nname: bad\ndescription: x\nmetadata:\n  version: "99999999999999999"\n---\n',
    )
    put(dir, 'skills/noversion/SKILL.md', '---\nname: noversion\ndescription: x\n---\n')
    put(dir, 'skills/orphan/notes.md', 'x\n')
    const c1 = await commitAll(dir)
    const p1 = await readSkillPin(dir, c1, 'hello', opts)
    expect(p1.ok && p1.data).toMatchObject({
      id: 'skills/hello',
      version: '2',
      description: '打招呼',
    })
    put(dir, 'skills/hello/scripts/run.sh', 'echo 2\n')
    const c2 = await commitAll(dir)
    const p2 = await readSkillPin(dir, c2, 'hello', opts)
    expect(p1.ok && p2.ok && p1.data.tree !== p2.data.tree).toBe(true)
    expect(p2.ok && p2.data.version).toBe('2')
    const tree = (await git(dir, ['rev-parse', `${c2}:skills/hello`], opts)).stdout.trim()
    expect(p2.ok && p2.data.tree).toBe(tree)
    const none = await readSkillPin(dir, c2, 'noversion', opts)
    expect(none.ok && none.data.version).toBeNull()
    for (const name of ['bad', 'orphan', 'nope', 'Hello', '../x']) {
      const r = await readSkillPin(dir, c2, name, opts)
      expect(!r.ok && r.error.code).toBe('not_found')
    }
  })
})
