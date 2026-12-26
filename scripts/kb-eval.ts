/**
 * 知识考题：跑检索、给作答打分、自检题目（add-knowledge-finding design D5）。
 *
 *   bun scripts/kb-eval.ts search --brain <目录> --questions <文件> [--workspaces <目录>] [--show] [--json]
 *   bun scripts/kb-eval.ts score  --brain <目录> --questions <文件> --answers <文件> --verdicts <文件> [--workspaces <目录>] [--show] [--json]
 *   bun scripts/kb-eval.ts check  --brain <目录> --questions <文件> [--json]
 *
 * `--brain` 是知识库目录本身（里面有 norms/、internal/、skills/）。只读它：复制到临时目录再建索引，跑完就删。
 * 缺省只列题号；`--show` 才打印问法、返回的条目和判定的备注。
 * 退出码：0 达标或没问题，1 没达标、题目有问题或跑不下去，2 用法不对。
 */
import { existsSync, rmSync } from 'node:fs'
import { cp, mkdir, mkdtemp, readFile, stat } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { parseArgs } from 'node:util'
import {
  type KbReader,
  scanBrain,
  searchIndex,
  type TrustedEntry,
} from '../packages/core/src/index.ts'
import {
  type Answer,
  answerSchema,
  answerText,
  CAUTION,
  type EntryFact,
  type Facts,
  type Identity,
  parseLines,
  type Question,
  questionProblems,
  questionSchema,
  type Returned,
  rankOf,
  scoreAnswers,
  scoreSearch,
  searchText,
  TOP,
  type Verdict,
  verdictSchema,
} from './kb-eval-score.ts'

/** 检索会读的几个目录；外部调研、bot 存档和 git 历史不复制。 */
const COPIED = ['norms', 'internal', 'skills', 'journal'] as const

/** 建一个临时数据目录，放进知识库的副本；`dispose` 删掉它，进程中途退出也会删。 */
export async function tempCopy(
  brain: string,
  workspaces?: string,
): Promise<{ home: string; dispose: () => void }> {
  if (!COPIED.some((d) => existsSync(join(brain, d))))
    throw new Error('--brain 指的目录里没有 norms、internal 或 skills，要指到知识库目录本身')
  const root = await mkdtemp(join(tmpdir(), 'raindown-kb-eval-'))
  const dispose = () => {
    process.off('exit', dispose)
    rmSync(root, { recursive: true, force: true })
  }
  process.once('exit', dispose)
  try {
    const home = join(root, 'home')
    await mkdir(join(home, 'brain'), { recursive: true })
    for (const d of COPIED) {
      const from = join(brain, d)
      if (existsSync(from))
        await cp(from, join(home, 'brain', d), { recursive: true, verbatimSymlinks: true })
    }
    if (workspaces !== undefined)
      await cp(workspaces, join(home, 'config', 'workspaces'), { recursive: true })
    return { home, dispose }
  } catch (err) {
    dispose()
    throw err
  }
}

/** 从文件头直接读出属于哪个项目、有没有被取代或驳回，不借用检索那边的判断。 */
export function factOf(entry: TrustedEntry): EntryFact {
  const h = entry.header as { type?: unknown; status?: unknown; superseded_by?: unknown }
  return {
    workspace: entry.workspaces[0] ?? 'ws/global',
    current: h.superseded_by === undefined && !(h.type === 'decision' && h.status === 'superseded'),
    rejected: h.type === 'decision' && h.status === 'rejected',
  }
}

export async function readFacts(brain: string): Promise<Facts> {
  const scan = await scanBrain(brain)
  if (!scan.ok) throw new Error(scan.error.message)
  return new Map(scan.data.entries.map((e) => [e.id, factOf(e)]))
}

export const readerOf = (who: Identity): KbReader =>
  who.reader === 'user'
    ? { kind: 'user' }
    : {
        kind: 'role',
        principal: { id: 'kb-eval', workspaces: who.workspaces, reads_external: false, can: [] },
      }

/** 用真实检索问一题，返回完整结果。出错说明只带题号和错误码，不带问法。 */
export async function ask(home: string, q: Question, who: Identity = q) {
  const r = await searchIndex(home, { query: q.q, limit: TOP }, readerOf(who))
  if (!r.ok) throw new Error(`${q.id}：检索出错（${r.error.code}）`)
  return r.data
}

/** 一题一题问，记下返回的标识。 */
export async function askAll(home: string, questions: readonly Question[]): Promise<Returned> {
  const out = new Map<string, string[]>()
  for (const q of questions)
    out.set(
      q.id,
      (await ask(home, q)).results.map((r) => r.id),
    )
  return out
}

const USAGE = `用法：
  bun scripts/kb-eval.ts search --brain <目录> --questions <文件> [--workspaces <目录>] [--show] [--json]
  bun scripts/kb-eval.ts score  --brain <目录> --questions <文件> --answers <文件> --verdicts <文件> [--workspaces <目录>] [--show] [--json]
  bun scripts/kb-eval.ts check  --brain <目录> --questions <文件> [--json]`

class UsageError extends Error {}

