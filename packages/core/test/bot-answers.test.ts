import { afterEach, describe, expect, setDefaultTimeout, test } from 'bun:test'
import { execFileSync } from 'node:child_process'
import { existsSync, readFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { parse as parseYaml, stringify } from 'yaml'
import { botProgress, botProgressInput } from '../src/bot-progress/schema.ts'
import {
  answersDigest,
  answersState,
  type BotAnswersConfig,
  type BotProgressConfig,
  type BotRegistration,
} from '../src/index.ts'
import { cleanup, data, type World, world } from './bot-archive-helpers.ts'
import { answersConfig, type FakePlatform, fakePlatform } from './bot-progress-helpers.ts'
import { fakeStripeKey } from './helpers.ts'

/** 平台上本人的答复从哪读（add-platform-signoff D2、D7）：登记的写法、启用标记、同一个角色只对应一个。 */

setDefaultTimeout(60_000)
afterEach(cleanup)

const plain = { command: (...a: string[]) => ['/bin/demo', ...a] }
const demo = fakeConfig()
function fakeConfig(): BotRegistration['progress'] & object {
  return {
    platform: '示例平台',
    open: ['/bin/demo', 'open'],
    recent: ['/bin/demo', 'recent'],
    items: '',
    fields: { id: 'id', title: 'title', status: 'status', updated_at: 'at' },
    status: { open: 'doing' },
  }
}
const problems = (
  answers: unknown,
  schema: Pick<typeof botProgress, 'safeParse'> = botProgress,
) => {
  const r = schema.safeParse({ ...demo, answers })
  return r.success ? [] : r.error.issues.map((i) => i.path.join('.'))
}

describe('写法', () => {
  test('例子能用；不写就没有这一项', () => {
    expect(problems(answersConfig(plain))).toEqual([])
    expect(problems(undefined)).toEqual(['answers'])
    expect(botProgress.safeParse(demo).success).toBe(true)
  })

  test('两条命令里的占位各自占一个参数、恰好一次，位置不对时指出是哪个参数', () => {
    const cmd = (...a: string[]) => ['/bin/demo', ...a]
    const cases: [Partial<BotAnswersConfig>, string][] = [
      [{ read: cmd('show') }, 'answers.read'],
      [{ read: cmd('{item}', '{item}') }, 'answers.read'],
      [{ read: cmd('--item={item}') }, 'answers.read.1'],
      [{ read: cmd('{item}', '{after}') }, 'answers.read.2'],
      [{ read_after: cmd('{item}') }, 'answers.read_after'],
      [{ read_after: cmd('{after}') }, 'answers.read_after'],
      [{ read_after: cmd('{item}', 'x{after}') }, 'answers.read_after.2'],
    ]
    for (const [over, path] of cases) {
      expect([over, problems(answersConfig(plain, over))]).toEqual([over, [path]])
    }
  })

  test('怎么算本人：名单不能空、至少一项不能没有、不能重复', () => {
    const only = (v: BotAnswersConfig['owner']['only']) =>
      problems(answersConfig(plain, { owner: { at: 'actor', only: v } }))
    expect(only({ kind: ['owner'] })).toEqual([])
    expect(only({})).toEqual(['answers.owner.only'])
    expect(only({ device: [null, 'demo-phone'] })).toEqual(['answers.owner.only'])
    expect(only({ kind: [] })).toContain('answers.owner.only.kind')
    expect(only({ kind: ['owner', 'owner'] })).toEqual(['answers.owner.only.kind'])
  })

  test('只能有一个值的位置不收列表路径；题目和选项可以', () => {
    const fields = answersConfig(plain).fields
    for (const key of ['id', 'at', 'prompt', 'label', 'answers', 'text'] as const) {
      expect(problems(answersConfig(plain, { fields: { ...fields, [key]: 'a[].b' } }))).toEqual([
        `answers.fields.${key}`,
      ])
    }
  })

  test('确认标记：登记文件里认，新增、编辑时写的不认', () => {
    const confirmed = { digest: 'a'.repeat(64), at: '2026-12-20T08:00:00.000Z' }
    const given = { ...answersConfig(plain), confirmed }
    expect(problems(given)).toEqual([])
    expect(problems(given, botProgressInput)).toEqual(['answers'])
  })
})

const bot = (over: Partial<BotRegistration> = {}): BotRegistration => ({
  id: 'demo-bot',
  name: '示例 bot',
  exclude: [],
  append_only: [],
  lists: [],
  roles: ['demo-role'],
  progress: { ...demo, answers: answersConfig(plain) },
  ...over,
})
const confirm = (b: BotRegistration): BotRegistration => {
  const progress = b.progress as NonNullable<BotRegistration['progress']>
  return {
    ...b,
    progress: {
      ...progress,
      answers: {
        ...(progress.answers as BotAnswersConfig),
        confirmed: { digest: answersDigest(b), at: '2026-12-20T08:00:00.000Z' },
      },
    },
  }
}

describe('开没开', () => {
  test('没写是关；写了没确认；确认过是开', () => {
    expect(answersState(bot({ progress: demo }), [])).toBe('off')
    const { progress: _, ...bare } = bot()
    expect(answersState(bare, [])).toBe('off')
    expect(answersState(bot(), [bot()])).toBe('unconfirmed')
    expect(answersState(confirm(bot()), [confirm(bot())])).toBe('on')
  })

  test('标识、平台、角色、读法任何一项改了就不算确认过；名字、进度的其他项不影响', () => {
    const on = confirm(bot())
    const progress = on.progress as NonNullable<BotRegistration['progress']>
    const answers = progress.answers as BotAnswersConfig
    const same: BotRegistration[] = [
      { ...on, name: '新名字' },
      { ...on, progress: { ...progress, recent: ['/bin/demo', 'latest'] } },
    ]
    const changed: BotRegistration[] = [
      { ...on, id: 'demo-two' },
      { ...on, roles: ['demo-role', 'demo-more'] },
      { ...on, progress: { ...progress, platform: '另一个平台' } },
      { ...on, progress: { ...progress, answers: { ...answers, records: 'events' } } },
      {
        ...on,
        progress: {
          ...progress,
          answers: { ...answers, owner: { at: 'actor', only: { kind: ['owner', 'guest'] } } },
        },
      },
    ]
    expect(same.map((b) => answersState(b, [b]))).toEqual(['on', 'on'])
    expect(changed.map((b) => answersState(b, [b]))).toEqual(changed.map(() => 'unconfirmed'))
  })

  test('角色先后不影响摘要', () => {
    expect(answersDigest(bot({ roles: ['a', 'b'] }))).toBe(
      answersDigest(bot({ roles: ['b', 'a'] })),
    )
  })

  test('两个都对应同一个角色：都当没启用；另一个没写 answers 就不冲突', () => {
    const a = confirm(bot())
    const b = confirm(bot({ id: 'demo-two', roles: ['demo-role', 'demo-more'] }))
    expect([answersState(a, [a, b]), answersState(b, [a, b])]).toEqual(['off', 'off'])
    const silent = { ...b, progress: demo }
    expect(answersState(a, [a, silent])).toBe('on')
  })
})

// ---------- 登记 ----------

const reg = (p: FakePlatform, over: Partial<BotRegistration> = {}): BotRegistration => ({
  id: 'demo-bot',
  name: '示例 bot',
  exclude: [],
  append_only: [],
  lists: [],
  roles: ['demo-role'],
  progress: p.config({ answers: answersConfig(p) }),
  ...over,
})
const file = (w: World, id = 'demo-bot') => join(w.config, 'bots', `${id}.yaml`)
const read = (w: World, id?: string) => parseYaml(readFileSync(file(w, id), 'utf8'))
/** 手工改登记文件并提交。 */
function handEdit(w: World, id: string, change: (bot: BotRegistration) => BotRegistration) {
  const { id: _, ...body } = change({ id, ...read(w, id) }) as BotRegistration
  writeFileSync(file(w, id), stringify('id' in read(w, id) ? { id, ...body } : body))
  execFileSync('git', [
    '-C',
    w.config,
    ...['-c', 'user.name=测试', '-c', 'user.email=test@example.invalid'],
    ...['commit', '--allow-empty', '-qam', '手工改'],
  ])
}
const invalidPaths = (r: Awaited<ReturnType<World['archive']['add' | 'edit']>>) => {
  if (r.ok) throw new Error('应当被拒')
  expect(r.error.code).toBe('invalid_bot')
  return (r.error.details as { problems: { path: string }[] }).problems.map((p) => p.path)
}

describe('登记', () => {
  test('写进文件、读得回来，没有确认标记；登记时不去读答复', async () => {
    const w = await world()
    const p = fakePlatform(w.root)
    data(await w.archive.add(reg(p)))
    expect(read(w).progress.answers).toEqual(answersConfig(p))
    expect(data(await w.archive.show('demo-bot')).bot).toEqual(reg(p))
    expect(p.calls().every((c) => !c.startsWith('show'))).toBe(true)
  })

  test('同一个角色已经对应另一个读答复的 bot：新增、改角色、补上 answers 都拒绝', async () => {
    const w = await world()
    const p = fakePlatform(w.root)
    data(await w.archive.add(reg(p)))
    expect(invalidPaths(await w.archive.add(reg(p, { id: 'demo-two' })))).toEqual(['roles'])
    expect(existsSync(file(w, 'demo-two'))).toBe(false)
    // 没写 answers 的可以对应同一个角色；之后再补就撞上了。
    data(await w.archive.add(reg(p, { id: 'demo-two', progress: p.config() })))
    const answers = p.config({ answers: answersConfig(p) })
    expect(invalidPaths(await w.archive.edit('demo-two', { progress: answers }))).toEqual(['roles'])
    data(await w.archive.edit('demo-two', { roles: ['demo-more'], progress: answers }))
    expect(invalidPaths(await w.archive.edit('demo-two', { roles: ['demo-role'] }))).toEqual([
      'roles',
    ])
  })

  test('新增、编辑时自己写确认标记：拒绝，文件不变', async () => {
    const w = await world()
    const p = fakePlatform(w.root)
    const forged = confirm(reg(p))
    expect(invalidPaths(await w.archive.add(forged))).toEqual(['progress.answers.confirmed'])
    expect(existsSync(file(w))).toBe(false)
    data(await w.archive.add(reg(p)))
    const before = readFileSync(file(w), 'utf8')
    expect(
      invalidPaths(
        await w.archive.edit('demo-bot', { progress: forged.progress as BotProgressConfig }),
      ),
    ).toEqual(['progress.answers.confirmed'])
    expect(readFileSync(file(w), 'utf8')).toBe(before)
  })

  test('确认过的改名字还算数；改角色、改读法就去掉标记', async () => {
    const w = await world()
    const p = fakePlatform(w.root)
    data(await w.archive.add(reg(p)))
    const marker = () => read(w).progress.answers.confirmed
    const change: [Parameters<World['archive']['edit']>[1], boolean][] = [
      [{ name: '新名字' }, true],
      [{ progress: p.config({ answers: answersConfig(p) }) }, true],
      [{ roles: ['demo-more'] }, false],
      [{ progress: p.config({ answers: answersConfig(p, { records: 'events' }) }) }, false],
    ]
    for (const [edit, kept] of change) {
      handEdit(w, 'demo-bot', confirm)
      expect(marker()).toBeDefined()
      data(await w.archive.edit('demo-bot', edit))
      expect([edit, marker() !== undefined]).toEqual([edit, kept])
    }
  })

  test('读法里有密钥：不写、不回显，指出在哪一处', async () => {
    const w = await world()
    const p = fakePlatform(w.root)
    const key = fakeStripeKey()
    const base = answersConfig(p)
    const cases: [Partial<BotAnswersConfig>, string][] = [
      [{ read: p.command('show', '{item}', '--token', key) }, 'progress.answers.read'],
      [{ read_after: p.command('{item}', '{after}', key) }, 'progress.answers.read_after'],
      [{ fields: { ...base.fields, text: key } }, 'progress.answers.fields'],
      [{ owner: { at: 'actor', only: { kind: [key] } } }, 'progress.answers.owner'],
    ]
    for (const [over, where] of cases) {
      const r = await w.archive.add(
        reg(p, { progress: p.config({ answers: answersConfig(p, over) }) }),
      )
      expect(r.ok).toBe(false)
      expect(JSON.stringify(r)).toContain(where)
      expect(JSON.stringify(r)).not.toContain(key)
    }
    expect(existsSync(file(w))).toBe(false)
  })
})
