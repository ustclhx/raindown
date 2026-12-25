import {
  type BotAnswersConfig,
  type BotList,
  type BotRestoreFile,
  listSource,
  ok,
} from '@raindown/core'
import { ago as before, botDetail, changed, commitOf, fakeBots, version } from './bot-fixtures.ts'
import type { UiPage } from './ui-pages.ts'

/** bot 各页的演示内容（检查 5、6 用）：正常的、没核对成功的、什么都没有的；退回页把各种文件都放上。全是编的。 */

export const BOT = 'demo-bot'
const FAILED = 'failed-bot'
const EMPTY = 'empty-bot'
/** 演示环境的"现在"比假件的早一天多。 */
const DAY = 27 * 60
const ago = (minutes: number) => before(DAY + 180 + minutes)
const LONG_PATH =
  'skills/weekly-report/references/a-very-long-file-name-that-has-to-wrap-on-a-phone-screen-2026-12.md'

const answers: BotAnswersConfig = {
  read: ['/bin/demo', 'show', '{item}'],
  read_after: ['/bin/demo', 'show', '{item}', '{after}'],
  records: 'events',
  fields: {
    id: 'id',
    at: 'at',
    questions: 'ask[]',
    prompt: 'prompt',
    options: 'options[]',
    label: 'label',
    answers: 'answers',
    text: 'text',
  },
  owner: { at: 'actor', only: { kind: ['owner'] } },
}
const list = (title: string): BotList => ({
  title,
  command: ['/bin/demo', title],
  items: '',
  fields: { 名字: 'name' },
})
const [plans, tools] = [list('日程'), list('工具')]
const file = (path: string, bytes = 2048) => ({ path, sha256: 'a'.repeat(64), bytes })
const status = { first_attempt_at: ago(9000), last_attempt_at: ago(3), last_success_at: ago(3) }

const restoreFile = (path: string, o: Partial<BotRestoreFile> = {}): BotRestoreFile => ({
  path,
  state: 'differs',
  blocked: null,
  whole: true,
  lines: [],
  hunks: [
    [
      { kind: 'same', text: '# 说话的方式' },
      { kind: 'deleted', text: '每句话都用感叹号。' },
      { kind: 'added', text: '先说结论，再说依据。' },
    ],
  ],
  truncated: false,
  ...o,
})
const MISSING_LINES = [
  { line: 3, text: '- 周报每周一上午发，先给数字，再写原因。', after: 2 },
  {
    line: 4,
    text: '- 长网址也要能换行：https://example.test/reports/2026/12/weekly?view=all&sort=newest&range=last-30-days',
    after: 2,
  },
  { line: 9, text: '- 十二月的假期安排已经定了。', after: null },
]
const RESTORE_FILES: BotRestoreFile[] = [
  restoreFile('SOUL.md', { lines: MISSING_LINES }),
  restoreFile('MEMORY.md', { whole: false, lines: MISSING_LINES }),
  restoreFile(LONG_PATH, {
    state: 'missing',
    hunks: [
      Array.from({ length: 40 }, (_, i) => ({ kind: 'added' as const, text: `第 ${i + 1} 步` })),
    ],
  }),
  restoreFile('notes/long.md', { truncated: true }),
  restoreFile('notes/key.md', { blocked: 'secret', whole: false, hunks: [] }),
]

