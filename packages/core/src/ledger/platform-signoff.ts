import { z } from 'zod'
import { type PlatformRecord, PROGRESS_FAILURES } from '../bot-progress/types.ts'
import { sanitizeExternal } from '../provenance/sanitize.ts'
import { timestamp } from './common.ts'
import { DECISION_TEXT_MAX } from './delivery.ts'
import { redactSecrets, redactThenClip } from './redact.ts'

/**
 * 平台上的签收（add-platform-signoff D3、D4、D6）：题面怎么写、一条答复算不算本人的签收。记进账本的依据 `platformAnswer` 在 `delivery.ts`。
 * 这里只有纯函数和形状：读平台在 `bot-progress/`，写账本在交付服务。
 */

/** 等本人签收的一版结果。 */
export interface SignOffQuestion {
  task_id: string
  submission_id: string
  /** 交单的角色标识。 */
  role: string
  submitted_at: string
  prompt: string
  options: ['通过', '要改']
}

export const SIGN_OFF_OPTIONS: SignOffQuestion['options'] = ['通过', '要改']

/** 逐项核对，全过才采用：本人、那道题、先后、当前、答案不为空。 */
export const SIGN_OFF_CHECKS = ['owner', 'question', 'order', 'current', 'answer'] as const
export type SignOffCheck = (typeof SIGN_OFF_CHECKS)[number]

export type SignOffDecision = { kind: 'accept' } | { kind: 'return'; reason: string }
export interface SignOffJudgement {
  checks: Record<SignOffCheck, boolean>
  /** 全过才有。 */
  decision: SignOffDecision | null
}

/** 目标取第一行前多少个字。 */
const GOAL_SHOWN = 40
const LINE_BREAK = /\r\n|[\r\n\u2028\u2029]/

/**
 * 题面；发题面和核对共用。任务目标的第一行里像有密钥时不给（null）：遮过的题面认不出是哪张任务，
 * 不遮就把密钥发到了平台上。
 */
export function signOffPrompt(t: {
  task_id: string
  goal: string
  /** 这是任务的第几份结果单，作废的也占号。 */
  version: number
  /** 必须核的规范里有几条没核过，缺省没有；说不出几条为 null。 */
  unchecked?: number | null
}): string | null {
  const [first = '', ...rest] = t.goal.trim().split(LINE_BREAK)
  // 先统一写法：同一个字的两种编码不算不可见字符。
  const line = first.normalize('NFC')
  // 截断之前先看：截断处切开的密钥认不出来。带不可见字符的也不给，平台上抄不出一样的题面。
  if (redactSecrets(sanitizeExternal(line)) !== line) return null
  const chars = [...line.trimEnd()]
  const cut = chars.length > GOAL_SHOWN || rest.length > 0
  const goal = chars.slice(0, GOAL_SHOWN).join('')
  const { unchecked = 0 } = t
  const norms =
    unchecked === null
      ? '，建任务时读不到知识库，规范没核过'
      : unchecked === 0
        ? ''
        : `，有 ${unchecked} 条规范没核过`
  const prompt = `签收 Raindown 任务 ${t.task_id} 第 ${t.version} 版结果（${cut ? '目标开头' : '目标'}：「${goal}」）${norms}，可以通过吗？`
  return redactSecrets(prompt) === prompt ? prompt : null
}

/**
 * 先交单、再提问、再答复，答复不晚于 `now`；核对和账本共用。时间按账本的格式收，格式不对、
 * 或落在同一毫秒，都算证明不了先后。
 */
export function signOffInOrder(t: {
  submitted_at: string
  asked_at: string
  answered_at: string
  now: number
}): boolean {
  const times = [t.submitted_at, t.asked_at, t.answered_at]
  if (!times.every((at) => timestamp.safeParse(at).success)) return false
  const [submitted, asked, answered] = times.map((at) => Date.parse(at)) as [number, number, number]
  return submitted < asked && asked < answered && answered <= t.now
}

const samePrompt = (a: string, b: string): boolean =>
  a.normalize('NFC').trim() === b.normalize('NFC').trim()

/** 整句只有这几种说法算通过，至多带一个句号或叹号。 */
const YES = /^(?:通过|同意|可以|没问题|好的|OK)[。.！!]?$/i
const CHANGES_WANTED = '在平台上选了要改，具体意见见平台'

const sameOptions = (options: PlatformRecord['questions'][number]['options']): boolean =>
  options.length === SIGN_OFF_OPTIONS.length &&
  options.every((o, i) => o.label === SIGN_OFF_OPTIONS[i] && !o.extra)

/** 核对一条答复。`current`：这一版此刻仍在等本人签收。 */
export function judgeSignOff(
  q: SignOffQuestion,
  ask: PlatformRecord,
  answer: PlatformRecord,
  o: { current: boolean; now: number },
): SignOffJudgement {
  const question = ask.questions.length === 1 ? ask.questions[0] : undefined
  const text = answer.text?.trim() ?? ''
  const checks: SignOffJudgement['checks'] = {
    owner: answer.by_owner,
    question:
      answer.answers === ask.id &&
      question !== undefined &&
      samePrompt(question.prompt, q.prompt) &&
      sameOptions(question.options),
    order: signOffInOrder({
      submitted_at: q.submitted_at,
      asked_at: ask.at,
      answered_at: answer.at,
      now: o.now,
    }),
    current: o.current,
    answer: text !== '',
  }
  if (!SIGN_OFF_CHECKS.every((c) => checks[c])) return { checks, decision: null }
  if (YES.test(text)) return { checks, decision: { kind: 'accept' } }
  return {
    checks,
    decision: {
      kind: 'return',
      reason:
        text === SIGN_OFF_OPTIONS[1] ? CHANGES_WANTED : redactThenClip(text, DECISION_TEXT_MAX),
    },
  }
}

export const PLATFORM_SIGN_OFF_STATES = [
  'looking',
  'asked',
  'waiting_evidence',
  'confirming',
  'evidence_failed',
] as const

/** 为什么还没读到末尾：读平台的各种原因，加上记录的时间比这台电脑快。 */
export const PLATFORM_SIGN_OFF_PROBLEMS = [...PROGRESS_FAILURES, 'clock_ahead'] as const
export type PlatformSignOffProblem = (typeof PLATFORM_SIGN_OFF_PROBLEMS)[number]

/** 一张等签收的任务，平台那边此刻怎么样（给网页和命令行）。 */
export interface PlatformSignOffStatus {
  platform: string
  last_read_at: string | null
  problem: PlatformSignOffProblem | null
  state: (typeof PLATFORM_SIGN_OFF_STATES)[number]
}
export const platformSignOffStatus = z
  .strictObject({
    platform: z.string().meta({ description: '平台的名字' }),
    last_read_at: timestamp
      .nullable()
      .meta({ description: '最后一次把记录读到末尾是几点；还没有过为 null' }),
    problem: z
      .enum(PLATFORM_SIGN_OFF_PROBLEMS)
      .nullable()
      .meta({ description: '最近一次没读成、没读完的原因；没有为 null' }),
    state: z.enum(PLATFORM_SIGN_OFF_STATES).meta({
      description:
        'looking 还没找到那道题；asked 问了、等本人答；waiting_evidence 本人说通过，等中枢查完；confirming 本人说通过，中枢也查通过了，等再读一遍平台；evidence_failed 本人说通过，但中枢查的没通过',
    }),
  })
  .meta({
    description: '在 bot 的平台上签收：现在到哪一步了',
  }) satisfies z.ZodType<PlatformSignOffStatus>
