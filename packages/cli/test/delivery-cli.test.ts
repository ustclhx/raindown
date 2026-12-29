import { afterEach, beforeEach, describe, expect, test } from 'bun:test'
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import {
  invokeOperation,
  raindownPaths,
  raindownReportOp,
  taskCreateDeliveryOp,
  taskListOp,
  taskShowOp,
} from '@raindown/core'
import { type LedgerStore, openLedger, type RunningHub, runHub } from '@raindown/hub'
import { askedSeq } from '../../hub/test/asked-seq.ts'
import { oldSpecTask, specPage } from '../../hub/test/brain-pages.ts'
import { callJson, connect, initTempHome } from '../../mcp/test/helpers.ts'
import { commands } from '../src/commands/index.ts'
import { runCli } from '../src/run.ts'
import { useIsolatedEnv } from './isolated-env.ts'

// 清空并还原会改变请求去向的环境（身份、中枢地址、令牌），测试只用临时数据目录和临时中枢。
useIsolatedEnv()

/**
 * 交付任务经命令行与 MCP 的联测（add-delivery-tasks 第 5B 节）：真实中枢（临时数据目录、临时端口）、
 * 真实命令行入口与真实 MCP 服务。命令行默认身份是使用者本人；MCP 会话用 agent 身份，
 * 中枢按身份拒绝（本期交付任务只有本人能建、领、交、签）。
 */

const WS = 'ws/product-app'

/** 要求两项都填的做法。 */
const TWO_FIELDS_YAML = `title: 两项必填
fields:
  - name: output
    label: 产出在哪
    type: text
  - name: link
    label: 链接
    type: text
checks:
  - checker: required_fields
    params:
      fields: [output, link]
  - checker: human_confirm
`

/** 疑似密钥的证据网址：运行时拼出来，避免密钥扫描误报。 */
const tokenUrl = () =>
  `https://example.com/report?${['access', 'token'].join('_')}=${'Zx9'.repeat(12)}`

// biome-ignore lint/suspicious/noExplicitAny: 命令行 JSON 输出的形状随命令而变，测试里逐层读取并断言
type Doc = { ok: boolean; data?: any; error?: { code: string; message: string; details?: any } }

let home: string
let hub: RunningHub | undefined
let ledger: LedgerStore | undefined
let savedHome: string | undefined
const temp: string[] = []

beforeEach(async () => {
  home = await initTempHome('raindown-delivery-cli-')
  specPage({ home, workspace: WS }, 'two', TWO_FIELDS_YAML)
  mkdirSync(join(raindownPaths(home).config, 'principals'), { recursive: true })
  writeFileSync(
    join(raindownPaths(home).config, 'principals/bot.yaml'),
    `name: 自动评审\nkind: automated\nowner: user\nworkspaces: [${WS}]\ncan: []\n`,
  )
  savedHome = process.env.RAINDOWN_HOME
  process.env.RAINDOWN_HOME = home
  const started = await runHub({
    home,
    port: 0,
    logger: { info() {}, warn() {}, error() {} } as never,
  })
  if (!started.ok) throw new Error(started.error.message)
  hub = started.data
  await writeFile(raindownPaths(home).hubConfig, `port: ${hub.port}\n`)
  ledger = await openLedger(raindownPaths(home).ledgerDb)
})
afterEach(async () => {
  ledger?.close()
  ledger = undefined
  await hub?.stop()
  hub = undefined
  if (savedHome === undefined) delete process.env.RAINDOWN_HOME
  else process.env.RAINDOWN_HOME = savedHome
  rmSync(join(home, '..'), { recursive: true, force: true })
  for (const dir of temp.splice(0)) rmSync(dir, { recursive: true, force: true })
})

const store = () => ledger as LedgerStore
const lastSeq = () => store().latestEvent()?.seq ?? 0
const status = (id: string) => store().getTask(id)?.status

/** 以 `--json` 运行命令行，返回退出码与 JSON 文档。 */
async function cli(...args: string[]): Promise<{ exit: number; doc: Doc; stderr: string }> {
  const out = await runCli([...args, '--json'], commands)
  return { exit: out.exitCode, doc: JSON.parse(out.stdout), stderr: out.stderr }
}
/** 给人看的输出。 */
const human = (...args: string[]) => runCli(args, commands)

/** 建一张要使用者亲自看的任务：交了停在等验收，签收与退回的用例都靠它。 */
async function newTask(goal = '整理周报', ...extra: string[]): Promise<string> {
  const r = await cli('task', 'new', goal, '--workspace', WS, '--sign-off', ...extra)
  expect(r.exit).toBe(0)
  return r.doc.data.task.id
}
async function claim(id: string): Promise<string> {
  const r = await cli('task', 'claim', id)
  expect(r.exit).toBe(0)
  return r.doc.data.claim.claim_id
}
/** 把上报内容写成文件，经 `raindown report --file` 交上去。 */
function reportFile(body: Record<string, unknown>): string {
  const dir = mkdtempSync(join(tmpdir(), 'raindown-report-'))
  temp.push(dir)
  const file = join(dir, 'result.json')
  writeFileSync(file, JSON.stringify(body))
  return file
}
const report = (body: Record<string, unknown>) => cli('report', '--file', reportFile(body))
const ready = (id: string, claimId: string, over: Record<string, unknown> = {}) => ({
  id,
  claim_id: claimId,
  status: 'ready',
  summary: '周报整理好了',
  fields: { output: 'docs/weekly.md', evidence: ['commit:abc1234'] },
  ...over,
})
async function submitted(id: string, claimId: string, over: Record<string, unknown> = {}) {
  const r = await report(ready(id, claimId, over))
  expect(r.exit).toBe(0)
  return r.doc.data.submission.submission_id as string
}

