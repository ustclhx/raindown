import { expect, test } from 'bun:test'
import { mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import {
  getEntry,
  initRaindownHome,
  type KbReader,
  loadSyncTargets,
  queryIndex,
  type Result,
  renderIndex,
  renderManagedBlock,
  scanHomeBrain,
  searchIndex,
  writeEntry,
} from '../src/index.ts'
import { wsBriefOp } from '../src/ops/workspace.ts'

function value<T>(r: Result<T>) {
  if (!r.ok) throw Error(r.error.code)
  return r.data
}

test('检索、字段查询、按编号读取、简报、受管区块和索引共享同一份可信清单', async () => {
  const home = mkdtempSync(join(tmpdir(), 'kb-independent-'))
  const put = (path: string, text: string) => {
    const f = join(home, path)
    mkdirSync(dirname(f), { recursive: true })
    writeFileSync(f, text)
  }
  try {
    value(await initRaindownHome(home))
    put(
      'config/workspaces/red.yaml',
      'id: red\nname: 红\nkind: product\ndescription: 测试\nrepos: [/tmp/red]\n',
    )
    const note = '---\ntype: note\ntitle: 自建条目\nsummary: 测试\nworkspace: ws/red\n---\nneedle\n'
    put('brain/internal/a.md', note)
    put('brain/internal/b.md', note)
    put('brain/internal/c.md', note.replace('ws/red', 'ws/blue'))
    const who: KbReader = {
      kind: 'role',
      principal: { id: 'aa', workspaces: ['ws/red', 'ws/global'], reads_external: false, can: [] },
    }
    async function outputs() {
      const scan = value(await scanHomeBrain(home))
      const target = value(await loadSyncTargets(home))
      if (!target[0]) throw Error('缺少测试项目')
      const search = value(await searchIndex(home, { query: 'needle', limit: 1 }, who))
      expect(search.results).toHaveLength(1)
      const query = value(await queryIndex(home, ['type=note'], who))
      expect(query.results.map((e) => e.id)).toEqual(['internal/a', 'internal/b'])
      const brief = value(
        await wsBriefOp.run({ workspace: 'ws/red' }, { home, actor: 'user', via: 'cli' }),
      )
      return JSON.stringify([
        search,
        query,
        brief,
        renderIndex(scan.entries),
        renderManagedBlock(target[0].input),
        value(await getEntry(home, 'internal/a', who)),
        await getEntry(home, 'research/red/r-123456789abc', who),
      ])
    }
    const before = await outputs()
    put(
      'brain/research/red/r-123456789abc.md',
      '---\ntitle: 外部\nsummary: 记录\nworkspace: ws/red\nsources: [https://example.org]\nwritten_by: user\nwritten_at: 2026-01-01T00:00:00Z\nexpires_on: 2026-03-01\n---\nneedle',
    )
    put('brain/research/blue/r-123456789abc.md', '---\nbad: [')
    symlinkSync(
      join(home, 'brain/internal/a.md'),
      join(home, 'brain/research/red/r-222222222222.md'),
    )
    expect(await outputs()).toBe(before)
    put('brain/skills/clean/SKILL.md', '---\nname: clean\ndescription: 使用说明\n---\n内容')
    for (let i = 0; i < 49; i++) put(`brain/skills/clean/a${i}`, '正文')
    expect((await getEntry(home, 'skills/clean/a0', who)).ok).toBe(true)
    put('brain/skills/clean/extra', '超出数量')
    expect(value(await scanHomeBrain(home)).invalid.map((e) => e.id)).toContain('skills/clean')
    for (const id of ['skills/clean', 'skills/clean/a0'])
      expect((await getEntry(home, id, who)).ok).toBe(false)
    put('brain/internal/Mixed.md', note)
    expect((await getEntry(home, 'internal/mixed', who)).ok).toBe(false)
    expect(
      await writeEntry(
        home,
        { id: 'internal/a', content: note },
        { actor: 'codex', expectedBaseHash: null },
      ),
    ).toMatchObject({ ok: false, error: { code: 'ai_forbidden_file' } })
    rmSync(join(home, 'brain/log.md'), { force: true })
    symlinkSync(join(home, 'brain/internal/a.md'), join(home, 'brain/log.md'))
    expect(
      await writeEntry(home, { id: 'internal/d', content: note }, { actor: 'user' }),
    ).toMatchObject({ ok: false, error: { code: 'invalid_path' } })
  } finally {
    rmSync(home, { recursive: true, force: true })
  }
}, 15000)
