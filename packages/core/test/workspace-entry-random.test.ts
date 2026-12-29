import { expect, test } from 'bun:test'
import { parse } from 'yaml'
import {
  editWorkspaceEntry,
  WORKSPACE_FILE_MAX_BYTES,
  type WorkspaceEntry,
  type WorkspaceEntryNext,
  workspaceEntry,
  workspaceTextProblem,
} from '../src/index.ts'

/**
 * 怪写法的项目文件上乱序设、改、暂停、恢复、取消（add-conversation D6）。每步都核：写成的读出来就是要的，
 * 别的键和注释一个字节没变，读不回来的从没写进去；不收的，原文不动。
 */

type Edit = (text: string, next: WorkspaceEntryNext | null) => string | null
const ROUNDS = 400
const STEPS = 12

/** 固定种子，失败能重来。 */
function random(seed: number) {
  let s = seed
  const next = () => {
    s = (s * 1103515245 + 12345) % 2147483648
    return s / 2147483648
  }
  const pick = <T>(xs: readonly T[]): T => xs[Math.floor(next() * xs.length)] as T
  return { next, pick }
}

/** `entry` 之前和之后的原文；放大到接近上限的，多出来的是注释。 */
const HEADS = [
  'id: demo-app\nkind: product # 种类\nname: "演示"\ndescription: 说明\nrepos: [/x] # 仓库\n',
  '# 最上面\nid: demo-app\nkind: product\nname: 演示\ndescription: |\n  两行\n    说明\nrepos:\n  - /x # 第一个\nlst: &lst [aa, bb]\n',
  "'id': demo-app\nkind: product\nname: '演示'\ndescription: x\nrepos:\n- /x\nmine: {a: 1, b: [2, 3]} # 我的\nwho: &who aa\nold: &old {role: aa}\n",
]
const ENTRIES = [
  '',
  'entry: index.ts # 打包\n',
  'entry:\n',
  'entry: {role: "aa"} # IMPORTANT\n',
  'entry: {role: \'aa\', can_send_to: [bb, "cc"], paused: true} # 总\n',
  'entry: {\n  role: aa, # 谁\n  can_send_to: [bb, cc],\n}\n',
  'entry:\n  role: aa\n  can_send_to: [\n    bb, # 二\n    cc, # 三\n  ]\n',
  'entry: # 总\n  role: "aa" # 谁\n  can_send_to: # 派给\n    - bb # 二\n    # 说明\n    - \'cc\' # 三\n  paused: true # 先停着\n  # 以后再加\n',
  "entry:\n    role: aa\n    can_send_to: [bb, cc]   # 两个\n    deliverable: 'other' # 约定\n",
  'entry: &e\n  role: aa\n  can_send_to:\n  - bb\n  - cc\n',
  'entry:\n  role: >- # 多行\n    aa\n  paused: true # 停着\n',
  'entry: # 总\n  # 头\n  role: |- # 谁\n    aa\n  # 中\n  can_send_to:\n    - bb # 二\n    - >-\n      cc\n  # 尾\n',
  'entry:\n  role: aa # 谁\n  deliverable: >-\n    other\n  can_send_to: # 派给\n    # 前\n    - bb\n    # 后\n    - cc\n',
  'entry:\n  role: !!str aa # 标签\n  can_send_to: [&x bb, cc] # 锚点\n',
]
/** 只有带那个锚点的开头才用得上。 */
const ALIASED = [
  ['', ''],
  ['entry:\n  role: aa\n  can_send_to: *lst # 引用\n', 'lst: &lst'],
  ['entry: *old # 引用\n', 'old: &old'],
  ['entry:\n  role: *who # 引用\n  paused: false\n', 'who: &who'],
] as const
const TAILS = ['', '# 后面\nmore: {x: [1, 2]} # 别动\n', '\n\n# 空两行\nmore: "a: b # 不是注释"\n']

