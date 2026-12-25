import { afterEach, describe, expect, test } from 'bun:test'
import { mkdirSync, rmSync, writeFileSync } from 'node:fs'
import { join, resolve } from 'node:path'
import {
  BOT_SYNC_FAILURES,
  type BotList,
  botCheckAnswersOp,
  fail,
  listSource,
  ok,
  operations,
  PRINCIPAL_CAPABILITIES,
  raindownPaths,
} from '@raindown/core'
import { type RunningHub, runHub } from '@raindown/hub'
import { answersConfig } from '../../core/test/bot-progress-helpers.ts'
import {
  BODY_MARK,
  demoBot,
  type FakeBots,
  fakeBots,
  unchanged,
  V1,
  V2,
} from '../../hub/test/bot-archive-fixtures.ts'
import {
  roleRecord,
  roleSecret,
  writePrincipal,
  writeRegistry,
} from '../../hub/test/roles-fixtures.ts'
import { connect, initTempHome, roleSessionToolList } from '../../mcp/test/helpers.ts'
import { commands } from '../src/commands/index.ts'
import { runCli } from '../src/run.ts'
import { useIsolatedEnv } from './isolated-env.ts'

/** `raindown bot …`（add-bot-archive 1.7）：真实中枢（随机端口）、内存里的存档；看给人看的输出和谁能用。 */

useIsolatedEnv({ home: true })
let hub: RunningHub | undefined
const homes: string[] = []
afterEach(async () => {
  await hub?.stop()
  hub = undefined
  for (const h of homes.splice(0)) rmSync(join(h, '..'), { recursive: true, force: true })
})

async function setup(archive: FakeBots) {
  const home = await initTempHome('raindown-bot-cli-')
  homes.push(home)
  writePrincipal(home, 'helper', { workspaces: ['ws/product-res'] })
  writeRegistry(home, [roleRecord(1, 'helper', 'human')])
  process.env.RAINDOWN_HOME = home
  const started = await runHub({
    home,
    port: 0,
    logger: { info() {}, warn() {} },
    secrets: { watch: false },
    inbox: { watch: false, channels: [] },
    botArchive: archive,
  })
  if (!started.ok) throw new Error(started.error.code)
  hub = started.data
  writeFileSync(raindownPaths(home).hubConfig, `port: ${hub.port}\n`)
  return home
}
const cli = async (...argv: string[]) => {
  const r = await runCli(['bot', ...argv], commands)
  return { code: r.exitCode, text: r.stdout, error: r.stderr }
}

const LISTS_YAML = `lists:
  - title: 日程
    command: [/usr/bin/true]
    items: ''
    fields:
      名字: name
`
const LISTS = [{ title: '日程', command: ['/usr/bin/true'], items: '', fields: { 名字: 'name' } }]

