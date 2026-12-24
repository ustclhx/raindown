import {
  type AnswersRegistration,
  type BotAnswersConfig,
  type CheckBotAnswersData,
  type CheckBotAnswersRequest,
  confirmAnswers,
  fail,
  judgeSignOff,
  ok,
  type PlatformRecord,
  type ProgressFailureReason,
  parseRoleActor,
  type Result,
  readAnswersRegistration,
  readRecords,
  recordsBudget,
  recordsFailureText,
  redactSecrets,
  SIGN_OFF_OPTIONS,
  type SignOffQuestion,
  signOffPrompt,
  taskNotFound,
} from '@raindown/core'
import type { LedgerStore } from '../ledger/store.ts'
import type { HubLogger } from '../server/maintenance.ts'
import { hubStopping, safely } from './errors.ts'
import type { HubBotArchive } from './service.ts'

/**
 * 试读本人在平台上的答复、确认启用（add-platform-signoff D4、D7）：读一个事项的全部记录，逐条列出各项核对过没过。
 * 从不签收、不写账本；唯一会写的是带 `confirm` 时登记文件里的确认标记。
 */

type Ledger = Pick<
  LedgerStore,
  'getTask' | 'pendingSubmission' | 'taskSubmissions' | 'submissionSettlement' | 'taskObservation'
>

export interface AnswersCheckDeps {
  home: string
  ledger: Ledger
  /** 停机时等它做完。 */
  track: HubBotArchive['track']
  /** 停机时中止在途的命令。 */
  signal: AbortSignal
  now: () => number
  logger: Pick<HubLogger, 'info'>
}

export type CheckAnswers = (
  id: string,
  request: CheckBotAnswersRequest,
) => Promise<Result<CheckBotAnswersData>>

export function createAnswersCheck(deps: AnswersCheckDeps): CheckAnswers {
  const { home, ledger, now } = deps

  async function check(
    id: string,
    { task, item, confirm }: CheckBotAnswersRequest,
  ): Promise<Result<CheckBotAnswersData>> {
    if (confirm !== undefined && (task === undefined || item === undefined)) {
      return fail(
        'usage',
        'invalid_arguments',
        '确认启用要和 --task、--item 一起写：会再核对一遍，逐项都过才启用',
      )
    }
    const found = await safely('other', async () => readAnswersRegistration(home, id))
    if (!found.ok) return found
    const { bot, state, digest } = found.data
    if (confirm !== undefined) {
      const refused = confirmProblem(found.data, confirm)
      if (refused !== null) return refused
    }
    if (task !== undefined && ledger.getTask(task) === null) {
      return taskNotFound(task)
    }
    const data = (over: Partial<CheckBotAnswersData>) =>
      ok<CheckBotAnswersData>({
        state,
        digest,
        question: null,
        answers: [],
        problem: null,
        ...over,
      })

    const config = bot.progress?.answers
    if (config === undefined) return data({ problem: '登记里没有写答复从哪读（progress.answers）' })
    if (task === undefined) return data({})
    const asked = questionOf(ledger, task, bot.roles)
    if (typeof asked === 'string') {
      return confirm === undefined ? data({ problem: asked }) : notConfirmed(asked)
    }
    const question = {
      task_id: asked.task_id,
      submission_id: asked.submission_id,
      prompt: asked.prompt,
      options: [...asked.options],
    }
    if (item === undefined) return data({ question })

    const read = await readToEnd(config, item, deps.signal)
    if (!read.ok) {
      if (read.reason === 'stopped') return hubStopping()
      const problem = recordsFailureText(read.reason)
      return confirm === undefined ? data({ question, problem }) : notConfirmed(problem)
    }
    // 读的这段时间里可能换了版、有了结论。
    const current = ledger.pendingSubmission(task)?.submission_id === asked.submission_id
    const answers = judged(asked, read.records, { current, now: now() })
    const problem =
      answers.length > 0
        ? null
        : `读完了，${read.records.length} 条记录里没有一条是答题。要是你在平台上答过，请对照命令的输出改 answers.fields 里的 answers`
    if (confirm === undefined) return data({ question, answers, problem })

    // 同一道题答了几次，算最后一次（D4）；别人答的、答别的题的不影响。
    const last = answers.findLast((a) => a.checks.owner && a.checks.question)
    if (last?.decision == null) {
      return notConfirmed(problem ?? '这个事项里你最后一次答的，没有逐项都过')
    }
    const done = await safely('other', () => confirmAnswers({ home }, id, confirm, new Date(now())))
    if (!done.ok) return done
    if (state !== 'on') deps.logger.info('bot 的平台签收启用了', { bot: id })
    return data({ state: done.data.state, question, answers })
  }

  return (id, request) => deps.track(() => check(id, request))
}