describe('建任务与领取', () => {
  test('使用者建任务、领取；agent 能看到工具但建、领、取消都得 user_only，不写事件', async () => {
    const out = await human('task', 'new', '整理', '本周', '周报', '--workspace', WS)
    expect(out.exitCode).toBe(0)
    expect(out.stdout).toContain('已建好交付任务')
    expect(out.stdout).toContain('目标：整理 本周 周报')
    expect(out.stdout).toContain('交付约定：通用交付（general）')
    const id = store().listTasks({ limit: -1 })[0]?.id as string
    expect(out.stdout).toContain(`raindown task claim ${id}`)
    expect(store().getTask(id)).toMatchObject({
      status: 'queued',
      created_by: 'user',
      contract: { kind: 'delivery', owner: 'user', deliverable: 'general' },
    })

    // agent 建任务：claude 会话能看到 task_create，调用得 user_only，没有新事件、没有新任务。
    const claude = await connect({ actor: 'claude', home })
    const codex = await connect({ actor: 'codex', home })
    try {
      expect((await claude.listTools()).tools.map((t) => t.name)).toEqual(
        expect.arrayContaining(['task_create', 'task_claim']),
      )
      let seq = lastSeq()
      const made = await callJson(claude, 'task_create', { goal: 'agent 建的', workspace: WS })
      expect(made.doc).toMatchObject({ ok: false, error: { code: 'user_only' } })
      expect(lastSeq()).toBe(seq)
      expect(store().listTasks({ limit: -1 })).toHaveLength(1)

      // agent 领取：codex 会话 task_claim 得 user_only，任务仍待领。
      const taken = await callJson(codex, 'task_claim', { id })
      expect(taken.doc).toMatchObject({ ok: false, error: { code: 'user_only' } })
      expect(status(id)).toBe('queued')
      expect(lastSeq()).toBe(seq)

      // 使用者不写编号：用法错误，提示要写任务编号，账本不变。
      const bare = await cli('task', 'claim')
      expect([bare.exit, bare.doc.error?.code]).toEqual([2, 'invalid_arguments'])
      expect(bare.doc.error?.message).toContain('任务编号')
      expect(lastSeq()).toBe(seq)

      // 使用者领取。
      const claimed = await human('task', 'claim', id)
      expect(claimed.exitCode).toBe(0)
      expect(claimed.stdout).toContain('已领取')
      const active = store().activeClaim(id)
      expect(active).toMatchObject({ claimant: 'user', state: 'active' })
      expect(claimed.stdout).toContain(`领取编号：${active?.claim_id}`)
      expect(status(id)).toBe('running')
      // 再领一次：返回现有领取，不写事件。
      seq = lastSeq()
      const again = await cli('task', 'claim', id)
      expect(again.doc.data).toMatchObject({
        claimed: false,
        claim: { claim_id: active?.claim_id },
      })
      expect(lastSeq()).toBe(seq)

      // agent 取消交付任务：user_only，任务照旧进行。
      const cancelled = await callJson(claude, 'task_cancel', { id })
      expect(cancelled.doc).toMatchObject({ ok: false, error: { code: 'user_only' } })
      expect(status(id)).toBe('running')
      expect(lastSeq()).toBe(seq)
    } finally {
      await claude.close()
      await codex.close()
    }
  }, 30_000)
})

describe('交结果单', () => {
  test('缺两项：退出码 1，逐行列出两个问题，状态不变；--json 有结构化问题', async () => {
    const id = await newTask('两项都要填', '--playbook', 'two')
    const claimId = await claim(id)
    const seq = lastSeq()
    const body = { id, claim_id: claimId, status: 'ready', summary: '交了', fields: {} }
    const out = await human('report', '--file', reportFile(body))
    expect(out.exitCode).toBe(1)
    const lines = out.stderr.trim().split('\n')
    expect(lines[0]).toContain('error[submission_rejected]')
    expect(lines[0]).toContain('结果单有 2 个问题')
    expect(lines.slice(1)).toEqual([
      expect.stringMatching(/^output：.*产出在哪/),
      expect.stringMatching(/^link：.*链接/),
    ])
    const json = await report(body)
    expect(json.exit).toBe(1)
    expect(json.doc.error?.code).toBe('submission_rejected')
    expect(
      json.doc.error?.details.problems.map((p: { field: string; code: string }) => [
        p.field,
        p.code,
      ]),
    ).toEqual([
      ['output', 'missing'],
      ['link', 'missing'],
    ])
    expect(status(id)).toBe('running')
    expect(lastSeq()).toBe(seq)
  }, 30_000)

  test('一单多种问题：未知字段、漏填、证据含密钥一次列全，键与已退回的提交相同也不返回旧回执', async () => {
    const id = await newTask()
    const claimId = await claim(id)
    const old = await submitted(id, claimId, { idempotency_key: 'k1' })
    expect((await cli('task', 'return', id, '缺截图', '--submission-id', old)).exit).toBe(0)
    const seq = lastSeq()
    const bad = ready(id, claimId, {
      idempotency_key: 'k1',
      fields: { extra: '多出来的', evidence: [tokenUrl()] },
    })
    const out = await human('report', '--file', reportFile(bad))
    expect(out.exitCode).toBe(1)
    const lines = out.stderr.trim().split('\n').slice(1)
    expect(lines.map((line) => line.split('：')[0]).sort()).toEqual(['evidence', 'extra', 'output'])
    expect(out.stderr).not.toContain(old)
    expect(out.stderr).not.toContain('Zx9Zx9')
    expect(out.stdout).toBe('')
    expect(status(id)).toBe('running')
    expect(lastSeq()).toBe(seq)
  }, 30_000)

  test('交付重复提交的响应：同一份结果单交两次都成功退出，第二次序号为空、提交编号相同', async () => {
    const id = await newTask()
    const claimId = await claim(id)
    const file = reportFile(ready(id, claimId, { idempotency_key: 'net' }))
    const first = await cli('report', '--file', file)
    const second = await cli('report', '--file', file)
    expect([first.exit, second.exit]).toEqual([0, 0])
    expect(first.doc.data.seq).toBeGreaterThan(0)
    expect(first.doc.data.submission).toMatchObject({ duplicate: false, status: 'verifying' })
    expect(second.doc.data.seq).toBeNull()
    expect(second.doc.data.submission).toMatchObject({
      duplicate: true,
      submission_id: first.doc.data.submission.submission_id,
    })
    // 交付请求体不含 id：任务由文件里的 id 放进路径。
    const text = await human('report', '--file', file)
    expect(text.exitCode).toBe(0)
    expect(text.stdout).toContain('之前已经交过')
    expect(store().taskSubmissions(id)).toHaveLength(1)
  }, 30_000)
})