export function demoBots() {
  const f = fakeBots([
    botDetail(BOT, {
      bot: {
        name: '示例机器人',
        roles: ['curator', 'helper'],
        append_only: ['MEMORY.md'],
        lists: [plans, tools],
        progress: {
          platform: '示例平台',
          open: ['/bin/demo', 'open'],
          recent: ['/bin/demo', 'recent'],
          items: '',
          fields: { id: 'id', title: 'title', status: 'status', updated_at: 'at' },
          status: { open: 'doing' },
          answers,
        },
      },
      status: {
        ...status,
        lists: [plans, tools].map((l) => ({
          source: listSource(l),
          title: l.title,
          last_success_at: ago(60),
          failed_since: l === tools ? ago(30) : null,
          reason: l === tools ? '平台的程序报错退出了。' : null,
        })),
      },
      head: { commit: commitOf(5), at: ago(200), files: 12, bytes: 40_960 },
      files: [
        file('SOUL.md', 900),
        file('USER.md'),
        file('MEMORY.md', 18_000),
        file('memory/2026-12.md', 6000),
        file(LONG_PATH),
        ...Array.from({ length: 7 }, (_, i) => file(`skills/demo-${i + 1}/SKILL.md`)),
        file('notes/ideas.md'),
      ],
      lists: [
        {
          title: '日程',
          source: listSource(plans),
          items: [
            {
              名字: '每周一发周报',
              时间: '09:00',
              开着: true,
              说明: '先给数字再写原因。'.repeat(30),
            },
            { 名字: '月底核对账单', 时间: '18:00', 开着: false },
          ],
        },
        {
          title: '工具',
          source: listSource(tools),
          items: Array.from({ length: 8 }, (_, i) => ({ 名字: `示例工具 ${i + 1}` })),
        },
      ],
      skipped: [
        { path: 'notes/key.md', reason: 'secret', count: 1, rules: ['demo-rule'] },
        { path: 'AGENTS.md', reason: 'excluded', count: 1 },
        { path: 'img', reason: 'not_text', count: 7 },
      ],
    }),
    botDetail(FAILED, {
      bot: { name: '名字特别长的示例机器人，用来看手机上一行放不下的时候会怎样换行' },
      head: { commit: commitOf(2), at: ago(400), files: 1, bytes: 2048 },
      status: { ...status, failure: 'emptied', last_success_at: ago(120) },
    }),
    botDetail(EMPTY, {
      bot: { name: '新登记的机器人' },
      head: null,
      files: [],
      status: { first_attempt_at: null, last_attempt_at: null, last_success_at: null },
    }),
  ])
  f.invalid.push({ id: 'broken-bot', message: '缺少名字' })
  const versions = [
    {
      ...version(5, [changed('MEMORY.md', 3, 1), changed(LONG_PATH, 40, 0)], DAY + 380),
      restored_from: { commit: commitOf(2), at: ago(5000) },
    },
    version(4, [], DAY + 900),
    version(3, [{ ...changed('notes/ideas.md', 4, 0), change: 'added' as const }], DAY + 2900),
    version(2, [{ ...changed('SOUL.md', 9, 0), change: 'added' as const }], DAY + 5180),
  ]
  f.versions.set(BOT, versions)
  f.versions.set(FAILED, [version(2, [changed('SOUL.md')], DAY + 400)])
  f.diffs.set(commitOf(5), [
    {
      ...changed('MEMORY.md', 3, 1),
      truncated: false,
      hunks: [
        [
          { kind: 'same', text: '# 记着的事' },
          { kind: 'deleted', text: '- 周报每周五发。' },
          ...MISSING_LINES.map((l) => ({ kind: 'added' as const, text: l.text })),
        ],
        [{ kind: 'same', text: '- 说话先给结论。' }],
      ],
    },
    {
      ...changed(LONG_PATH, 40, 0),
      truncated: true,
      hunks: [
        Array.from({ length: 40 }, (_, i) => ({ kind: 'added' as const, text: `第 ${i + 1} 步` })),
      ],
    },
  ])
  const plan = (id: string, path?: string) => ({
    id,
    commit: commitOf(id === BOT ? 5 : 2),
    base: 'base-1',
    files:
      id !== BOT
        ? []
        : path === undefined
          ? RESTORE_FILES
          : RESTORE_FILES.filter((x) => x.path === path).map((x) => ({ ...x, truncated: false })),
    lists:
      id === BOT
        ? [
            {
              title: '日程',
              items: [{ 名字: '每天早上问好', 时间: '08:00' }],
              latest: { read_at: ago(60) },
            },
          ]
        : [],
    leftover: null,
  })
  f.service.restorePlan = async (id, _commit, o) => ok(plan(id, o?.path))
  f.restored = (files) =>
    ok({
      files: files.map((x) => x.path),
      not_executable: files.map((x) => x.path).filter((p) => p.startsWith('skills/')),
      saved: 'new',
      commit: commitOf(6),
      originals: null,
    })
  return f
}

const bot = (id: string) => `/ui/bots/${id}`
const RESTORE = `${bot(BOT)}/versions/${commitOf(5)}/restore`
const VERSION = 'GET /ui/bots/:id/versions/:commit'
const POST = 'POST /ui/bots/:id/versions/:commit/restore'
const PICKED = { base: 'base-1', 'mode.0': 'whole', 'mode.2': 'whole', line: ['1:3', '1:9'] }

const get =
  (url: string): UiPage['open'] =>
  async (w) => ({ ...(await w.u.get(url)), url })
const send =
  (fields: Record<string, string | string[]>): UiPage['open'] =>
  async (w) => ({ ...(await w.u.post(RESTORE, fields)), url: null })

export const BOT_PAGES: [name: string, route: string, open: UiPage['open']][] = [
  ['bot', 'GET /ui/bots/:id', get(bot(BOT))],
  ['bot-failed', 'GET /ui/bots/:id', get(bot(FAILED))],
  ['bot-empty', 'GET /ui/bots/:id', get(bot(EMPTY))],
  ['bot-version', VERSION, get(`${bot(BOT)}/versions/${commitOf(5)}`)],
  ['bot-restore', `${VERSION}/restore`, get(RESTORE)],
  ['bot-restore-none', `${VERSION}/restore`, get(`${bot(FAILED)}/versions/${commitOf(2)}/restore`)],
  ['bot-restore-picked', POST, send({ do: 'edit', ...PICKED, 'mode.0': 'lines' })],
  ['bot-restore-confirm', POST, send({ do: 'review', ...PICKED })],
  ['bot-restore-done', POST, send({ do: 'write', ...PICKED })],
  ['bot-restore-message', POST, send({ do: 'review', base: 'base-0' })],
]