const notConfirmed = (why: string): Result<never> =>
  fail('failure', 'answers_not_enabled', `没有启用：${why}。先不带 --confirm 看一遍逐项结果`)

/** 不用读平台就知道不能启用的。登记此刻的样子写标记时在锁里再核一遍。 */
function confirmProblem(found: AnswersRegistration, digest: string): Result<never> | null {
  if (found.digest === null) return notConfirmed('登记里没有写答复从哪读（progress.answers）')
  if (found.clash !== null) {
    return notConfirmed(`角色 ${found.clash.role} 同时对应 bot ${found.clash.bot}`)
  }
  if (found.digest !== digest) {
    return fail(
      'failure',
      'answers_not_enabled',
      '这份登记和你试读时的不一样了，没有启用。请重新试读一遍，再用新的摘要确认',
    )
  }
  return null
}

/** 这张任务此刻该在平台上问的题；给不出时是原因。 */
function questionOf(
  ledger: Ledger,
  taskId: string,
  roles: readonly string[],
): SignOffQuestion | string {
  const goal = ledger.getTask(taskId)?.contract.goal
  const pending = ledger.pendingSubmission(taskId)
  if (
    goal === undefined ||
    pending === null ||
    ledger.submissionSettlement(taskId, pending.submission_id)?.outcome !== 'owner'
  ) {
    return '这张任务现在没有在等你签收的结果'
  }
  if (ledger.taskObservation(taskId)?.external !== null) {
    return '这张任务含外部内容，只能在 Raindown 里签收'
  }
  const role = parseRoleActor(pending.submitted_by)
  if (role === null || !roles.includes(role)) return '这一版不是这个 bot 对应的角色交的'
  // 版号按全部结果单数，作废的也占号（D3）。
  const version =
    ledger.taskSubmissions(taskId).findIndex((s) => s.submission_id === pending.submission_id) + 1
  const prompt = signOffPrompt({ task_id: taskId, goal, version })
  if (prompt === null) return '任务目标的第一行像是有密钥或看不见的字符，给不出题面'
  return {
    task_id: taskId,
    submission_id: pending.submission_id,
    role,
    submitted_at: pending.submitted_at,
    prompt,
    options: SIGN_OFF_OPTIONS,
  }
}

/** 从头读到空的一页；给出读过的记录就是没有往前走，算没读成。 */
async function readToEnd(
  config: BotAnswersConfig,
  item: string,
  signal: AbortSignal,
): Promise<{ ok: true; records: PlatformRecord[] } | { ok: false; reason: ProgressFailureReason }> {
  const budget = recordsBudget(signal)
  const records = new Map<string, PlatformRecord>()
  let after: string | null = null
  for (;;) {
    const page = await readRecords(config, item, after, budget)
    if (!page.ok) return page
    if (page.records.length === 0) return { ok: true, records: [...records.values()] }
    for (const record of page.records) {
      if (records.has(record.id)) return { ok: false, reason: 'cursor_invalid' }
      records.set(record.id, record)
      after = record.id
    }
  }
}

const NO_ASK: PlatformRecord = {
  id: '',
  at: '',
  by_owner: false,
  questions: [],
  answers: null,
  text: null,
}

/** 逐条核对答复，按先后。同一道题问了第二遍，只认第一遍的（D5）。 */
function judged(
  q: SignOffQuestion,
  records: readonly PlatformRecord[],
  o: { current: boolean; now: number },
): CheckBotAnswersData['answers'] {
  const first = records.find((r) => judgeSignOff(q, r, { ...r, answers: r.id }, o).checks.question)
  return records.flatMap((answer) => {
    if (answer.answers === null) return []
    const ask = records.find((r) => r.id === answer.answers)
    const about = ask === undefined ? NO_ASK : ask === first ? ask : { ...ask, questions: [] }
    const { checks, decision } = judgeSignOff(q, about, answer, o)
    return [
      {
        ask: redactSecrets(answer.answers),
        answer: redactSecrets(answer.id),
        at: answer.at,
        checks,
        decision: decision?.kind ?? null,
      },
    ]
  })
}