describe('提问与回答', () => {
  test('提问后经 task reply 回答：输出"回复已送达，任务继续进行"，回到 running、不重排，show 看得到问答', async () => {
    const id = await newTask()
    const claimId = await claim(id)
    const asked = await report({
      id,
      claim_id: claimId,
      status: 'question',
      summary: '标题拿不准',
      question: '标题用哪个',
      options: [
        { label: 'A', description: '本周进展' },
        { label: 'B', description: '周报' },
      ],
      recommended: 'A',
    })
    expect(asked.exit).toBe(0)
    expect(store().getTask(id)?.blocked?.reason).toBe('question')
    const out = await human(
      'task',
      'reply',
      id,
      'A',
      '--block-seq',
      String(askedSeq(store().taskEvents(id))),
    )
    expect(out.exitCode).toBe(0)
    expect(out.stdout).toContain('回复已送达，任务继续进行')
    expect(out.stdout).not.toContain('重新排队')
    expect(status(id)).toBe('running')
    expect(store().activeClaim(id)?.claim_id).toBe(claimId)
    const types = store()
      .taskEvents(id)
      .map((e) => e.type)
    expect(types).not.toContain('task.requeued')
    expect(types).not.toContain('task.requeued_with_reply')
    const shown = await human('task', 'show', id)
    expect(shown.stdout).toContain('问题与回答：')
    expect(shown.stdout).toContain('提问')
    expect(shown.stdout).toContain('标题用哪个')
    expect(shown.stdout).toContain('A（推荐）：本周进展')
    expect(shown.stdout).toMatch(/- 回答（你本人，[^）]+）：A/)
  }, 30_000)
})

describe('普通任务查过就完成', () => {
  test('不加 --sign-off：建好就写明不用你看；交齐即完成，写明没有经过你确认；不对再退回，回到待领', async () => {
    const made = await human('task', 'new', '整理周报', '--workspace', WS)
    expect(made.exitCode).toBe(0)
    expect(made.stdout).toContain('交了之后：检查都通过就自动完成，有问题再找你')
    const id = store().listTasks({ limit: -1 })[0]?.id as string
    const claimId = await claim(id)
    const sent = await human('report', '--file', reportFile(ready(id, claimId)))
    expect(sent.exitCode).toBe(0)
    expect(sent.stdout).not.toContain('等你签收')
    expect(status(id)).toBe('done')
    const sid = store().taskSubmissions(id)[0]?.submission_id as string
    const shown = (await human('task', 'show', id)).stdout
    expect(shown).toContain('谁签收：自动完成，没有经过你确认')
    expect(shown).not.toContain('（本人确认）')

    const seq = lastSeq()
    expect((await cli('task', 'accept', id, '--submission-id', sid)).doc.error?.code).toBe(
      'not_verifying',
    )
    expect(lastSeq()).toBe(seq)
    const back = await human('task', 'return', id, '数字不对', '--submission-id', sid)
    expect(back.exitCode).toBe(0)
    expect(back.stdout).toContain('任务回到待领')
    expect(back.stdout).toContain('上一版是你自己交的')
    expect(status(id)).toBe('queued')
    expect((await human('task', 'show', id)).stdout).toContain('原因：数字不对')
    const again = await cli('task', 'return', id, '再退一次', '--submission-id', sid)
    expect(again.doc.error?.code).toBe('stale_submission')
    // 要亲自看的：建好时写明等你签收。
    const own = await human('task', 'new', '改价格', '--workspace', WS, '--sign-off')
    expect(own.stdout).toContain('交了之后：要你签收（建任务时要求你亲自看）')
  }, 30_000)
})