function fileOf({ pick, next }: ReturnType<typeof random>) {
  const head = pick(HEADS)
  const [aliased, needs] = pick(ALIASED)
  let entry = aliased !== '' && head.includes(needs) ? aliased : pick(ENTRIES)
  let tail = pick(TAILS)
  if (tail === '' && next() < 0.5 && entry !== '') entry = entry.trimEnd()
  if (next() < 0.25) {
    const room = WORKSPACE_FILE_MAX_BYTES - Buffer.byteLength(head + entry + tail)
    const n = room - Math.floor(next() * 120) - 4
    if (tail !== '') tail += `# ${'x'.repeat(n)}\n`
  }
  const eol = next() < 0.2 ? '\r\n' : '\n'
  return [head, entry, tail].map((x) => x.replaceAll('\n', eol)) as [string, string, string]
}
function nextOf(
  { pick, next }: ReturnType<typeof random>,
  now: WorkspaceEntry | null,
): WorkspaceEntryNext | null {
  const how = pick(['设', '改', '暂停', '恢复', '取消', '不变'] as const)
  if (how === '取消') return null
  if (how !== '设' && now !== null) {
    const { deliverable: _old, ...rest } = now
    if (how === '暂停') return { ...rest, paused: true }
    if (how === '恢复') return { ...rest, paused: false }
    if (how === '不变') return rest
  }
  const list = ['aa', 'bb', 'cc', 'true', 'dd'].filter(() => next() < 0.5)
  return {
    role: pick(['aa', 'demo-bot', 'null', 'dd']),
    ...(list.length > 0 ? { can_send_to: list } : {}),
    ...(next() < 0.4 ? { playbook: pick(['weekly', 'other', 'on']) } : {}),
    ...(next() < 0.3 ? { paused: true } : {}),
  }
}
/** 没写的按缺省算，名单不分先后。 */
const meant = (e: WorkspaceEntry | null) =>
  e && {
    role: e.role,
    to: e.can_send_to?.toSorted() ?? null,
    deliverable: e.deliverable ?? null,
    playbook: e.playbook ?? null,
    paused: e.paused === true,
  }
const entryIn = (text: string): WorkspaceEntry | null => {
  const r = workspaceEntry.safeParse(parse(text).entry)
  return r.success ? r.data : null
}

/** 跑一遍，返回写成、没变、不收、太大各几次；哪一步不对就抛出。 */
function walk(edit: Edit) {
  const seen = { wrote: 0, same: 0, refused: 0, large: 0 }
  for (let round = 0; round < ROUNDS; round++) {
    const r = random(round + 1)
    const [head, entry, tail] = fileOf(r)
    // 两边的字节固定，只有中间这一段会变。末尾的空行跟着哪一段走都行。
    let [before, after] = [head, tail.trimStart()]
    let text = head + entry + tail
    for (let step = 0; step < STEPS; step++) {
      const now = entryIn(text)
      const next = nextOf(r, now)
      const say = (what: string) =>
        new Error(
          `第 ${round} 组第 ${step} 步${what}：${JSON.stringify(next)}\n${text.slice(0, 900)}`,
        )
      const out = edit(text, next)
      if (out === null) {
        seen.refused++
        continue
      }
      if (Bun.deepEquals(meant(now), meant(next)) && next !== null && out !== text)
        throw say('没变却动了原文')
      if (workspaceTextProblem('demo-app.yaml', out) !== null) {
        seen.large++
        if (Buffer.byteLength(out) <= WORKSPACE_FILE_MAX_BYTES) throw say('写出来读不回')
        continue
      }
      if (!Bun.deepEquals(meant(entryIn(out)), meant(next))) throw say('读出来不是要的')
      if (next === null && 'entry' in parse(out)) throw say('没拿掉')
      if (next !== null && !('entry' in parse(text))) {
        // 原来没有，新添的一段插在哪都行，两边合起来要是原来的全文。
        let at = 0
        while (at < text.length && text[at] === out[at]) at++
        ;[before, after] = [text.slice(0, at), text.slice(at)]
      }
      if (!out.startsWith(before) || !out.endsWith(after)) throw say('动了别处')
      // 总入口还在，注释就一个不少。
      if (now !== null && next !== null) {
        const notes = (t: string) => t.replace(' # 约定', '').match(/#.*/g) ?? []
        if (notes(out).join('\n') !== notes(text).join('\n')) throw say('丢了注释')
      }
      seen[out === text ? 'same' : 'wrote']++
      text = out
    }
  }
  return seen
}

test('每一步读出来都是要的，别处一个字节没变', () => {
  const seen = walk(editWorkspaceEntry)
  expect(seen.wrote).toBeGreaterThan(ROUNDS * 3)
  for (const n of Object.values(seen)) expect(n).toBeGreaterThan(10)
}, 60_000)

test.each<[string, Edit, string]>([
  [
    '没变也重写一遍',
    (text, next) =>
      next === null
        ? editWorkspaceEntry(text, null)
        : editWorkspaceEntry(editWorkspaceEntry(text, null) ?? text, next),
    '没变却动了原文',
  ],
  [
    '行尾注释顺手去掉',
    (text, next) => {
      const out = editWorkspaceEntry(text, next)
      return out === text ? out : (out?.replace(' # 谁', '') ?? null)
    },
    '丢了注释',
  ],
  [
    '恢复没写进去',
    (text, next) =>
      editWorkspaceEntry(text, next)?.replace(/paused: false/, 'paused: true') ?? null,
    '读出来不是要的',
  ],
  [
    '别处跟着改',
    (text, next) => editWorkspaceEntry(text, next)?.replace('/x', '/y') ?? null,
    '动了别处',
  ],
])(
  '故意弄坏的抓得到：%s',
  (_, edit, why) => {
    expect(() => walk(edit)).toThrow(why)
  },
  60_000,
)
