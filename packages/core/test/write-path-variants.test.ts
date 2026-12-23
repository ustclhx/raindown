import { afterEach, expect, test } from 'bun:test'
import { rmSync } from 'node:fs'
import { join } from 'node:path'
import { writeEntry } from '../src/write/api.ts'
import { commitWrite } from '../src/write/commit.ts'
import { initTempHome, snapshot } from './helpers.ts'

const homes: string[] = []
afterEach(() => {
  for (const h of homes.splice(0)) rmSync(join(h, '..'), { recursive: true, force: true })
})

// macOS 的文件系统不分大小写：LOG.md 与 log.md 是同一个文件，变体放行就等于绕过保护。
test('保留文件与保留目录的大小写变体、不认识的目录：两个写入口都拒绝，本人也一样，磁盘不变', async () => {
  const home = await initTempHome('raindown-variants-')
  homes.push(home)
  const before = snapshot(join(home, 'brain'))
  const frontmatter = { type: 'note', title: 'x', summary: 'y' }
  for (const id of [
    'Journal/x',
    'JOURNAL/x',
    'ſkills/x',
    'briefs/x',
    'Briefs/x',
    'BRIEFS/x',
    'briefſ/x',
  ]) {
    for (const actor of ['user', 'claude']) {
      const r = await writeEntry(home, { id, frontmatter }, { actor })
      expect([id, actor, r.ok ? 'ok' : r.error.code]).toEqual([id, actor, 'invalid_path'])
    }
  }
  for (const path of [
    'LOG.md',
    'Index.md',
    'agents.md',
    'Journal/2026-12-01.md',
    'briefs/demo.md',
    'Briefs/product-res.md',
  ]) {
    const r = await commitWrite(
      home,
      {
        repo: 'brain',
        op: 'write',
        summary: '变体',
        files: [{ op: 'create', path, content: 'x\n' }],
      },
      { actor: 'user' },
    )
    expect([path, r.ok ? 'ok' : r.error.code]).toEqual([path, 'invalid_path'])
  }
  expect(snapshot(join(home, 'brain'))).toEqual(before)
})