describe('签收与退回', () => {
  test('签收、退回时自称"在平台上签的"：命令行没有这个选项，用法错误，账本不动', async () => {
    const id = await newTask()
    const sid = await submitted(id, await claim(id))
    const seq = lastSeq()
    const answer = ['--submission-id', sid, '--platform-answer', '{"bot":"demo-bot"}']
    for (const args of [
      ['task', 'accept', id, ...answer],
      ['task', 'return', id, '再改', ...answer],
    ]) {
      expect((await cli(...args)).exit).toBe(2)
    }
    expect([status(id), lastSeq()]).toEqual(['verifying', seq])
  }, 30_000)

  test('退回再补交再签收，自己交自己签：show 列出两份结果单、检查、退回人与签收人，注明本人确认', async () => {
    const id = await newTask()
    const claimId = await claim(id)
    const first = await submitted(id, claimId)
    expect(status(id)).toBe('verifying')
    const returned = await human('task', 'return', id, '缺少', '截图', '--submission-id', first)
    expect(returned.exitCode).toBe(0)
    expect(returned.stdout).toContain(`已退回结果单 ${first}`)
    expect(status(id)).toBe('running')
    const second = await submitted(id, claimId, { summary: '补上了截图' })
    expect(status(id)).toBe('verifying')
    // 对着旧编号签收：stale_submission，第二份仍待验收。
    const seq = lastSeq()
    const stale = await cli('task', 'accept', id, '--submission-id', first)
    expect(stale.doc.error?.code).toBe('stale_submission')
    expect(lastSeq()).toBe(seq)
    const accepted = await human('task', 'accept', id, '--submission-id', second, '--note', '可以')
    expect(accepted.exitCode).toBe(0)
    expect(accepted.stdout).toContain('已签收')
    expect(accepted.stdout).toContain('本人确认')
    expect(status(id)).toBe('done')

    const json = await cli('task', 'show', id)
    expect(json.doc.data.delivery.submissions).toMatchObject([
      {
        submission_id: first,
        state: 'returned',
        decision: { by: 'user', text: '缺少 截图' },
      },
      {
        submission_id: second,
        state: 'accepted',
        decision: { by: 'user', self_confirmed: true, text: '可以' },
      },
    ])
    const shown = (await human('task', 'show', id)).stdout
    for (const text of [
      '交付约定：通用交付（general，版本',
      `第 1 份 ${first}：已退回`,
      '退回：你本人',
      '原因：缺少 截图',
      `第 2 份 ${second}：已签收`,
      '签收：你本人',
      '本人确认',
      '备注：可以',
      '产出在哪：docs/weekly.md',
      '证据线索：commit:abc1234',
      '必填项：通过',
    ]) {
      expect(shown).toContain(text)
    }
  }, 30_000)

  test('退回不写原因、不带提交编号：用法错误退出码 2，任务仍 verifying，不写事件', async () => {
    const id = await newTask()
    const claimId = await claim(id)
    const sid = await submitted(id, claimId)
    const seq = lastSeq()
    for (const args of [
      ['task', 'return', id, '--submission-id', sid],
      ['task', 'return', id, '   ', '--submission-id', sid],
      ['task', 'return', id, '缺少截图'],
      ['task', 'accept', id],
    ]) {
      const r = await cli(...args)
      expect(r.exit).toBe(2)
      expect(r.doc.error?.code).toBe('invalid_arguments')
    }
    expect(status(id)).toBe('verifying')
    expect(lastSeq()).toBe(seq)
    // 提交编号格式不对也是用法错误。
    expect((await cli('task', 'accept', id, '--submission-id', 'nope')).exit).toBe(2)
    expect(status(id)).toBe('verifying')
  }, 30_000)
})

describe('失败、重试与重新领取', () => {
  test('领、失败、重试、再领后 show 列出两条领取', async () => {
    const id = await newTask()
    const firstClaim = await claim(id)
    const failed = await report({
      id,
      claim_id: firstClaim,
      status: 'failed',
      summary: '做不了',
      reason: '资料缺失',
    })
    expect(failed.exit).toBe(0)
    expect(status(id)).toBe('failed')
    const retried = await cli('task', 'retry', id)
    expect(retried.exit).toBe(0)
    expect(status(id)).toBe('queued')
    const secondClaim = await claim(id)
    expect(secondClaim).not.toBe(firstClaim)
    // 旧领取编号的上报一律 claim_inactive。
    const late = await report(ready(id, firstClaim))
    expect(late.doc.error?.code).toBe('claim_inactive')
    // 命令行告诉人重新领取，不提示改内容。
    const lateText = await human('report', '--file', reportFile(ready(id, firstClaim)))
    expect(lateText.exitCode).toBe(1)
    expect(lateText.stderr).toContain(`raindown task claim ${id}`)
    expect(lateText.stderr).toContain('结果单内容不用改')

    const json = await cli('task', 'show', id)
    expect(json.doc.data.delivery.claims).toMatchObject([
      { claim_id: firstClaim, state: 'ended', end_reason: 'failed' },
      { claim_id: secondClaim, state: 'active' },
    ])
    const shown = (await human('task', 'show', id)).stdout
    expect(shown).toContain(`${firstClaim}：你本人领于`)
    expect(shown).toContain('（任务失败）')
    expect(shown).toContain(`${secondClaim}：你本人领于`)
  }, 30_000)
})

