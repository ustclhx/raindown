import { describe, expect, test } from 'bun:test'
import {
  classifyBrainPath,
  classifyEntryId,
  entryIdToPath,
  fsNodeAllowed,
  isCanonicalDir,
  isResearchId,
  newResearchPath,
  pathToEntryId,
  skillRootOf,
  treeEntryAllowed,
} from '../src/kb/paths.ts'

const kind = (p: unknown) => classifyBrainPath(p).kind

describe('四级各一个文件（knowledge-tiers"级由所在目录决定"）', () => {
  test('标识与级', () => {
    expect(classifyBrainPath('norms/commit-checks.md')).toEqual({
      kind: 'norm',
      id: 'norms/commit-checks',
      name: 'commit-checks',
    })
    expect(classifyBrainPath('internal/demo-plan.md')).toEqual({
      kind: 'internal',
      id: 'internal/demo-plan',
    })
    expect(classifyBrainPath('internal/decisions/2026-12-01-x.md')).toEqual({
      kind: 'internal',
      id: 'internal/decisions/2026-12-01-x',
    })
    expect(classifyBrainPath('skills/deploy/SKILL.md')).toEqual({
      kind: 'skill',
      id: 'skills/deploy',
      skill: 'deploy',
    })
    expect(classifyBrainPath('research/demo/r-0123456789ab.md')).toEqual({
      kind: 'research',
      id: 'research/demo/r-0123456789ab',
      workspace: 'ws/demo',
      rid: 'r-0123456789ab',
    })
    expect(classifyBrainPath('research/global/r-0123456789ab.md')).toMatchObject({
      workspace: 'ws/global',
    })
  })

  test('技能附件保留扩展名（含 .md），往返不改名', () => {
    for (const p of [
      'skills/hello/scripts/run.sh',
      'skills/hello/readme.md',
      'skills/hello/a/b_c.d-e.txt',
    ]) {
      const c = classifyBrainPath(p)
      expect(c).toMatchObject({ kind: 'skill_file', id: p, skill: 'hello', root: 'skills/hello' })
      expect(pathToEntryId(p)).toBe(p)
      expect(entryIdToPath(p)).toBe(p)
    }
  })

  test('保留名与保留目录', () => {
    for (const p of ['AGENTS.md', 'index.md', 'log.md', 'journal/2026-12-01.md', 'briefs/x.md']) {
      expect(kind(p)).toBe('reserved')
    }
  })

  test('名字不合规的三例（spec 场景）都是 legacy', () => {
    for (const p of [
      'norms/Commit_Checks.md',
      'internal/a/b/c.md',
      'skills/hello/.gitattributes',
    ]) {
      expect(kind(p)).toBe('legacy')
    }
  })
})

describe('只认规范形式（knowledge-tiers"只认规范形式，不跟随链接"的全部变体）', () => {
  const illegal: [string, unknown][] = [
    ['顶层目录大小写', 'Norms/x.md'],
    ['名字大小写', 'norms/X.md'],
    ['扩展名大小写', 'norms/x.MD'],
    ['入口大小写变体', 'skills/x/skill.md'],
    ['入口大小写变体 2', 'skills/x/Skill.md'],
    ['附件大写', 'skills/x/Readme.md'],
    ['技能文件夹大写', 'skills/Deploy/SKILL.md'],
    ['保留名大小写 AGENTS', 'agents.md'],
    ['保留名大小写 index', 'INDEX.md'],
    ['保留目录大小写', 'Journal/2026-12-01.md'],
    ['全角字母（兼容字符变体）', 'norms/ｘ.md'],
    ['连字 ﬁ（兼容字符变体）', 'norms/ﬁle.md'],
    ['组合字符', 'norms/e\u0301.md'],
    ['已组合的重音字母', 'norms/é.md'],
    ['. 段', 'norms/./x.md'],
    ['.. 段', 'norms/../x.md'],
    ['.. 跳出', '../raw/x.md'],
    ['绝对路径', '/norms/x.md'],
    ['重复斜杠', 'norms//x.md'],
    ['尾斜杠', 'norms/x.md/'],
    ['反斜杠', 'norms\\x.md'],
    ['非 .md 扩展名', 'norms/x.txt'],
    ['没有扩展名', 'norms/x'],
    ['点开头的附件', 'skills/x/.env'],
    ['点开头的附件目录', 'skills/x/.git/config'],
    ['点开头的附件 .gitattributes', 'skills/x/sub/.gitattributes'],
    ['名字以连字符开头', 'norms/-x.md'],
    ['名字含下划线', 'norms/a_b.md'],
    ['名字超过 64', `norms/${'a'.repeat(65)}.md`],
    ['内部知识三层', 'internal/a/b/c.md'],
    ['规范两层', 'norms/a/b.md'],
    ['技能目录直接放文件', 'skills/x.md'],
    ['外部调研标识大写', 'research/demo/r-0123456789AB.md'],
    ['外部调研标识 11 位', 'research/demo/r-0123456789a.md'],
    ['外部调研多一层', 'research/demo/x/r-0123456789ab.md'],
    ['外部调研项目带 ws/', 'research/ws/demo/r-0123456789ab.md'],
    ['空格', 'norms/a b.md'],
    ['控制字符', 'norms/a\u0000.md'],
    ['换行', 'norms/a\n.md'],
    ['空串', ''],
    ['根上其他 .md', 'resources/x.md'],
    ['根上其他文件', 'notes.md'],
    ['超过 200 字符的附件', `skills/x/${'a'.repeat(200)}.sh`],
  ]
  for (const [name, p] of illegal) {
    test(name, () => {
      expect(kind(p)).toBe('legacy')
      expect(pathToEntryId(p)).toBeNull()
    })
  }

  test('附件标识恰好 200 字符可以，201 不行', () => {
    const base = 'skills/x/'
    const ok = `${base}${'a'.repeat(200 - base.length)}`
    const over = `${base}${'a'.repeat(201 - base.length)}`
    expect(ok.length).toBe(200)
    expect(kind(ok)).toBe('skill_file')
    expect(kind(over)).toBe('legacy')
  })

  test('对任意输入不抛错', () => {
    const weird: unknown[] = [
      null,
      undefined,
      1,
      {},
      [],
      'x'.repeat(100_000),
      '\uD800',
      '/',
      '..',
      '.',
    ]
    for (let i = 0; i < 2000; i++) {
      weird.push(
        String.fromCharCode(
          ...Array.from({ length: (i % 40) + 1 }, (_, k) => (i * 31 + k * 7) % 0x3000),
        ),
      )
    }
    for (const w of weird) {
      expect(() => classifyBrainPath(w)).not.toThrow()
      expect(() => entryIdToPath(w)).not.toThrow()
      expect(() => isCanonicalDir(w)).not.toThrow()
      expect(() => skillRootOf(w)).not.toThrow()
    }
  })
})

