import { createHash } from 'node:crypto'
import { isDeepStrictEqual } from 'node:util'
import { ruleOpensIn } from '../automation/config.ts'
import { scheduleText } from '../automation/describe.ts'
import { type RulePage, rulePageOf, rulePageProblem } from '../automation/page.ts'
import type { AutomationRule } from '../automation/schema.ts'
import { HUB_PROBE_CHECKER_ID } from '../deliverables/checkers.ts'
import { canonicalJson } from '../deliverables/version.ts'
import { flowPersonName } from '../flows/person-name.ts'
import { staff } from '../flows/staff.ts'
import type { GraphStep, StepGive } from '../flows/steps.ts'
import type { GitOptions } from '../git.ts'
import { raindownPaths } from '../home.ts'
import {
  readPrincipalsForAutomation,
  readPrincipalsNow,
  workspaceRefsSync,
} from '../principals/load.ts'
import { hasActCapability } from '../principals/types.ts'
import { ok, type Result } from '../result.ts'
import { switchedOn } from '../schema/workspace.ts'
import { GLOBAL_WORKSPACE_REF } from '../search/visibility.ts'
import { readSourceSync } from '../sources/load.ts'
import { allWorkspaceItems, readWorkspaceEntrySync } from '../workspace-entry.ts'
import { kbFilePath } from './diff.ts'
import { readAddedAt, readFileAt, readHeadCommit } from './git-read.ts'
import { IMPACT_USES, type PlaybookImpact } from './impact.ts'
import { classifyEntryId } from './paths.ts'
import { type Playbook, playbookProblemText } from './playbook.ts'

/**
 * 把 `id` 改成 `after` 会影响哪里（add-playbook-flows F3）；不是技能、没有哪里在用为 null。`commit` 是按哪个提交算，
 * 缺省当前提交。
 */
export async function readPlaybookImpact(
  home: string,
  id: string,
  after: string | null,
  opts: { git?: GitOptions; commit?: string | null } = {},
): Promise<Result<PlaybookImpact | null>> {
  if (classifyEntryId(id)?.kind !== 'skill') return ok(null)
  const page = id.slice('skills/'.length)
  const using = allWorkspaceItems(home).flatMap((ws) => {
    const at = Object.hasOwn(ws.playbooks, page) ? ws.playbooks[page] : undefined
    const byDefault = readWorkspaceEntrySync(home, ws.ref)?.entry?.playbook === page
    return at === undefined && !byDefault ? [] : [{ ws, at, byDefault }]
  })
  const rules = readPrincipalsForAutomation(home, workspaceRefsSync(home)).flatMap((r) =>
    (r.ok ? (r.principal.automation ?? []) : r.automation)
      .filter((rule) => rule.then.playbook === page)
      .map((rule) => ({ role: r.id, rule })),
  )
  if (using.length === 0 && rules.length === 0) return ok(null)

  const { brain } = raindownPaths(home)
  const head = opts.commit === undefined ? await readHeadCommit(brain, opts.git) : ok(opts.commit)
  if (!head.ok) return head
  const commit = head.data
  const file =
    commit === null ? null : await readFileAt(brain, { commit }, kbFilePath(id), opts.git)
  if (file !== null && !file.ok && file.error.code !== 'not_found') return file
  const current = file?.ok ? file.data.text : null
  // 现在没有这一页：以前打开的开关对重建的不算数（`switchedOn`）。
  let added: number | null = Number.POSITIVE_INFINITY
  if (commit !== null && current !== null && using.some((u) => u.at !== undefined)) {
    const read = await readAddedAt(brain, commit, kbFilePath(id), opts.git)
    if (!read.ok) return read
    added = read.data
  }
  const [was, now] = [current, after].map((text) =>
    text === null ? null : rulePageOf(home, id, text),
  ) as [RulePage | null, RulePage | null]
  const { principals: roles } = readPrincipalsNow(home)
  const refs = workspaceRefsSync(home)
  const sourceOf = ({ when }: AutomationRule) =>
    when.on === 'data' ? readSourceSync(home, when.source, refs) : null
  const person = (role: string) => ({ id: role, name: flowPersonName(roles, role) })
  const projects = using.flatMap(({ ws, at, byDefault }) => {
    const on = {
      auto: switchedOn(at?.auto, added),
      entry: switchedOn(at?.entry, added),
      default: byDefault,
    }
    const uses = IMPACT_USES.filter((u) => on[u])
    if (uses.length === 0) return []
    const posts = postsOf(now?.book ?? null)
    return [
      {
        ws,
        shown: {
          workspace: ws.ref,
          uses,
          people: posts.map((post) => ({
            post,
            who: (Object.hasOwn(ws.posts, post) ? (ws.posts[post] as string[]) : []).map(person),
          })),
          problems: projectProblems(now, ws, uses, roles),
        },
      },
    ]
  })
  if (projects.length === 0 && rules.length === 0) return ok(null)

  const shownRules = rules.map(({ role, rule }) => {
    const owner = roles.find((r) => r.id === role)
    const why =
      owner === undefined
        ? '这个角色现在用不了'
        : rulePageProblem(page, rule.then.open, now, owner, ruleOpensIn(rule, sourceOf(rule)))
    return { role: person(role), rule: rule.id, problems: why === null ? [] : [why] }
  })
  const held = new Set(projects.flatMap(({ ws }) => Object.values(ws.posts).flat()))
  const seen = createHash('sha256')
    .update(
      canonicalJson({
        projects: projects.map(({ ws, shown }) => ({
          ref: ws.ref,
          uses: shown.uses,
          posts: ws.posts,
          broken: ws.problems.filter((p) => p.section === 'posts').map((p) => p.message),
        })),
        rules: rules.map(({ role, rule }) => ({ role, id: rule.id, when: rule.when.on })),
        roles: [...new Set([...held, ...rules.map((r) => r.role)])].sort().map((role) => {
          const r = roles.find((x) => x.id === role)
          return r === undefined
            ? { id: role }
            : {
                id: role,
                workspaces: r.workspaces,
                act: hasActCapability(r.can),
                external: r.reads_external,
                model: r.model ?? null,
              }
        }),
      }),
    )
    .digest('hex')
    .slice(0, 16)
  const everyOf = (side: RulePage | null) => {
    const every = side?.book?.graph?.every ?? null
    return every === null ? null : scheduleText(every)
  }
  return ok({
    seen,
    every: { before: everyOf(was), after: everyOf(now) },
    changes: changesOf(was?.book ?? null, now?.book ?? null),
    projects: projects.map((p) => p.shown),
    rules: shownRules,
  })
}