describe('约定', () => {
  test('升级前开的、约定带观察期的任务：task show 写明只作记录、要到期检查效果在决策里写成效目标（与任务页同一句）', async () => {
    const spec = `${TWO_FIELDS_YAML}observation: { days: 7 }\n`
    const { id } = oldSpecTask(store(), 'two', spec, WS)
    const shown = (await human('task', 'show', id)).stdout
    expect(shown).toContain('交付约定：两项必填（two，版本')
    expect(shown).toContain(
      '观察期 7 天：只作记录，完成后不会自动检查。要到期检查效果，请在决策里写成效目标。',
    )
    expect(shown).not.toContain('不生效')
    expect(shown).toContain('领取：还没有人领取')
    expect(shown).toContain('结果单：还没有交')
    const general = await newTask('通用约定')
    expect((await human('task', 'show', general)).stdout).not.toContain('观察期')
  }, 30_000)
})

describe('换手（add-role-claims 第 5 节）', () => {
  test('没写 --seen-claim：用法错误退出码 2，提示先看 task show；task show 给出最近领取编号，带上后换手成功', async () => {
    const id = await newTask()
    const claimId = await claim(id)
    const seq = lastSeq()
    const missing = await cli('task', 'handoff', id, '--mode', 'takeover', '--confirm-stopped')
    expect(missing.exit).toBe(2)
    expect(JSON.stringify(missing.doc)).toContain('raindown task show')
    expect(lastSeq()).toBe(seq)
    const shown = await cli('task', 'show', id)
    expect(shown.doc.data.delivery.handoff.latest_claim_id).toBe(claimId)
    const ok = await cli(
      'task',
      'handoff',
      id,
      '--mode',
      'release',
      '--seen-claim',
      claimId,
      '--confirm-stopped',
    )
    expect(ok.exit).toBe(0)
    expect(status(id)).toBe('queued')
  }, 30_000)

  test('--seen-claim 不符：报同样的话、退出码 1，不写事件', async () => {
    const id = await newTask()
    await claim(id)
    const seq = lastSeq()
    const r = await cli('task', 'handoff', id, '--mode', 'release', '--seen-claim', 'none')
    expect(r.exit).toBe(1)
    expect(r.doc.error).toMatchObject({
      code: 'handoff_stale',
      message: '这张任务在你打开页面之后变了，请刷新后重新确认',
    })
    expect(lastSeq()).toBe(seq)
  }, 30_000)

  test('退回后用同一条领取重交：带旧 --seen-submission 被拒、账本不变；带新编号成功并作废新的那份', async () => {
    const id = await newTask()
    const claimId = await claim(id)
    const s1 = await submitted(id, claimId)
    expect((await cli('task', 'return', id, '再改改', '--submission-id', s1)).exit).toBe(0)
    const s2 = await submitted(id, claimId, { summary: '第二版' })
    const seq = lastSeq()
    const args = ['task', 'handoff', id, '--mode', 'reassign', '--to', 'nobody']
    const base = ['task', 'handoff', id, '--mode', 'release', '--seen-claim', claimId]
    const stale = await cli(...base, '--seen-submission', s1)
    expect([stale.exit, stale.doc.error?.code]).toEqual([1, 'handoff_stale'])
    expect(lastSeq()).toBe(seq)
    expect(store().pendingSubmission(id)?.submission_id).toBe(s2)
    // 编号都对得上、转给不存在的角色：命令行照样传到中枢判，返回 role_not_authorized。
    const unknown = await cli(...args, '--seen-claim', claimId, '--seen-submission', s2)
    expect(unknown.doc.error?.code).toBe('role_not_authorized')
    const fresh = await human(...base, '--seen-submission', s2)
    expect(fresh.exitCode).toBe(0)
    expect(fresh.stdout).toContain(`原结果单 ${s2} 已作废`)
    expect(status(id)).toBe('queued')
  }, 30_000)
})

// ---------------------------------------------------------------------------
// 第 9A 节：已有操作的参数、显示与提示
// ---------------------------------------------------------------------------

/** 经假的 fetch 发请求：记下实际发出的请求，再回一个固定的失败，用来核对操作原样转发。 */
async function captured(run: (ctx: Record<string, unknown>) => Promise<unknown>) {
  const seen: { method: string; url: URL; body: unknown }[] = []
  const fetch = async (request: Request) => {
    const text = await request.text()
    seen.push({
      method: request.method,
      url: new URL(request.url),
      body: text ? JSON.parse(text) : undefined,
    })
    return Response.json(
      {
        ok: false,
        error: { kind: 'failure', code: 'not_found', message: '没有', retryable: false },
      },
      { status: 404 },
    )
  }
  await run({ home, actor: 'user', via: 'cli', token: 'x'.repeat(8), fetch })
  return seen
}