describe('raindown bot', () => {
  test('清单给人看：查看带内容和没读到的原因，历史、差异写明变了哪几项，恢复时列出要自己改的', async () => {
    const archive = fakeBots(demoBot('demo-bot', { lists: LISTS }))
    await setup(archive)
    const source = listSource(LISTS[0] as BotList)
    const old = { 名字: '早上好', 时间: '08:00' }
    archive.lists = {
      stored: [
        {
          title: '日程',
          source,
          items: Array.from({ length: 21 }, (_, i) => ({ 名字: `第${i}项` })),
        },
      ],
      status: [
        {
          source,
          title: '日程',
          last_success_at: '2026-12-20T08:15:00.000Z',
          failed_since: '2026-12-20T08:30:00.000Z',
          reason: '等太久没有结果。',
        },
      ],
      diffs: [
        {
          title: '日程',
          change: 'changed',
          source_changed: false,
          added: 0,
          changed: 1,
          deleted: 0,
          names: ['早上好'],
          items: [{ before: old, after: { ...old, 时间: '09:30' } }],
        },
      ],
      gone: [{ title: '日程', items: [old], latest: { read_at: '2026-12-20T08:15:00.000Z' } }],
    }
    const show = (await cli('show', 'demo-bot')).text
    expect(show).toMatch(
      /平台上的“日程”：从 .* 起一直没读到。等太久没有结果。下面 21 项是 .* 读到的/,
    )
    expect(show).toContain('  - 名字：第19项\n  还有 1 项没有列出')
    expect((await cli('history', 'demo-bot')).text).toContain('“日程”改了 1 项（早上好）')
    expect((await cli('diff', 'demo-bot')).text).toContain(
      '平台上的清单：“日程”改了 1 项\n  名字：早上好\n- 时间：08:00\n+ 时间：09:30',
    )
    const plan = (await cli('restore', 'demo-bot', '--version', V1)).text
    expect(plan).toContain('平台上的日程、工具这些不会跟着变')
    expect(plan).toMatch(
      /“日程”（拿来比的是 .* 读到的内容.*）：\n {2}- 名字：早上好\n {4}时间：08:00/,
    )
  }, 30_000)

  test('清单：先试读看会存下什么，看过才能保存；去掉也行', async () => {
    const archive = fakeBots(demoBot())
    const home = await setup(archive)
    const file = join(home, '..', 'lists.yaml')
    writeFileSync(file, LISTS_YAML)
    const tried = await cli('try-lists', file)
    expect([tried.code, tried.error]).toEqual([0, ''])
    for (const text of ['日程，1 项：', '- 名字：早上好', '还没有保存', '一直留在历史里'])
      expect(tried.text).toContain(text)
    for (const args of [
      ['edit', 'demo-bot'],
      ['add', 'other', '--name', 'x', '--root', '/tmp/raindown-demo/other'],
    ]) {
      const unseen = await cli(...args, '--lists-file', file)
      expect(unseen.code).not.toBe(0)
      expect(unseen.error).toContain(`raindown bot try-lists ${file}`)
    }
    expect([archive.bots.get('demo-bot')?.lists, archive.bots.has('other')]).toEqual([[], false])
    const saved = await cli('edit', 'demo-bot', '--lists-file', file, '--lists-seen')
    expect([saved.code, saved.error]).toEqual([0, ''])
    expect(saved.text).toContain('平台上的清单：日程')
    expect(archive.bots.get('demo-bot')?.lists).toEqual(LISTS)
    const both = await cli('edit', 'demo-bot', '--clear-lists', '--lists-file', file)
    expect(both.code).toBe(2)
    expect((await cli('edit', 'demo-bot', '--clear-lists')).code).toBe(0)
    expect(archive.bots.get('demo-bot')?.lists).toEqual([])
    writeFileSync(file, LISTS_YAML.replace('fields', 'field'))
    expect((await cli('try-lists', file)).code).not.toBe(0)
    expect(archive.calls.filter((c) => c === 'try-lists')).toHaveLength(1)
  }, 30_000)

  test('登记、列出、查看、修改、移除', async () => {
    const archive = fakeBots()
    await setup(archive)
    expect((await cli('list')).text).toContain('还没有登记 bot')
    const add = ['add', 'demo-bot', '--name', '示例 bot', '--root', '/tmp/raindown-demo/demo-bot']
    const added = await cli(
      ...add,
      '--exclude',
      'AGENTS.md',
      '--exclude',
      'cache/',
      '--append-only',
      'MEMORY.md',
      '--role',
      'demo-role',
    )
    expect([added.code, added.error]).toEqual([0, ''])
    expect(added.text).toContain('raindown bot sync demo-bot')
    expect(archive.bots.get('demo-bot')).toEqual(
      demoBot('demo-bot', {
        exclude: ['AGENTS.md', 'cache/'],
        append_only: ['MEMORY.md'],
        roles: ['demo-role'],
      }),
    )
    const again = await cli(...add)
    expect([again.code, again.error]).toEqual([
      1,
      expect.stringMatching(/^error\[bot_exists\]: 这个标识已经有登记文件了/),
    ])
    expect((await cli('add', 'demo-bot')).code).toBe(2)

    archive.invalid = [{ id: 'broken', message: 'name 不能为空' }]
    const list = await cli('list')
    expect(list.text.split('\n')).toEqual([
      'demo-bot  示例 bot  有 1 个文件没存，其余已存好（刚刚检查过）',
      'broken  登记文件有问题，没有存档：name 不能为空',
      '',
    ])
    const show = await cli('show', 'demo-bot')
    for (const text of [
      '文件夹：/tmp/raindown-demo/demo-bot',
      '你设置了不存：AGENTS.md、cache/',
      '只能补行的文件：MEMORY.md（平台会把直接删掉的行补回去',
      '对应的角色：demo-role',
      '记忆/每日 笔记.md（2.0 KB）',
      '命中的规则：demo-rule',
      'assets（上次存版时 3 个）：不是能存的文字文件',
    ]) {
      expect(show.text).toContain(text)
    }
    // 要处理的排在前面。
    expect(show.text.indexOf('NOTES.md')).toBeLessThan(show.text.indexOf('assets'))
    expect((await cli('show', 'ghost')).error).toContain('没有登记过这个 bot')

    const edited = await cli(
      'edit',
      'demo-bot',
      '--name',
      '新名字',
      '--clear-exclude',
      '--append-only',
      'SOUL.md',
      '--append-only',
      'notes/a.md',
      '--clear-role',
    )
    expect(edited.text).toContain('新名字（demo-bot）')
    expect(archive.bots.get('demo-bot')).toEqual(
      demoBot('demo-bot', { name: '新名字', append_only: ['SOUL.md', 'notes/a.md'] }),
    )
    expect((await cli('edit', 'demo-bot', '--clear-append-only')).code).toBe(0)
    expect(archive.bots.get('demo-bot')).toEqual(demoBot('demo-bot', { name: '新名字' }))
    const both = await cli('edit', 'demo-bot', '--append-only', 'a.md', '--clear-append-only')
    expect([both.code, both.error]).toEqual([2, expect.stringContaining('--clear-append-only 与')])
    expect((await cli('edit', 'demo-bot')).code).toBe(2)
    expect((await cli('edit', 'demo-bot', '--exclude', 'a', '--clear-exclude')).code).toBe(2)
    expect((await cli('edit', 'ghost', '--name', 'x')).code).toBe(1)

    expect((await cli('remove', 'demo-bot')).text).toContain('已经存下的存档还在')
    expect((await cli('remove', 'demo-bot')).code).toBe(1)
  }, 30_000)

  test('核对一个：有变化、没变化、每种没成的原因都写明要做什么、确认清空', async () => {
    const archive = fakeBots(demoBot())
    await setup(archive)
    expect((await cli('sync', 'demo-bot')).text).toContain('没有变化')
    archive.behave.set('demo-bot', () =>
      ok({ id: 'demo-bot', commit: V2, changed: 2, added: 1, deleted: 0 }),
    )
    expect((await cli('sync', 'demo-bot')).text).toBe(
      'demo-bot：存了新的一版，改了 2 个文件，新增 1 个，删掉 0 个。\n',
    )
    for (const reason of BOT_SYNC_FAILURES) {
      const kind = reason === 'unstable' ? 'retryable' : 'failure'
      archive.behave.set('demo-bot', () => fail(kind, reason, '内部说明', { stderr: '内部说明' }))
      const r = await cli('sync', 'demo-bot')
      expect([reason, r.code]).toEqual([reason, reason === 'unstable' ? 3 : 1])
      expect(r.error).toContain(
        reason === 'restore_failed' ? '以前存的各版都还在' : '已有的存档没有动',
      )
      expect(r.error).not.toContain('内部说明')
      expect((await cli('sync', 'demo-bot', '--json')).text).not.toContain('内部说明')
    }
    archive.behave.set('demo-bot', ({ acceptEmpty }) =>
      acceptEmpty ? unchanged('demo-bot') : fail('failure', 'emptied', 'x'),
    )
    expect((await cli('sync', 'demo-bot')).error).toContain(
      'raindown bot sync demo-bot --accept-empty',
    )
    expect((await cli('sync', 'demo-bot', '--accept-empty')).code).toBe(0)
    expect((await cli('sync', '--accept-empty')).code).toBe(2)
    expect((await cli('sync', 'ghost')).error).toContain('没有登记过这个 bot')
  }, 30_000)

  test('不写标识：逐个核对，一个没成别的照常，退出码 1 并逐个写明', async () => {
    const archive = fakeBots(demoBot('one'), demoBot('two'))
    await setup(archive)
    expect((await cli('sync')).text.trim().split('\n')).toHaveLength(2)
    archive.behave.set('one', () => fail('failure', 'root_unavailable', 'x'))
    const r = await cli('sync')
    expect(r.code).toBe(1)
    expect(r.error).toContain('有 1 个 bot 存档没成功')
    expect(r.error).toContain('one：打不开这个 bot 的文件夹')
    expect(r.error).toContain('two：检查过了')
  }, 30_000)

  test('历史翻到最早；差异按版本看，终端控制字符不原样输出；取出按当前目录算完整路径', async () => {
    const archive = fakeBots(demoBot())
    const home = await setup(archive)
    const history = (await cli('history', 'demo-bot')).text
    expect([history.includes(V2), history.includes(V1)]).toEqual([true, true])
    expect(history).toContain('改了 记忆/每日 笔记.md')
    const diff = await cli('diff', 'demo-bot')
    expect(diff.text).toContain('- 旧的一行')
    expect(diff.text).toContain(`+ ${BODY_MARK}�[31m`)
    expect((await cli('diff', 'demo-bot', '--version', V1)).text).toContain(V1)
    const none = await cli('diff', 'demo-bot', '--version', '0'.repeat(40))
    expect([none.code, none.error]).toEqual([
      1,
      expect.stringMatching(/^error\[bot_version_not_found\]: 这个 bot 没有这一版存档/),
    ])
    const out = await cli('export', 'demo-bot', '--to', 'some/out', '--version', V1)
    expect(out.text).toContain(`取到 ${resolve('some/out')}`)
    expect(out.text).toContain(V1)
    expect(archive.calls).toContain(`export:${resolve('some/out')}`)
    expect((await cli('export', 'demo-bot')).code).toBe(2)
    // 中间的 .. 可能经过链接，化简后就不是原来那个地方：不发请求。
    const before = archive.calls.length
    for (const to of ['link/../out', '/tmp/link/../out', 'a/b/..', './a/.//../b']) {
      const r = await cli('export', 'demo-bot', '--to', to)
      expect([to, r.code, r.error.includes('完整路径')]).toEqual([to, 2, true])
    }
    expect(archive.calls.length).toBe(before)
    expect((await cli('export', 'demo-bot', '--to', '../out')).text).toContain(resolve('../out'))
    for (const c of ['history', 'diff'] as const) expect((await cli(c, 'ghost')).code).toBe(1)
    expect((await cli('export', 'ghost', '--to', join(home, '..', 'x'))).code).toBe(1)
  }, 30_000)

  test('恢复：先看不写，写明每个文件怎么选；带上 base 才写，行号范围展开；写错的用法不发请求', async () => {
    const archive = fakeBots(demoBot())
    await setup(archive)
    const at = ['restore', 'demo-bot', '--version', V1]
    const seen = await cli(...at)
    expect([seen.code, seen.error]).toEqual([0, ''])
    for (const text of [
      '    3：香蕉�[31m（放在现在的第 2 行后面）',
      '    4：樱桃（放在文件末尾）',
      '平台会把直接删掉的行补回去',
      '看全：加上 --show long.md',
      'skills/run.sh（现在没有）',
      '不能恢复：里面像是有密钥',
      '有文件的名字像是有密钥\n  名字不在这里写出来，也不能恢复',
      `raindown bot restore demo-bot --version ${V1} --base base-1 --file`,
    ]) {
      expect(seen.text).toContain(text)
    }
    expect((await cli(...at, '--show', 'long.md')).text).not.toContain('MEMORY.md')
    expect(archive.restores).toEqual([])

    const base = [...at, '--base', 'base-1']
    const done = await cli(...base, '--file', 'skills/run.sh', '--lines', 'MEMORY.md=3,7-9')
    expect(done.text).toContain('已恢复 2 个文件，每个都读出来核对过')
    expect(done.text).toContain(`已经存成新的一版：${V2}`)
    expect(archive.restores).toEqual([
      {
        commit: V1,
        base: 'base-1',
        files: [{ path: 'skills/run.sh' }, { path: 'MEMORY.md', lines: [3, 7, 8, 9] }],
      },
    ])
    for (const wrong of [
      [...at, '--file', 'a.md'],
      base,
      [...base, '--show', 'a.md', '--file', 'a.md'],
      [...base, '--file', 'a.md', '--lines', 'a.md=1'],
      ...['a.md', 'a.md=', 'a.md=0', 'a.md=9-3', 'a.md=x', '=3'].map((l) => [
        ...base,
        '--lines',
        l,
      ]),
    ]) {
      expect([wrong.join(' '), (await cli(...wrong)).code]).toEqual([wrong.join(' '), 2])
    }
    expect(archive.restores).toHaveLength(1)

    const originals = '/tmp/raindown-demo/demo-bot/.raindown-restore-1'
    const common = { files: ['a.md'], not_executable: ['skills/run.sh'], commit: null }
    archive.restored = ok({ ...common, saved: 'failed', originals })
    const unsaved = (await cli(...base, '--file', 'a.md')).text
    expect([unsaved.includes('稍后会自动再存'), unsaved.includes(originals)]).toEqual([true, true])
    expect(unsaved).toContain('有要留的另外存好')
    expect(unsaved).toContain('重新允许它们运行：skills/run.sh')
    archive.restored = ok({ ...common, saved: 'failed', originals: null })
    expect((await cli(...base, '--file', 'a.md')).text).not.toContain('原件')
    archive.restored = ok({ ...common, saved: 'same', originals: null })
    expect((await cli(...base, '--file', 'a.md')).text).toContain('和最近存的一版一样')
    archive.restored = ok({ ...common, saved: 'same', originals })
    const kept = (await cli(...base, '--file', 'a.md')).text
    expect([kept.includes('bot 又写了内容'), kept.includes(originals)]).toEqual([true, true])
    const name = '.raindown-restore-1'
    for (const saved of ['same', 'failed'] as const) {
      archive.restored = ok({ ...common, saved, originals: name })
      expect((await cli(...base, '--file', 'a.md')).text).toContain(
        `${name}（bot 的文件夹刚才被挪动`,
      )
    }
    archive.restored = fail('failure', 'bot_restore_partial', 'x', { left: ['a.md'], originals })
    const partial = await cli(...base, '--file', 'a.md')
    expect([
      partial.code,
      partial.error.includes(`a.md。请核对这些文件，现场都留在 ${originals}`),
    ]).toEqual([1, true])
  }, 60_000)

  test('环境里只有角色或任务凭据：每个命令都被拒绝，不退回本机的本人令牌，存档一次都没被调用', async () => {
    const archive = fakeBots(demoBot())
    const home = await setup(archive)
    await cli('list')
    const dir = join(home, '..', 'creds')
    mkdirSync(dir)
    const role = join(dir, 'role.token')
    const lease = join(dir, 'lease.token')
    writeFileSync(role, roleSecret(1))
    writeFileSync(lease, `${'fl'}s_${'l'.repeat(43)}`)
    const lists = join(dir, 'lists.yaml')
    writeFileSync(lists, LISTS_YAML)
    const argv: Record<string, string[]> = {
      bot_list: ['list'],
      bot_show: ['show', 'demo-bot'],
      bot_add: ['add', 'other', '--name', 'x', '--root', '/tmp/x'],
      bot_edit: ['edit', 'demo-bot', '--name', 'x'],
      bot_try_lists: ['try-lists', lists],
      bot_remove: ['remove', 'demo-bot'],
      bot_sync: ['sync', 'demo-bot'],
      bot_history: ['history', 'demo-bot'],
      bot_diff: ['diff', 'demo-bot'],
      bot_restore: ['restore', 'demo-bot', '--version', V1, '--base', 'b', '--file', 'MEMORY.md'],
      bot_export: ['export', 'demo-bot', '--to', join(dir, 'out')],
      bot_check_answers: ['check-answers', 'demo-bot'],
    }
    // 新加的 bot 命令也要在这里。
    const ops = operations.filter((o) => o.name.startsWith('bot_'))
    expect(ops.map((o) => o.name).sort()).toEqual(Object.keys(argv).sort())
    archive.calls.length = 0
    for (const env of [
      { RAINDOWN_HUB_TOKEN_FILE: role },
      { RAINDOWN_HUB_TOKEN: roleSecret(1) },
      { RAINDOWN_LEASE_TOKEN_FILE: lease },
    ]) {
      Object.assign(process.env, env)
      for (const [name, args] of [...Object.entries(argv), ['bot_sync', ['sync']] as const]) {
        const r = await cli(...args)
        expect([name, r.code, r.text]).toEqual([name, 1, ''])
        expect(r.error).toMatch(/error\[(forbidden|actor_mismatch|unauthorized)\]/)
      }
      for (const key of Object.keys(env)) delete process.env[key]
    }
    expect(archive.calls).toEqual([])
  }, 60_000)

  test('MCP 工具清单里没有任何 bot_ 工具：未绑定、项目、派工与角色会话都没有', async () => {
    const home = await initTempHome('raindown-bot-mcp-')
    homes.push(home)
    for (const binding of [
      undefined,
      { workspace: 'ws/product-res' },
      { kind: 'task' as const, workspace: 'ws/product-res', task: 't-1' },
    ]) {
      const client = await connect({ actor: 'claude', home, ...(binding ? { binding } : {}) })
      const names = (await client.listTools()).tools.map((t) => t.name)
      await client.close()
      expect(names.length).toBeGreaterThan(0)
      expect(names.filter((n) => n.startsWith('bot_'))).toEqual([])
    }
    // 角色会话把另开的能力全打开也没有。
    const role = await roleSessionToolList({ role: 'helper', can: PRINCIPAL_CAPABILITIES, home })
    expect(role.length).toBeGreaterThan(0)
    expect(role.filter((t) => t.name.startsWith('bot_'))).toEqual([])
  })
})