const postsOf = (book: Playbook | null): string[] => [
  ...new Set(book?.graph?.steps.map((s) => s.post) ?? (book?.post == null ? [] : [book.post])),
]

function projectProblems(
  now: RulePage | null,
  ws: ReturnType<typeof allWorkspaceItems>[number],
  uses: readonly (typeof IMPACT_USES)[number][],
  roles: ReturnType<typeof readPrincipalsNow>['principals'],
): string[] {
  if (now === null) return ['这一页没有了']
  if (now.workspace !== GLOBAL_WORKSPACE_REF && now.workspace !== ws.ref)
    return [`这一页改成只属于项目 ${now.workspace} 了`]
  if (now.book === null) return ['这一页没有“怎么跑”了，不能用来开活']
  if (now.book.problems.length > 0)
    return [`“怎么跑”写坏了：${now.book.problems.map(playbookProblemText).join('；')}`]
  const { graph, post } = now.book
  const out: string[] = []
  if (uses.includes('auto') && (graph === null || graph.every === null))
    out.push('没写什么时候开始（every），不会自己开始')
  if (uses.includes('default') && graph !== null)
    out.push('写了 steps 或 every 的，不能当总入口派活的默认做法')
  if (graph === null) {
    if (uses.includes('entry')) {
      if (post === null) out.push('没写由哪个岗位做（post），总入口不能用它开工')
      else if (!Object.hasOwn(ws.posts, post)) out.push(`岗位 ${post} 还没有人`)
    }
    return out
  }
  const pages = Object.fromEntries(
    graph.steps.map((s) => [
      s.id,
      now.needs.filter((n) => n === now.needs[0] || s.reads.includes(n.id)),
    ]),
  )
  const { problems } = staff(graph, {
    workspace: ws.ref,
    posts: ws.posts,
    broken: ws.problems,
    roles,
    pages,
  })
  return [...out, ...problems.map((p) => p.message)]
}

// ---------- 要交的和检查变了什么 ----------

interface Shape {
  opens: Playbook['opens']
  /** 单步的只有一项，`id` 为 null。 */
  steps: (Pick<GraphStep, 'copies' | 'after'> & {
    id: string | null
    kind: string
    post: string | null
    goal: string | null
    gives: readonly StepGive[]
    rest: unknown
  })[]
  confirm: boolean
  probe: string | null
  acts: readonly string[]
  result: string | null
  expect: string | null
}