describe('真实类型：不跟随链接、不认嵌套仓库', () => {
  test('工作区', () => {
    expect(fsNodeAllowed('file')).toBe(true)
    expect(fsNodeAllowed('directory')).toBe(true)
    expect(fsNodeAllowed('symlink')).toBe(false)
    expect(fsNodeAllowed('other')).toBe(false)
    expect(fsNodeAllowed('directory', true)).toBe(false)
  })
  test('git 树', () => {
    expect(treeEntryAllowed('100644', 'blob')).toBe(true)
    expect(treeEntryAllowed('100755', 'blob')).toBe(true)
    expect(treeEntryAllowed('040000', 'tree')).toBe(true)
    expect(treeEntryAllowed('120000', 'blob')).toBe(false)
    expect(treeEntryAllowed('160000', 'commit')).toBe(false)
  })
})

describe('条目标识与路径互转', () => {
  test('往返', () => {
    for (const id of [
      'norms/commit-checks',
      'internal/demo-plan',
      'internal/sub/x',
      'skills/deploy',
      'skills/deploy/scripts/run.sh',
      'research/demo/r-0123456789ab',
    ]) {
      const path = entryIdToPath(id)
      expect(path).not.toBeNull()
      expect(pathToEntryId(path)).toBe(id)
    }
    expect(entryIdToPath('skills/deploy')).toBe('skills/deploy/SKILL.md')
  })
  test('不是规范形式的标识', () => {
    for (const id of [
      'norms/x.md',
      'skills/deploy/SKILL.md',
      'Norms/x',
      'norms/x/',
      'index',
      'journal/x',
      'raw/x',
    ]) {
      expect(entryIdToPath(id)).toBeNull()
      expect(classifyEntryId(id)).toBeNull()
    }
  })
  test('外部调研标识与技能根', () => {
    expect(isResearchId('research/demo/r-0123456789ab')).toBe(true)
    expect(isResearchId('internal/x')).toBe(false)
    expect(isResearchId('用户确认（2026-12-01）')).toBe(false)
    expect(skillRootOf('skills/hello/scripts/run.sh')).toBe('skills/hello')
    expect(skillRootOf('skills/hello')).toBe('skills/hello')
    expect(skillRootOf('skills/hello/SKILL.md')).toBe('skills/hello')
    expect(skillRootOf('norms/x')).toBeNull()
  })
  test('可列出的目录', () => {
    for (const d of [
      '',
      'norms',
      'skills',
      'skills/hello',
      'skills/hello/scripts',
      'internal/sub',
      'research/demo',
    ]) {
      expect(isCanonicalDir(d)).toBe(true)
    }
    for (const d of [
      'Norms',
      'norms/',
      'journal',
      'skills/Hello',
      'skills/x/.git',
      'research/Demo',
      'internal/a/b',
    ]) {
      expect(isCanonicalDir(d)).toBe(false)
    }
  })
})

describe('外部调研路径生成', () => {
  test('生成的路径再判定得到 research，撞了就重生成', () => {
    const seq = ['0123456789ab', 'aaaaaaaaaaaa']
    const r = newResearchPath(
      'ws/demo',
      (id) => id === 'research/demo/r-0123456789ab',
      () => seq.shift() as string,
    )
    expect(r.ok).toBe(true)
    if (!r.ok) return
    expect(r.data.id).toBe('research/demo/r-aaaaaaaaaaaa')
    expect(classifyBrainPath(r.data.path)).toMatchObject({
      kind: 'research',
      id: r.data.id,
      workspace: 'ws/demo',
    })
  })
  test('缺省随机源', () => {
    const r = newResearchPath('ws/global', () => false)
    expect(r.ok && classifyBrainPath(r.data.path).kind).toBe('research')
  })
  test('项目写法不对、随机源坏了', () => {
    const bad = newResearchPath('demo', () => false)
    expect(!bad.ok && bad.error.code).toBe('unknown_workspace')
    expect(() =>
      newResearchPath(
        'ws/demo',
        () => false,
        () => 'XYZ',
      ),
    ).toThrow()
    expect(() =>
      newResearchPath(
        'ws/demo',
        () => true,
        () => '0123456789ab',
      ),
    ).toThrow()
  })
})

test('附件每段不以点结尾，入口大小写变体也不能当目录', () => {
  for (const path of ['skills/x/a.', 'skills/x/a./b', 'skills/x/skill.md/a']) {
    expect(kind(path)).toBe('legacy')
    expect(isCanonicalDir(path)).toBe(false)
    expect(entryIdToPath(path)).toBeNull()
  }
})