describe('9A.1 参数原样转发', () => {
  test('task_create 的 assignee 原样进请求体；命令行 --assignee 指给角色后任务带着它', async () => {
    const seen = await captured((ctx) =>
      invokeOperation(
        taskCreateDeliveryOp,
        { goal: '整理', workspace: WS, assignee: 'bot' },
        ctx as never,
      ),
    )
    expect(seen[0]?.body).toMatchObject({ assignee: 'bot' })
    const id = await newTask('指给 bot', '--assignee', 'bot')
    expect(store().getTask(id)?.contract).toMatchObject({ assignee: 'bot' })
    const bad = await cli('task', 'new', '指给没有的角色', '--workspace', WS, '--assignee', 'ghost')
    expect(bad.doc.error?.code).toBe('role_not_authorized')
  }, 30_000)

  test('task_list 的 trial、mine 原样进查询串，本人带 mine 由中枢拒绝', async () => {
    const seen = await captured((ctx) =>
      invokeOperation(taskListOp, { trial: true, mine: true }, ctx as never),
    )
    expect(seen[0]?.url.searchParams.get('trial')).toBe('true')
    expect(seen[0]?.url.searchParams.get('mine')).toBe('true')
    const mine = await cli('task', 'list', '--mine')
    expect(mine.exit).toBe(2)
    expect(mine.doc.error?.code).toBe('invalid_arguments')
  }, 30_000)

  test('task show 不替没传的分页参数补默认值；历史首读只发 section，续页精确发四个键含 part=0', async () => {
    const keys = (seen: Awaited<ReturnType<typeof captured>>) =>
      [...(seen[0]?.url.searchParams.keys() ?? [])].sort()
    const show = (input: Record<string, unknown>) =>
      captured((ctx) => invokeOperation(taskShowOp, { id: 'task-x', ...input }, ctx as never))
    expect(keys(await show({}))).toEqual([])
    expect(keys(await show({ section: 'contract' }))).toEqual(['section'])
    expect(keys(await show({ section: 'history' }))).toEqual(['section'])
    const next = await show({ section: 'history', until_seq: 9, seq: 4, part: 0 })
    expect(keys(next)).toEqual(['part', 'section', 'seq', 'until_seq'])
    const q = next[0]?.url.searchParams
    expect([q?.get('section'), q?.get('until_seq'), q?.get('seq'), q?.get('part')]).toEqual([
      'history',
      '9',
      '4',
      '0',
    ])
    // 显式写的分页值照传。
    const paged = (await show({ offset: 5, limit: 7 }))[0]?.url.searchParams
    expect([paged?.get('offset'), paged?.get('limit')]).toEqual(['5', '7'])
  }, 30_000)

  test('task list 不替没传的 limit 补默认值；显式的分页值照传', async () => {
    const list = async (input: Record<string, unknown>) =>
      (await captured((ctx) => invokeOperation(taskListOp, input, ctx as never)))[0]?.url
        .searchParams
    expect([...((await list({ mine: true }))?.keys() ?? [])]).toEqual(['mine'])
    expect([...((await list({}))?.keys() ?? [])]).toEqual([])
    const explicit = await list({ limit: 5, offset: 10 })
    expect([explicit?.get('limit'), explicit?.get('offset')]).toEqual(['5', '10'])
  }, 30_000)

  test('task list --trial 只列试单；缺省列表不含试单', async () => {
    const ordinary = await newTask('普通任务')
    const started = await cli('role', 'trial', 'start', 'bot')
    expect(started.exit).toBe(0)
    const main = started.doc.data.main_task_id as string
    const decoy = started.doc.data.decoy_task_id as string
    const trial = await cli('task', 'list', '--trial')
    expect(trial.exit).toBe(0)
    const ids = trial.doc.data.tasks.map((t: { id: string }) => t.id)
    expect([...ids].sort()).toEqual([main, decoy].sort())
    expect(ids).not.toContain(ordinary)
    const plain = await cli('task', 'list')
    const plainIds = plain.doc.data.tasks.map((t: { id: string }) => t.id)
    expect(plainIds).toContain(ordinary)
    expect(plainIds).not.toContain(main)
  }, 30_000)
})

describe('9A.2 上报被拒的提示', () => {
  const inactive = async (reason: string, details = { reason }) => {
    const fetch = async () =>
      Response.json(
        {
          ok: false,
          error: {
            kind: 'failure',
            code: 'claim_inactive',
            message: '中枢的话',
            details,
            retryable: false,
          },
        },
        { status: 409 },
      )
    return invokeOperation(
      raindownReportOp,
      {
        id: 'task-x',
        claim_id: 'c-0123456789abcdef',
        status: 'ready',
        summary: 's',
        fields: {},
      } as never,
      { home, actor: 'user', via: 'cli', token: 'x'.repeat(8), fetch } as never,
    )
  }

  test('换手、到期、完成：只有中枢那句话，不加"重新领取再交"；失败、取消才加', async () => {
    for (const reason of ['handed_off', 'expired', 'done', 'trial_finished', 'ended']) {
      const r = await inactive(reason)
      expect(r.ok).toBe(false)
      if (r.ok) continue
      expect(r.error.message).toBe('中枢的话')
    }
    for (const reason of ['failed', 'cancelled']) {
      const r = await inactive(reason)
      if (r.ok) throw new Error('应失败')
      expect(r.error.message).toContain('中枢的话')
      expect(r.error.message).toContain('raindown task claim task-x')
    }
  })

  test('真实换手后旧领取再交：被拒、提示里没有重新领取', async () => {
    const id = await newTask()
    const claimId = await claim(id)
    const released = await cli(
      'task',
      'handoff',
      id,
      '--mode',
      'release',
      '--seen-claim',
      claimId,
      '--confirm-stopped',
    )
    expect(released.exit).toBe(0)
    const late = await human('report', '--file', reportFile(ready(id, claimId)))
    expect(late.exitCode).toBe(1)
    expect(late.stderr).not.toContain('raindown task claim')
  }, 30_000)

  test('任务找不到（例如结束的试单）：原样 not_found，不附结束原因和重领提示', async () => {
    const r = await invokeOperation(
      raindownReportOp,
      {
        id: 'task-x',
        claim_id: 'c-0123456789abcdef',
        status: 'ready',
        summary: 's',
        fields: {},
      } as never,
      {
        home,
        actor: 'user',
        via: 'cli',
        token: 'x'.repeat(8),
        fetch: async () =>
          Response.json(
            {
              ok: false,
              error: { kind: 'failure', code: 'not_found', message: '没有任务', retryable: false },
            },
            { status: 404 },
          ),
      } as never,
    )
    if (r.ok) throw new Error('应失败')
    expect(r.error).toMatchObject({ code: 'not_found', message: '没有任务' })
    expect(r.error.details).toBeUndefined()
  })
})

