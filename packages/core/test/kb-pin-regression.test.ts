import { expect, test } from 'bun:test'
import { existsSync, mkdirSync, mkdtempSync, renameSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import {
  deliverableSpec,
  getPinnedEntry,
  git,
  knowledgeSnapshots,
  publicTaskKnowledge,
  raindownPaths,
  taskKnowledgeOf,
} from '../src/index.ts'

test('同名附件按各自的旧树读取，坏附件只影响所属技能', async () => {
  const home = mkdtempSync(join(tmpdir(), 'rk5-pins-'))
  try {
    const brain = raindownPaths(home).brain
    mkdirSync(brain, { recursive: true })
    const run = async (...args: string[]) =>
      expect(
        (
          await git(brain, [
            '-c',
            'user.name=test',
            '-c',
            'user.email=t@example.invalid',
            '-c',
            'commit.gpgsign=false',
            ...args,
          ])
        ).code,
      ).toBe(0)
    await run('init', '-q')
    for (const name of ['amber', 'blue', 'broken']) {
      const dir = join(brain, 'skills', name)
      mkdirSync(join(dir, 'nested'), { recursive: true })
      writeFileSync(join(dir, 'SKILL.md'), `---\nname: ${name}\ndescription: 颜色\n---\n检查颜色\n`)
      writeFileSync(
        join(dir, 'nested', 'read.txt'),
        name === 'broken' ? 'bad\0text' : `${name}-original`,
      )
    }
    const marker = join(home, 'ran')
    writeFileSync(join(brain, 'skills', 'blue', 'check.sh'), `#!/bin/sh\n: > "${marker}"\n`, {
      mode: 0o755,
    })
    await run('add', '.')
    await run('commit', '-qm', 'first')
    const snap = await knowledgeSnapshots(brain).take()
    if (snap.state !== 'ok') throw new Error('合法仓库必须可读')
    const pins = ['amber', 'blue'].map((name) => {
      const pin = snap.skills.get(name)?.pin
      if (!pin) throw new Error('合法技能未固定')
      return pin
    })
    renameSync(join(brain, 'skills', 'blue'), join(brain, 'skills', 'sky'))
    writeFileSync(join(brain, 'skills', 'sky', 'nested', 'read.txt'), 'new')
    await run('add', '-A')
    await run('commit', '-qm', 'rename')
    const read = (id: string) =>
      getPinnedEntry(
        home,
        pins.map(({ tree, ...p }) => ({ ...p, content: tree })),
        id,
        { kind: 'user' },
      )
    const script = await read('skills/blue/check.sh')
    expect(script.ok && 'body' in script.data && script.data.body.includes(marker)).toBe(true)
    expect(existsSync(marker)).toBe(false)
    const got = await read('skills/blue/nested/read.txt')
    expect(got.ok && JSON.stringify(got.data).includes('blue-original')).toBe(true)
    for (const id of [
      'skills/Blue/nested/read.txt',
      'skills/blue/nested%2Fread.txt',
      'skills/blue//nested/read.txt',
      'skills/sky/nested/read.txt',
      `skills/blue/${'a'.repeat(201)}`,
    ]) {
      const r = await read(id)
      expect(!r.ok && r.error.code).toBe('not_found')
    }
    expect(snap.skills.get('broken')?.pin === null).toBe(true)
  } finally {
    rmSync(home, { recursive: true, force: true })
  }
})

test('不可见技能与不存在的技能给角色同样的公开副本和建单错误', () => {
  const spec = deliverableSpec.parse({
    title: '检查',
    fields: [{ name: 'note', label: '说明', type: 'text', help: '原因' }],
    checks: [{ checker: 'required_fields', params: { fields: ['note'] } }],
  })
  const run = (hidden: boolean) => {
    const name = 'amber'
    const skills = new Map()
    if (hidden)
      skills.set(name, {
        name,
        workspace: 'ws/else',
        run: null,
        pin: { id: 'skills/amber', tree: 'e'.repeat(40), description: '另一项目', version: null },
      })
    const snap = {
      state: 'ok' as const,
      commit: (hidden ? 'a' : 'b').repeat(40),
      norms: [],
      norms_broken: [],
      skills,
      notes: new Map(),
    }
    const input = {
      workspace: 'ws/demo',
      creator: { kind: 'role' as const, workspaces: ['ws/demo'] },
      today: '2026-12-23',
      deliverable: { name: 'general', spec },
      policyActions: new Set<string>(),
    }
    const plain = taskKnowledgeOf(snap, input)
    const named = taskKnowledgeOf(snap, { ...input, skills: [name] })
    if (!plain.ok || named.ok) throw new Error('普通建单应成功、指定不可见技能应失败')
    return JSON.stringify([publicTaskKnowledge(plain.data, () => true), named.error])
  }
  expect(run(true)).toBe(run(false))
})