function shapeOf(book: Playbook | null): Shape | null {
  if (book === null) return null
  if (book.graph !== null) {
    const { steps, confirm, result, expect } = book.graph
    const one = steps.length === 1
    return {
      opens: 'run',
      steps: steps.map(
        ({ id, kind, post, goal, gives, copies, after, reads: _reads, ...rest }) => ({
          ...{
            id: one ? null : id,
            kind,
            post,
            goal: one ? null : goal,
            gives,
            copies,
            after,
            rest,
          },
        }),
      ),
      confirm: confirm !== null,
      probe: null,
      acts: [],
      result: one ? null : result,
      expect: expect === null ? null : `${expect.field} 是“${expect.value}”`,
    }
  }
  if (book.deliverable === null) return null
  const { name, spec } = book.deliverable
  const must = new Set(
    spec.checks.flatMap((c) =>
      c.checker === 'required_fields' ? (c.params as { fields: string[] }).fields : [],
    ),
  )
  const probe = spec.checks.find((c) => c.checker === HUB_PROBE_CHECKER_ID)
  return {
    opens: 'task',
    steps: [
      {
        ...{ id: null, kind: name, post: book.post, goal: null, copies: 1, after: [], rest: {} },
        gives: spec.fields.map((f) => (must.has(f.name) ? { ...f, required: true as const } : f)),
      },
    ],
    confirm: spec.checks.some((c) => c.checker === 'human_confirm'),
    probe: (probe?.params as { source: string } | undefined)?.source ?? null,
    acts: spec.acts ?? [],
    result: null,
    expect: null,
  }
}

function changesOf(before: Playbook | null, after: Playbook | null): string[] {
  const [a, b] = [shapeOf(before), shapeOf(after)]
  if (b === null) return a === null ? [] : ['不能再用来开活']
  if (a === null) return ['现在能用来开活']
  const out: string[] = []
  if (a.opens !== b.opens)
    out.push(b.opens === 'run' ? '从建一张任务改成开一次运行' : '从开一次运行改成建一张任务')
  const prefix = (id: string | null) => (id === null ? '' : `${id} 这一步：`)
  // 都只有一步时对着比，不管那一步叫什么。
  const single = a.steps.length === 1 && b.steps.length === 1
  const find = (all: Shape['steps'], id: string | null) =>
    single ? all[0] : all.find((s) => s.id === id)
  if (!single) {
    const names = (x: Shape, y: Shape) =>
      x.steps.filter((s) => s.id !== null && find(y.steps, s.id) === undefined).map((s) => s.id)
    const [gone, more] = [names(a, b), names(b, a)]
    if (gone.length > 0)
      out.push(`去掉了 ${gone.join('、')} 这${gone.length === 1 ? '一' : '几'}步`)
    if (more.length > 0) out.push(`多了 ${more.join('、')} 这${more.length === 1 ? '一' : '几'}步`)
  }
  for (const s of b.steps) {
    const old = find(a.steps, s.id)
    if (old === undefined) continue
    const say = (text: string) => out.push(`${prefix(s.id)}${text}`)
    if (old.kind !== s.kind) say(`活的种类从 ${old.kind} 改成 ${s.kind}`)
    if (old.goal !== s.goal && old.goal !== null && s.goal !== null) say(`要做的改成“${s.goal}”`)
    if (old.copies !== s.copies) say(`从 ${old.copies} 份改成 ${s.copies} 份`)
    if (!isDeepStrictEqual(old.after, s.after))
      say(s.after.length === 0 ? '改成一开始就做' : `改成接在 ${s.after.join('、')} 后面`)
    if (!isDeepStrictEqual(old.rest, s.rest)) say('核对和退回的要求改了')
    for (const g of old.gives)
      if (!s.gives.some((x) => x.name === g.name)) say(`不用再交${giveName(g)}`)
    for (const g of s.gives) {
      const was = old.gives.find((x) => x.name === g.name)
      if (was === undefined) say(`多交${giveName(g)}${g.required ? '，必填' : ''}`)
      else if (!isDeepStrictEqual(was, g)) {
        const [{ required: m, ...x }, { required: n, ...y }] = [was, g]
        if (m !== n) say(`${giveName(g)}改成${n ? '必填' : '可以不填'}`)
        if (!isDeepStrictEqual(x, y)) say(`${giveName(g)}的要求改了`)
      }
    }
  }
  if (a.confirm !== b.confirm) out.push(b.confirm ? '走完前要给你看一次' : '不用再给你看')
  if (a.probe !== b.probe)
    out.push(b.probe === null ? '不再由 Raindown 取证' : `由 Raindown 从 ${b.probe} 取证`)
  if (!isDeepStrictEqual(a.acts, b.acts))
    out.push(b.acts.length === 0 ? '不再有要你点头的动作' : `要你点头的动作：${b.acts.join('、')}`)
  if (a.result !== b.result && b.result !== null) out.push(`最后结果改成 ${b.result} 这一步的`)
  if (a.expect !== b.expect)
    out.push(b.expect === null ? '不再写什么算符合预期' : `符合预期改成 ${b.expect}`)
  return out
}

const giveName = (g: StepGive): string => `“${g.label}”`