describe('9A.3 task show 的人读输出', () => {
  test('从人读输出里取最近领取编号，用它 task handoff 成功', async () => {
    const id = await newTask()
    const claimId = await claim(id)
    const shown = (await human('task', 'show', id)).stdout
    const seen = /最近一次领取编号 (c-[0-9a-f]{16})/.exec(shown)?.[1]
    expect(seen).toBe(claimId)
    expect(shown).toContain('--seen-claim')
    const r = await cli('task', 'handoff', id, '--mode', 'release', '--seen-claim', seen as string)
    expect(r.exit).toBe(0)
    expect(status(id)).toBe('queued')
  }, 30_000)

  test('等验收时从人读输出取待验收结果单编号，带 --seen-submission 换手并作废它', async () => {
    const id = await newTask()
    const claimId = await claim(id)
    const sid = await submitted(id, claimId)
    const shown = (await human('task', 'show', id)).stdout
    const pending = /当前结果单 (s-[0-9a-f]{16})/.exec(shown)?.[1]
    expect(pending).toBe(sid)
    const r = await human(
      'task',
      'handoff',
      id,
      '--mode',
      'release',
      '--seen-claim',
      claimId,
      '--seen-submission',
      pending as string,
    )
    expect(r.exitCode).toBe(0)
    expect(r.stdout).toContain(`原结果单 ${sid} 已作废`)
  }, 30_000)

  test('谁处理、谁交的、谁签收三行；从没被领过写 none', async () => {
    const id = await newTask()
    const fresh = (await human('task', 'show', id)).stdout
    expect(fresh).toContain('谁处理：还没有人领取')
    expect(fresh).toContain('谁交的：还没有结果单')
    expect(fresh).toContain('谁签收：还没有签收')
    expect(fresh).toContain('从没被领过，写 none')
    const claimId = await claim(id)
    const sid = await submitted(id, claimId)
    expect((await human('task', 'show', id)).stdout).toContain('谁处理：你本人')
    const accepted = await cli('task', 'accept', id, '--submission-id', sid)
    expect(accepted.exit).toBe(0)
    const after = (await human('task', 'show', id)).stdout
    expect(after).toContain('谁交的：你本人')
    expect(after).toContain('谁签收：你本人')
  }, 30_000)
})

describe('9A.4 帮助文字与工具说明', () => {
  const helpOf = async (...args: string[]) => (await human(...args, '--help')).stdout

  test('task 命令组：本人仍能领指给角色的任务；建任务要单独开能力；换手只说命令行；试单范围', async () => {
    // 只看命令组的说明段（签收、退回两条命令自己的说明里网页确实也能做）。
    const group = (await helpOf('task')).split('\n命令：')[0] ?? ''
    expect(group).toContain('其他角色不能领，你本人仍能领')
    expect(group).toContain('只有你在项目页设为总入口的那一个才能建任务')
    expect(group).toContain('签收、退回和换手只能你本人做')
    expect(group).toContain('task show 查看最近一次领取编号，再用 task handoff')
    expect(group).toContain('只有你本人能用 task list --trial 单列“试一试”的练习任务')
    expect(group).toContain('指给自己、仍在进行且项目仍获授权的练习任务')
    for (const stale of ['agent 还做不了', '命令行和网页都可以', '只有它能领']) {
      expect(group).not.toContain(stale)
    }
    // 不提前宣传还没做的入口。
    for (const early of ['签发', '网页换手', '角色会话']) expect(group).not.toContain(early)
  })

  test('task new、task list、task show 的 --help 与工具输入说明', async () => {
    const created = await helpOf('task', 'new')
    expect(created).toContain('其他角色不能领，你本人仍能领')
    expect(created).not.toContain('只有它能领')
    const listed = await helpOf('task', 'list')
    expect(listed).toContain('只有你本人能用 --trial 单列“试一试”的练习任务')
    expect(listed).toContain('指给自己、仍在进行且项目仍获授权的练习任务')
    expect(listed).not.toContain('缺省的列表不含试单')
    const shown = await helpOf('task', 'show')
    expect(shown).toContain('不加 section 时读任务说明')
    expect(shown).toContain('section=contract')
    expect(shown).toContain('section=history')
    expect(shown).toContain('until_seq、next.seq、next.part 分别填到 until_seq、seq、part')
    expect(shown).not.toContain('角色只能读')

    // 工具（MCP）看到的输入说明与命令行一致。
    const codex = await connect({ home, actor: 'codex' })
    const tools = (await codex.listTools()).tools
    const field = (tool: string, name: string) =>
      JSON.stringify(
        (tools.find((t) => t.name === tool)?.inputSchema.properties as Record<string, unknown>)?.[
          name
        ],
      )
    expect(field('task_create', 'assignee')).toContain('其他角色不能领，你本人仍能领')
    expect(field('task_list', 'trial')).toContain('你本人不加它时不列')
    expect(field('task_list', 'mine')).toContain('角色用')
    await codex.close()
  })
})