describe('raindown bot check-answers', () => {
  test('没登记过：原样说明，退出码 1；登记文件里自带确认标记的，发请求之前就拒绝', async () => {
    const archive = fakeBots(demoBot())
    const home = await setup(archive)
    const r = await cli('check-answers', 'demo-bot', '--task', 't-1', '--item', 'i-1')
    expect([r.code, r.error]).toEqual([
      1,
      expect.stringContaining('error[bot_not_found]: 没有登记过这个 bot'),
    ])
    const command = (...args: string[]) => ['/bin/demo', ...args]
    const progress = {
      platform: '示例平台',
      open: command('open'),
      recent: command('recent'),
      items: '',
      fields: { id: 'id', title: 'title', status: 'status', updated_at: 'at' },
      status: { open: 'doing' },
      answers: {
        ...answersConfig({ command }),
        confirmed: { digest: 'a'.repeat(64), at: '2026-12-20T08:00:00.000Z' },
      },
    }
    const file = join(home, '..', 'progress.yaml')
    writeFileSync(file, JSON.stringify(progress))
    const before = archive.calls.length
    const edited = await cli('edit', 'demo-bot', '--progress-file', file)
    expect(edited.code).not.toBe(0)
    expect(edited.error).toContain('confirmed')
    expect(archive.calls.length).toBe(before)
  }, 30_000)

  test('试读结果的写法：题面、逐项过没过、当成什么、摘要；平台来的控制字符不原样输出', () => {
    const checks = { owner: true, question: true, order: true, current: true, answer: true }
    const text = botCheckAnswersOp.human?.({
      state: 'unconfirmed',
      digest: 'a'.repeat(64),
      question: {
        task_id: 't-1',
        submission_id: 's-0000000000000001',
        prompt: '签收任务，可以通过吗？',
        options: ['通过', '要改'],
      },
      answers: [
        { ask: 'e-1', answer: 'e-2', at: '2026-12-20T08:00:00.000Z', checks, decision: 'accept' },
        {
          ask: 'e-1',
          answer: 'e-3\u001b[31m',
          at: '2026-12-20T08:01:00.000Z',
          checks: { ...checks, owner: false },
          decision: null,
        },
      ],
      problem: null,
    }) as string
    expect(text).toContain('平台签收：还没启用')
    expect(text).toContain('该问的题：签收任务，可以通过吗？\n选项：通过、要改')
    expect(text).toMatch(/的答复 e-2：会当成通过\n {2}过：是本人答的/)
    expect(text).toMatch(/的答复 e-3�\[31m：不采用\n {2}没过：是本人答的\n {2}过：/)
    expect(text).toEndWith(`这份登记的摘要：${'a'.repeat(64)}`)
    expect(text).not.toContain('\u001b')
  })
})