function readArgs(argv: string[]) {
  let parsed: ReturnType<typeof parse>
  try {
    parsed = parse(argv)
  } catch {
    throw new UsageError('有不认识的选项，或选项后面缺了内容')
  }
  const { values, positionals } = parsed
  const command = positionals[0]
  if (positionals.length !== 1 || !['search', 'score', 'check'].includes(command ?? ''))
    throw new UsageError('要写 search、score 或 check 其中一个')
  const need = (name: 'brain' | 'questions' | 'answers' | 'verdicts'): string => {
    const v = values[name]
    if (!v) throw new UsageError(`${command} 要带 --${name}`)
    return v
  }
  return { command, values, need }
}
const parse = (argv: string[]) =>
  parseArgs({
    args: argv,
    allowPositionals: true,
    options: {
      brain: { type: 'string' },
      questions: { type: 'string' },
      workspaces: { type: 'string' },
      answers: { type: 'string' },
      verdicts: { type: 'string' },
      show: { type: 'boolean', default: false },
      json: { type: 'boolean', default: false },
    },
  })

const showQuestion = (q: Question, returned: readonly string[]): string =>
  [
    `${q.id} ${q.q}`,
    `  可接受：${q.accept.join('、') || '（没有答案）'}`,
    `  返回：${returned.join('、') || '（没有）'}`,
  ].join('\n')

export async function main(
  argv: string[],
  print: (text: string) => void = console.log,
  printError: (text: string) => void = console.error,
): Promise<number> {
  let copy: Awaited<ReturnType<typeof tempCopy>> | undefined
  try {
    const { command, values, need } = readArgs(argv)
    const brain = need('brain')
    const files = {
      questions: need('questions'),
      ...(command === 'score' ? { answers: need('answers'), verdicts: need('verdicts') } : {}),
    }
    if (!(await stat(brain).catch(() => null))?.isDirectory())
      throw new UsageError('--brain 指的目录不存在')
    const questions = parseLines(questionSchema, await readFile(files.questions, 'utf8'), '题目')
    const byId = new Map(questions.map((q) => [q.id, q]))

    if (command === 'check') {
      const problems = questionProblems(questions, await readFacts(brain))
      if (values.json) print(JSON.stringify({ questions: questions.length, problems }))
      else print(problems.length === 0 ? `${questions.length} 道题都没问题` : problems.join('\n'))
      return problems.length === 0 ? 0 : 1
    }
    if (byId.size !== questions.length) throw new Error('题号有重复，先用 check 查一遍')

    let answers: Answer[] = []
    let verdicts: Verdict[] = []
    if (files.answers !== undefined && files.verdicts !== undefined) {
      answers = parseLines(answerSchema, await readFile(files.answers, 'utf8'), '作答')
      verdicts = parseLines(verdictSchema, await readFile(files.verdicts, 'utf8'), '判定')
    }

    copy = await tempCopy(brain, values.workspaces)
    const facts = await readFacts(join(copy.home, 'brain'))
    const returned = await askAll(copy.home, questions)
    const idsOf = (id: string) => returned.get(id) ?? []

    if (command === 'search') {
      const score = scoreSearch(questions, returned, facts)
      if (values.json) {
        const each = questions.map((q) => ({
          id: q.id,
          kind: q.kind,
          rank: q.kind === 'none' ? null : rankOf(q, idsOf(q.id)),
          ...(values.show ? { q: q.q, accept: q.accept, returned: idsOf(q.id) } : {}),
        }))
        print(JSON.stringify({ ...score, questions: each }))
      } else {
        print(`${searchText(score)}\n${CAUTION}`)
        if (values.show) {
          const { missed, replaced, invisible } = score
          for (const id of new Set([...missed, ...replaced.questions, ...invisible.questions]))
            print(showQuestion(byId.get(id) as Question, idsOf(id)))
        }
      }
      return score.pass ? 0 : 1
    }

    const score = scoreAnswers(questions, returned, facts, answers, verdicts)
    const details = score.wrong.map((w) => ({
      q: byId.get(w.id) as Question,
      picks: answers.filter((a) => a.id === w.id).flatMap((a) => a.picks),
      notes: verdicts.filter((v) => v.id === w.id).flatMap((v) => (v.note ? [v.note] : [])),
    }))
    if (values.json) {
      const wrong = score.wrong.map((w, i) => {
        const d = details[i]
        return values.show && d
          ? {
              ...w,
              q: d.q.q,
              accept: d.q.accept,
              returned: idsOf(w.id),
              picks: d.picks,
              notes: d.notes,
            }
          : w
      })
      print(JSON.stringify({ ...score, wrong }))
    } else {
      print(`${answerText(score)}\n${CAUTION}`)
      if (values.show)
        for (const d of details)
          print(
            [
              showQuestion(d.q, idsOf(d.q.id)),
              `  从目录挑：${d.picks.join('、') || '（没有）'}`,
              ...d.notes.map((n) => `  备注：${n}`),
            ].join('\n'),
          )
    }
    return score.pass ? 0 : 1
  } catch (err) {
    if (err instanceof UsageError) {
      printError(`${err.message}\n${USAGE}`)
      return 2
    }
    const e = err as NodeJS.ErrnoException
    printError(e.code === 'ENOENT' ? `找不到文件：${e.path}` : e.message)
    return 1
  } finally {
    copy?.dispose()
  }
}

if (import.meta.main) {
  // 中途按停也走正常退出，把临时副本删掉。
  for (const [signal, code] of [
    ['SIGINT', 130],
    ['SIGTERM', 143],
  ] as const)
    process.once(signal, () => process.exit(code))
  process.exitCode = await main(process.argv.slice(2))
}
