import { describe, expect, test } from 'bun:test'
import { existsSync, mkdirSync, readFileSync, symlinkSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { git } from '../src/git.ts'
import {
  appendCapture,
  appendJournal,
  renderEntry,
  transferResource,
  writeEntry,
} from '../src/write/api.ts'
import { commitWrite } from '../src/write/commit.ts'
import { isAiActor } from '../src/write/policy.ts'
import {
  commitCount,
  initTempHome,
  internalHeaderOf,
  normHeaderOf,
  skillHeaderOf,
  treeContents,
} from './helpers.ts'

/** 断言写入被拒绝，且 brain 内容与提交数都没有变化。 */
async function expectRejected(
  home: string,
  run: () => Promise<{ ok: boolean; error?: { code: string; message: string } }>,
  code: string,
  message?: string,
) {
  const brain = join(home, 'brain')
  const before = treeContents(brain)
  const commits = await commitCount(brain)
  const r = await run()
  expect(r.ok).toBe(false)
  expect(r.error?.code).toBe(code)
  if (message) expect(r.error?.message).toContain(message)
  expect(treeContents(brain)).toEqual(before)
  expect(await commitCount(brain)).toBe(commits)
}

const userWrite = async (
  home: string,
  id: string,
  frontmatter: Record<string, unknown>,
  body?: string,
) => {
  const r = await writeEntry(
    home,
    { id, frontmatter, ...(body === undefined ? {} : { body }) },
    { actor: 'user' },
  )
  if (!r.ok) throw new Error(`${r.error.code}: ${r.error.message}`)
  return r.data
}

describe('AI 写入边界（knowledge-access、knowledge-tiers"谁能写哪一级"）', () => {
  test('actor 不是 user 即视为 AI', () => {
    expect(isAiActor('user')).toBe(false)
    expect(isAiActor('codex')).toBe(true)
    expect(isAiActor('claude')).toBe(true)
  })

  test('AI 试图改决策：ai_forbidden_file，提示改为提知识差异', async () => {
    const home = await initTempHome()
    await expectRejected(
      home,
      () =>
        writeEntry(
          home,
          { id: 'internal/decisions/jp', frontmatter: internalHeaderOf('decision') },
          { actor: 'codex' },
        ),
      'ai_forbidden_file',
      '知识差异',
    )
  })

  test('AI 带出处写操作手册（plan）：ai_forbidden_file，log.md 没有新行', async () => {
    const home = await initTempHome()
    const log = readFileSync(join(home, 'brain', 'log.md'), 'utf8')
    await expectRejected(
      home,
      () =>
        writeEntry(
          home,
          { id: 'internal/rollback', frontmatter: internalHeaderOf('plan') },
          { actor: 'claude' },
        ),
      'ai_forbidden_file',
      '知识差异',
    )
    expect(readFileSync(join(home, 'brain', 'log.md'), 'utf8')).toBe(log)
  })

  test('未绑定的 agent 会话直接写技能、角色直接写规范：都是 ai_forbidden_file', async () => {
    const home = await initTempHome()
    await expectRejected(
      home,
      () =>
        commitWrite(
          home,
          {
            repo: 'brain',
            op: 'write',
            summary: 'x',
            files: [
              {
                op: 'create',
                path: 'skills/deploy/SKILL.md',
                content: renderEntry(skillHeaderOf('deploy')),
              },
            ],
          },
          { actor: 'claude' },
        ),
      'ai_forbidden_file',
    )
    await expectRejected(
      home,
      () =>
        writeEntry(
          home,
          { id: 'norms/commit-checks', frontmatter: normHeaderOf() },
          { actor: 'role:reviewer' },
        ),
      'ai_forbidden_file',
    )
  })

  test('AI 不能改写或删除已有的可信条目', async () => {
    const home = await initTempHome()
    await userWrite(home, 'internal/idea', internalHeaderOf('note'))
    await expectRejected(
      home,
      () =>
        writeEntry(
          home,
          { id: 'internal/idea', frontmatter: internalHeaderOf('note', { title: '改' }) },
          { actor: 'claude' },
        ),
      'ai_forbidden_file',
    )
    await expectRejected(
      home,
      () =>
        commitWrite(
          home,
          {
            repo: 'brain',
            op: 'remove',
            summary: '删除',
            files: [{ op: 'delete', path: 'internal/idea.md' }],
          },
          { actor: 'claude' },
        ),
      'ai_forbidden_file',
    )
  })

  test('本人可以写可信三级，提交作者与 log.md 记 write', async () => {
    const home = await initTempHome()
    const brain = join(home, 'brain')
    await userWrite(home, 'norms/commit-checks', normHeaderOf())
    await userWrite(home, 'internal/decisions/jp', internalHeaderOf('decision'))
    await userWrite(home, 'internal/idea', internalHeaderOf('note'))
    await userWrite(home, 'skills/deploy', skillHeaderOf('deploy'))
    expect(existsSync(join(brain, 'skills/deploy/SKILL.md'))).toBe(true)
    const head = (await git(brain, ['log', '-1', '--format=%an|%s'])).stdout.trim()
    expect(head).toBe('Raindown (user)|write(user): 新增 skills/deploy')
    const log = readFileSync(join(brain, 'log.md'), 'utf8').trimEnd().split('\n')
    expect(log.at(-1)).toMatch(/^\d{4}-\d{2}-\d{2} write user 新增 skills\/deploy$/)
  })

  test('非笔记缺出处、出处只有外部调研、正文链接外部调研：validation_failed，不回显字段值', async () => {
    const home = await initTempHome()
    const secretish = 'S3CRET-TITLE-VALUE'
    await expectRejected(
      home,
      () =>
        writeEntry(
          home,
          {
            id: 'internal/rollback',
            frontmatter: internalHeaderOf('plan', { sources: undefined, title: secretish }),
          },
          { actor: 'user' },
        ),
      'validation_failed',
    )
    const r = await writeEntry(
      home,
      {
        id: 'internal/rollback',
        frontmatter: internalHeaderOf('plan', { sources: undefined, title: secretish }),
      },
      { actor: 'user' },
    )
    const leaked = !r.ok && JSON.stringify(r.error).includes(secretish)
    expect(leaked).toBe(false)
    await expectRejected(
      home,
      () =>
        writeEntry(
          home,
          {
            id: 'internal/rollback',
            frontmatter: internalHeaderOf('plan', { sources: ['research/demo/r-0123456789ab'] }),
          },
          { actor: 'user' },
        ),
      'validation_failed',
    )
    await expectRejected(
      home,
      () =>
        writeEntry(
          home,
          {
            id: 'internal/rollback',
            frontmatter: internalHeaderOf('plan'),
            body: '见 [[research/demo/r-0123456789ab]]\n',
          },
          { actor: 'user' },
        ),
      'validation_failed',
    )
    // 正向对照：笔记可以不写出处。
    await userWrite(home, 'internal/idea', internalHeaderOf('note'))
  })

  test('普通写入口写 research/ 与旧格式路径：invalid_path（本人也一样）', async () => {
    const home = await initTempHome()
    await expectRejected(
      home,
      () =>
        writeEntry(
          home,
          { id: 'research/demo/r-0123456789ab', frontmatter: internalHeaderOf('note') },
          { actor: 'user' },
        ),
      'invalid_path',
      'raindown kb research add',
    )
    for (const id of ['resources/domains/example.com', 'Norms/x', 'internal/a/b/c']) {
      await expectRejected(
        home,
        () => writeEntry(home, { id, frontmatter: internalHeaderOf('note') }, { actor: 'user' }),
        'invalid_path',
      )
    }
  })

  test('改规范没加版本：validation_failed；加 1 后成功', async () => {
    const home = await initTempHome()
    await userWrite(home, 'norms/commit-checks', normHeaderOf({ version: 2 }))
    await expectRejected(
      home,
      () =>
        writeEntry(
          home,
          { id: 'norms/commit-checks', frontmatter: normHeaderOf({ version: 2 }), body: '改了\n' },
          { actor: 'user' },
        ),
      'validation_failed',
      'version 加 1',
    )
    await userWrite(home, 'norms/commit-checks', normHeaderOf({ version: 3 }), '改了\n')
  })

  test('直接写改了项目：validation_failed 提示 resource transfer；转移资源可以', async () => {
    const home = await initTempHome()
    await userWrite(home, 'internal/domains/example-com', internalHeaderOf('resource'))
    await expectRejected(
      home,
      () =>
        writeEntry(
          home,
          {
            id: 'internal/domains/example-com',
            frontmatter: internalHeaderOf('resource', { workspace: 'ws/product-res' }),
          },
          { actor: 'user' },
        ),
      'validation_failed',
      'raindown resource transfer',
    )
    const t = await transferResource(
      home,
      { resource: 'internal/domains/example-com', workspace: 'ws/product-res' },
      { actor: 'user' },
    )
    expect(t.ok).toBe(true)
    if (t.ok) {
      expect(t.data.previous_workspace).toBe('ws/xuanxue-saas')
      expect(t.data.workspace).toBe('ws/product-res')
    }
  })

  test('符号链接、大小写变体、嵌套仓库路径：写入被拒绝', async () => {
    const home = await initTempHome()
    const brain = join(home, 'brain')
    const outside = join(home, 'outside.md')
    writeFileSync(outside, 'x')
    mkdirSync(join(brain, 'internal'), { recursive: true })
    symlinkSync(outside, join(brain, 'internal', 'link.md'))
    await expectRejected(
      home,
      () =>
        writeEntry(
          home,
          { id: 'internal/link', frontmatter: internalHeaderOf('note') },
          { actor: 'user' },
        ),
      'invalid_path',
    )
    expect(readFileSync(outside, 'utf8')).toBe('x')
    mkdirSync(join(brain, 'internal', 'Sub'), { recursive: true })
    const caseInsensitive = existsSync(join(brain, 'internal', 'sub'))
    if (caseInsensitive) {
      await expectRejected(
        home,
        () =>
          writeEntry(
            home,
            { id: 'internal/sub/x', frontmatter: internalHeaderOf('note') },
            { actor: 'user' },
          ),
        'invalid_path',
      )
    }
    mkdirSync(join(brain, 'internal', 'nested', '.git'), { recursive: true })
    await expectRejected(
      home,
      () =>
        writeEntry(
          home,
          { id: 'internal/nested/x', frontmatter: internalHeaderOf('note') },
          { actor: 'user' },
        ),
      'invalid_path',
    )
  })

  test('任何人都不能直接改写 log.md 或 index.md', async () => {
    const home = await initTempHome()
    for (const actor of ['user', 'codex']) {
      await expectRejected(
        home,
        () =>
          commitWrite(
            home,
            {
              repo: 'brain',
              op: 'write',
              summary: 'x',
              files: [{ op: 'replace', path: 'log.md', content: '' }],
            },
            { actor },
          ),
        'log_append_only',
        '已有行不得修改',
      )
      await expectRejected(
        home,
        () =>
          commitWrite(
            home,
            {
              repo: 'brain',
              op: 'write',
              summary: 'x',
              files: [{ op: 'append', path: 'log.md', content: 'x' }],
            },
            { actor },
          ),
        'log_append_only',
      )
      await expectRejected(
        home,
        () =>
          commitWrite(
            home,
            {
              repo: 'brain',
              op: 'write',
              summary: 'x',
              files: [{ op: 'replace', path: 'index.md', content: '' }],
            },
            { actor },
          ),
        'index_generated',
      )
    }
  })

  test('任何人都不能修改或删除 raw 中已有的文件，只能新增', async () => {
    const home = await initTempHome()
    const c = await appendCapture(home, { text: '原始资料', source: 'cli' }, { actor: 'user' })
    if (!c.ok) throw new Error(c.error.message)
    const path = c.data.file.replace(/^raw\//, '')
    const raw = join(home, 'raw')
    const before = treeContents(raw)
    const rawCommits = await commitCount(raw)
    for (const actor of ['user', 'claude']) {
      for (const files of [
        [{ op: 'replace' as const, path, content: '改写' }],
        [{ op: 'append' as const, path, content: '追加' }],
        [{ op: 'delete' as const, path }],
        [{ op: 'create' as const, path, content: '覆盖' }],
      ]) {
        const r = await commitWrite(
          home,
          { repo: 'raw', op: 'capture', summary: 'x', files },
          { actor },
        )
        expect(r.ok).toBe(false)
        if (!r.ok) {
          expect(r.error.code).toBe(files[0]?.op === 'create' ? 'already_exists' : 'raw_immutable')
        }
      }
    }
    expect(treeContents(raw)).toEqual(before)
    expect(await commitCount(raw)).toBe(rawCommits)
  })

  test('AI 只能追加 journal，不能改写或删除', async () => {
    const home = await initTempHome()
    const j = await appendJournal(home, { text: '第一条' }, { actor: 'codex' })
    if (!j.ok) throw new Error(j.error.message)
    const path = j.data.file.replace(/^brain\//, '')
    await expectRejected(
      home,
      () =>
        commitWrite(
          home,
          {
            repo: 'brain',
            op: 'journal',
            summary: 'x',
            files: [{ op: 'replace', path, content: '' }],
          },
          { actor: 'codex' },
        ),
      'journal_append_only',
    )
    await expectRejected(
      home,
      () =>
        commitWrite(
          home,
          { repo: 'brain', op: 'journal', summary: 'x', files: [{ op: 'delete', path }] },
          { actor: 'codex' },
        ),
      'journal_append_only',
    )
  })

  test('AI 不能修改 brain/AGENTS.md', async () => {
    const home = await initTempHome()
    await expectRejected(
      home,
      () =>
        commitWrite(
          home,
          {
            repo: 'brain',
            op: 'sync',
            summary: 'x',
            files: [{ op: 'replace', path: 'AGENTS.md', content: 'x' }],
          },
          { actor: 'claude' },
        ),
      'ai_forbidden_file',
    )
  })

  test('路径不能越界、不能写隐藏文件，条目不能追加', async () => {
    const home = await initTempHome()
    for (const path of [
      '../config/x.md',
      '/etc/x.md',
      '.gitleaks.toml',
      'a/.git/x.md',
      'a//b.md',
    ]) {
      await expectRejected(
        home,
        () =>
          commitWrite(
            home,
            {
              repo: 'brain',
              op: 'write',
              summary: 'x',
              files: [{ op: 'create', path, content: 'x' }],
            },
            { actor: 'user' },
          ),
        'invalid_path',
      )
    }
    await expectRejected(
      home,
      () =>
        commitWrite(
          home,
          {
            repo: 'brain',
            op: 'write',
            summary: 'x',
            files: [
              {
                op: 'append',
                path: 'internal/a.md',
                content: renderEntry(internalHeaderOf('note')),
              },
            ],
          },
          { actor: 'user' },
        ),
      'invalid_op',
    )
    expect(existsSync(join(home, 'config', 'x.md'))).toBe(false)
  })
})