describe('指定技能（add-reviewed-knowledge 第 5 节）', () => {
  /** 写一个技能并提交进 brain（不读全局 git 配置）。 */
  function commitSkill(name: string, script: string) {
    const dir = join(raindownPaths(home).brain, 'skills', name)
    mkdirSync(join(dir, 'scripts'), { recursive: true })
    writeFileSync(join(dir, 'SKILL.md'), `---\nname: ${name}\ndescription: 打个招呼\n---\n用法\n`)
    writeFileSync(join(dir, 'scripts', 'hello.sh'), script)
    commitBrain()
  }
  function commitBrain() {
    for (const args of [
      ['add', '-A'],
      ['-c', 'user.name=t', '-c', 'user.email=t@example.invalid', 'commit', '-qm', 'x'],
    ]) {
      const r = Bun.spawnSync(['git', '-C', raindownPaths(home).brain, ...args], {
        env: { ...process.env, GIT_CONFIG_GLOBAL: '/dev/null', GIT_CONFIG_NOSYSTEM: '1' },
      })
      expect(r.exitCode).toBe(0)
    }
  }

  test('task new --playbook：按做法页开单；kb get 写第几版，有没保存的改动时为空；和 --deliverable 只写一样', async () => {
    commitSkill('weekly', 'echo v1\n')
    const page = join(raindownPaths(home).brain, 'skills/weekly/SKILL.md')
    const book =
      '---\nname: weekly\ndescription: 写周报\n---\n写法\n\n```yaml raindown-run\nkind: weekly-report\ngives:\n  - { name: body, label: 正文, type: doc, required: true }\n```\n'
    writeFileSync(page, book)
    commitBrain()
    const made = await cli('task', 'new', '写周报', '--workspace', WS, '--playbook', 'weekly')
    expect([made.exit, made.doc.data?.task.contract]).toEqual([
      0,
      expect.objectContaining({ playbook: 'weekly', deliverable: 'weekly-report' }),
    ])
    const { id } = made.doc.data.task
    const version = async (...extra: string[]) =>
      (await cli('kb', 'get', 'skills/weekly', ...extra)).doc.data.version
    expect([await version(), await version('--task', id)]).toEqual([2, 2])
    writeFileSync(page, `${book}又写了一句\n`)
    expect([await version(), await version('--task', id)]).toEqual([null, 2])
    const before = lastSeq()
    const both = ['--playbook', 'weekly', '--deliverable', 'general']
    const refused = await cli('task', 'new', '写周报', '--workspace', WS, ...both)
    expect([refused.exit, refused.doc.error?.code]).toEqual([2, 'invalid_arguments'])
    expect(lastSeq()).toBe(before)
  })

  test('做法开出来的是一次运行：又指定了谁做和上级任务，一次写明这两项，没有开始；不带就按岗位核人', async () => {
    const book =
      '---\nname: check\ndescription: 看一遍\n---\n写法\n\n```yaml raindown-run\nkind: check\npost: checker\nevery: { daily_at: "09:00" }\ngives:\n  - { name: body, label: 正文, type: doc, required: true }\n```\n'
    mkdirSync(join(raindownPaths(home).brain, 'skills/check'), { recursive: true })
    writeFileSync(join(raindownPaths(home).brain, 'skills/check/SKILL.md'), book)
    commitBrain()
    const parent = await newTask('上级')
    const before = lastSeq()
    const open = ['task', 'new', '看一遍', '--workspace', WS, '--playbook', 'check']
    const refused = await cli(...open, '--assignee', 'bot', '--parent', parent)
    expect([refused.exit, refused.doc.error?.code]).toEqual([2, 'invalid_arguments'])
    expect(refused.doc.error?.details.map((d: { field: string }) => d.field)).toEqual([
      ...['assignee', 'parent'],
    ])
    for (const said of ['指定谁做', '上级任务']) expect(refused.doc.error?.message).toContain(said)
    expect(lastSeq()).toBe(before)
    // 去掉那两项就按岗位核人：还没有人担任，写明缺哪个岗位。
    const empty = await cli(...open)
    expect([empty.exit, empty.doc.error?.code]).toEqual([1, 'invalid_flow'])
    expect(empty.doc.error?.message).toContain('checker')
  })

  test('task new --skill 可写多次；kb get --task 按任务固定的版本读，不带 --task 读当前版本', async () => {
    commitSkill('hello', 'echo v1\n')
    commitSkill('other', 'echo other\n')
    const id = await newTask('用技能', '--skill', 'hello', '--skill', 'other')
    const created = store().latestTaskEvent(id, 'task.created')
    const skills = created?.type === 'task.created' ? (created.payload.knowledge?.skills ?? []) : []
    expect(skills.map((s) => s.id)).toEqual(['skills/hello', 'skills/other'])
    commitSkill('hello', 'echo v2\n')
    const pinned = await cli('kb', 'get', 'skills/hello/scripts/hello.sh', '--task', id)
    const current = await cli('kb', 'get', 'skills/hello/scripts/hello.sh')
    expect([pinned.exit, pinned.doc.data?.body, pinned.doc.data?.note]).toEqual([
      0,
      'echo v1\n',
      'Raindown 不执行这个文件',
    ])
    expect([current.exit, current.doc.data?.body]).toEqual([0, 'echo v2\n'])
    // 四个技能：用法错误，不建任务。
    const before = lastSeq()
    const four = await cli(
      'task',
      'new',
      '四个',
      '--workspace',
      WS,
      ...['a', 'b', 'c', 'd'].flatMap((n) => ['--skill', n]),
    )
    expect([four.exit, four.doc.error?.code]).toEqual([2, 'invalid_arguments'])
    expect(lastSeq()).toBe(before)
  })
})
