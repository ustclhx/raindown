import { afterEach, describe, expect, test } from 'bun:test'
import type { PlatformSignOffStatus } from '@raindown/core'
import { must, platformAnswerOf } from './ledger-helpers.ts'
import { cliShow } from './no-sign-off-wording.ts'
import { boardCards, cardHtml, type UiEnv, uiEnv, unescapeHtml } from './ui-fixtures.ts'
import { visibleText, webWordingProblems } from './web-wording.ts'

/**
 * 平台签收在网页与命令行上的样子（add-platform-signoff D5–D8；task-board-web"网页上的签收与退回"）：
 * 在哪个平台签收或退回的、等签收时到哪一步了、撤回；没有这些数据时一个字都不多。
 */

const BOT = 2
const PLATFORM = '示例平台'
const envs: UiEnv[] = []
afterEach(() => {
  for (const e of envs.splice(0)) e.cleanup()
})

/** `now.status` 是平台那边此刻的情况，测试里随时改；`asked` 记下问过哪些任务。 */
async function setup() {
  const now: { status: PlatformSignOffStatus | null; asked: string[] } = { status: null, asked: [] }
  const e = await uiEnv({
    roles: true,
    signOffStatus: (id) => {
      now.asked.push(id)
      return now.status
    },
  })
  envs.push(e)
  return { e, now }
}
const status = (over: Partial<PlatformSignOffStatus> = {}): PlatformSignOffStatus => ({
  platform: PLATFORM,
  last_read_at: '2026-12-24T05:05:00.000Z',
  problem: null,
  state: 'asked',
  ...over,
})

/** 一页的可见文字，空白并成一个；网页说法守卫一起核。 */
async function text(e: UiEnv, path: string) {
  const r = await e.get(path)
  expect(r.status).toBe(200)
  expect(webWordingProblems(r.html).map((p) => p.word)).toEqual([])
  return visibleText(unescapeHtml(r.html)).replace(/\s+/g, ' ')
}
const show = async (e: UiEnv, id: string) =>
  cliShow((await e.call('GET', `/v1/tasks/${id}`)).body.data)

async function submit(e: UiEnv, id: string, output = '第一版') {
  const c = await e.roleCall(BOT, 'POST', `/v1/tasks/${id}/claim`, {})
  const r = await e.roleCall(BOT, 'POST', `/v1/tasks/${id}/report`, {
    claim_id: c.body.data.claim.claim_id,
    status: 'ready',
    summary: '整理好了',
    fields: { output },
  })
  if (r.status !== 200) throw new Error(r.text)
  return r.body.data.submission.submission_id as string
}
/** 一张交了单、等本人签收的任务。 */
async function waiting(e: UiEnv) {
  const task = await e.create({ owner_sign_off: true, assignee: 'bot' })
  return { task, sub: await submit(e, task.id) }
}
/** 中枢从平台读到本人的答复之后写的那条事件。 */
function decide(e: UiEnv, id: string, sub: string, kind: 'accepted' | 'returned') {
  const platform_answer = platformAnswerOf(e.store, id)
  const base = { task_id: id, workspace: e.store.getTask(id)?.workspace as string }
  must(
    e.store.append(
      kind === 'accepted'
        ? {
            ...base,
            type: 'task.accepted',
            payload: { submission_id: sub, self_confirmed: false, platform_answer },
          }
        : {
            ...base,
            type: 'task.returned',
            payload: { submission_id: sub, reason: '标题再短一点', platform_answer },
          },
      { actor: 'user', platformSignOff: true },
    ),
  )
  return platform_answer
}
const section = (html: string, name: string) =>
  html.slice(html.indexOf(`data-section="${name}"`)).split('</section>')[0] ?? ''

describe('等你签收时', () => {
  test('没启用：任务页、看板、命令行都没有平台的字', async () => {
    const { e } = await setup()
    const { task } = await waiting(e)
    const page = await e.get(`/ui/tasks/${task.id}`)
    const board = await e.get('/ui/board')
    for (const html of [page.html, board.html]) {
      expect(html).not.toContain('data-platform-sign-off')
      expect(visibleText(html)).not.toContain('平台')
    }
    expect(await show(e, task.id)).not.toContain('平台')
    const detail = (await e.call('GET', `/v1/tasks/${task.id}`)).body.data.delivery
    expect(detail).not.toHaveProperty('platform_sign_off')
  })

  test('五步各有各的说法，三处一致；签收按钮照旧在原处，说明是小字', async () => {
    const { e, now } = await setup()
    const { task } = await waiting(e)
    // 说法、看板短句、写不写最后读到几点、是不是已经同意了。
    const cases = [
      ['looking', '直接在 Raindown 里签收', '可以直接在这里签收', true, false],
      ['asked', '答一处就够', '答一处就够', true, false],
      [
        'waiting_evidence',
        `你已经在 ${PLATFORM} 上同意了，不用再签收。自动检查还没查完，通过后任务就会完成。`,
        '等自动检查通过就完成',
        false,
        true,
      ],
      [
        'confirming',
        `你已经在 ${PLATFORM} 上同意了，自动检查也通过了，不用再签收。Raindown 再读一遍、确认你没有改口，任务就会完成。`,
        `你已经在 ${PLATFORM} 上同意了，自动检查也通过了，正在核对你有没有改口`,
        true,
        true,
      ],
      ['evidence_failed', '自动检查没有通过', '自动检查没有通过', false, true],
    ] as const
    for (const [state, words, short, lastRead, agreed] of cases) {
      now.status = status({ state })
      const { html } = await e.get(`/ui/tasks/${task.id}`)
      const page = await text(e, `/ui/tasks/${task.id}`)
      const card = cardHtml((await e.get('/ui/board')).html, task.id)
      const shown = await show(e, task.id)
      expect(page).toContain(words)
      expect(shown).toContain(words)
      expect(card).toContain(`data-platform-sign-off="${state}"`)
      expect(visibleText(card)).toContain(short)
      for (const t of [page, visibleText(card), shown])
        expect(t.includes('最后一次读到是')).toBe(lastRead)
      // 已经同意了的，不再叫人核对后签收。
      expect(page.includes('请核对结果后签收')).toBe(!agreed)
      expect(html).toContain(`<p class="help" data-platform-sign-off="${state}">`)
      expect(html).toContain('data-form="accept"')
      // 还没答的写在签收按钮下面，已经同意了的写在上面；看板上按钮在说明前面。
      const before = html.indexOf('data-platform-sign-off=') < html.indexOf('data-form="accept"')
      expect(before).toBe(agreed)
      expect(card.indexOf('去处理')).toBeGreaterThan(0)
      expect(card.indexOf('去处理')).toBeLessThan(card.indexOf('data-platform-sign-off='))
    }
  })

  test('没读成：写原因和最后读到几点；从没读到过照实写；仍能直接签收', async () => {
    const { e, now } = await setup()
    const { task, sub } = await waiting(e)
    now.status = status({ state: 'looking', last_read_at: null, problem: 'command_failed' })
    const card = visibleText(cardHtml((await e.get('/ui/board')).html, task.id))
    for (const t of [await text(e, `/ui/tasks/${task.id}`), card, await show(e, task.id)]) {
      expect(t).toContain(`还没从 ${PLATFORM} 读到过`)
      expect(t).toContain('最近一次没读成：平台没有正常回应')
    }
    // 同意了、检查也通过了，卡在再读一遍平台：一样写原因和最后读到几点。
    now.status = status({ state: 'confirming', problem: 'command_failed' })
    for (const t of [
      await text(e, `/ui/tasks/${task.id}`),
      visibleText(cardHtml((await e.get('/ui/board')).html, task.id)),
      await show(e, task.id),
    ]) {
      expect(t).toContain('最后一次读到是')
      expect(t).toContain('最近一次没读成：平台没有正常回应')
    }
    now.status = status({ problem: 'clock_ahead' })
    expect(await text(e, `/ui/tasks/${task.id}`)).toContain('平台的时间比这台电脑快')
    const r = await e.post(`/ui/tasks/${task.id}/accept`, { _submission: sub })
    expect(r.status).toBe(303)
    // 在 Raindown 里签的：不写平台，也没有撤回。
    const page = await e.get(`/ui/tasks/${task.id}`)
    expect(visibleText(page.html)).not.toContain(PLATFORM)
    expect(page.html).not.toContain('data-form="return"')
  })

  test('只问在等你签收的；角色读任务时没有这一项', async () => {
    const { e, now } = await setup()
    now.status = status()
    const task = await e.create({ owner_sign_off: true, assignee: 'bot' })
    await e.get(`/ui/tasks/${task.id}`)
    await e.get('/ui/board')
    await e.call('GET', `/v1/tasks/${task.id}`)
    expect(now.asked).toEqual([])
    await submit(e, task.id)
    const mine = (await e.call('GET', `/v1/tasks/${task.id}`)).body.data.delivery
    expect(mine.platform_sign_off).toEqual(now.status)
    const role = await e.roleCall(BOT, 'GET', `/v1/tasks/${task.id}`)
    expect(role.status).toBe(200)
    expect(role.text).not.toContain(PLATFORM)
  })
})

describe('在平台上签收、退回的', () => {
  test('签收：四处都写在哪签的；能撤回，写明恢复不了什么；角色读不到依据', async () => {
    const { e } = await setup()
    const { task, sub } = await waiting(e)
    const answer = decide(e, task.id, sub, 'accepted')
    const { html } = await e.get(`/ui/tasks/${task.id}`)
    const page = await text(e, `/ui/tasks/${task.id}`)
    expect(page).toContain(`已在 ${PLATFORM} 上签收`)
    expect(section(html, 'record')).toContain(`在 ${PLATFORM} 上`)
    expect(section(html, 'actions')).toContain(`datetime="${answer.answered_at}"`)
    expect(page).toContain('已经发布、花掉、发出或删掉的恢复不了')
    expect(html).toContain('撤回签收')
    expect(html).not.toContain('data-form="accept"')

    const board = await e.get('/ui/board')
    expect(boardCards(board.html).map((c) => c.column)).toEqual(['done'])
    expect(cardHtml(board.html, task.id)).toContain('data-platform-decision="accepted"')
    const role = await e.get('/ui/roles/bot')
    expect(section(role.html, 'experience')).toContain(`在 ${PLATFORM} 上`)

    const shown = await show(e, task.id)
    expect(shown).toContain(`签收：你本人 于 ${answer.answered_at} 在 ${PLATFORM} 上`)
    expect(shown).toContain(`谁签收：你本人，在 ${PLATFORM} 上`)
    expect(shown).toContain(`raindown task return ${task.id} <原因> --submission-id ${sub}`)
    expect((await e.roleCall(BOT, 'GET', `/v1/tasks/${task.id}`)).text).not.toContain(PLATFORM)
  })

  test('撤回不写原因：留在原页，提示写撤回原因', async () => {
    const { e } = await setup()
    const { task, sub } = await waiting(e)
    decide(e, task.id, sub, 'accepted')
    const r = await e.post(`/ui/tasks/${task.id}/return`, { _submission: sub, _reason: ' ' })
    expect(r.status).toBe(400)
    expect(visibleText(r.html)).toContain('请写明撤回原因')
    expect(e.store.getTask(task.id)?.status).toBe('done')
  })

  test('撤回之后：写明撤回的是哪个平台上的签收和原因，不写成退回自动完成', async () => {
    const { e } = await setup()
    const { task, sub } = await waiting(e)
    decide(e, task.id, sub, 'accepted')
    must(
      e.store.append(
        {
          type: 'task.requeued',
          task_id: task.id,
          workspace: task.workspace,
          payload: {
            reason: 'owner_return',
            submission_id: sub,
            return_reason: '不是我点的',
            assignee: 'bot',
          },
        },
        { actor: 'user' },
      ),
    )
    const page = await text(e, `/ui/tasks/${task.id}`)
    expect(page).toContain(`你撤回了在 ${PLATFORM} 上的签收，原因：“不是我点的”`)
    expect(page).toMatch(/在 示例平台 上签收过，后来撤回了 ?，原因： ?不是我点的/)
    expect(page).not.toContain('你退回了自动完成的结果')
    expect(cardHtml((await e.get('/ui/board')).html, task.id)).not.toContain('platform-decision')
    expect(await show(e, task.id)).toContain('撤回签收：你本人 于')
  })

  test('退回：写在哪退回的和意见；交了新版后看板不再提', async () => {
    const { e } = await setup()
    const { task, sub } = await waiting(e)
    const answer = decide(e, task.id, sub, 'returned')
    const page = await text(e, `/ui/tasks/${task.id}`)
    expect(page).toMatch(/由 你本人 （.* 在 示例平台 上） 退回 ?，原因： ?标题再短一点/)
    expect(cardHtml((await e.get('/ui/board')).html, task.id)).toContain(
      'data-platform-decision="returned"',
    )
    expect(await show(e, task.id)).toContain(
      `退回：你本人 于 ${answer.answered_at} 在 ${PLATFORM} 上`,
    )
    await submit(e, task.id, '第二版')
    expect(cardHtml((await e.get('/ui/board')).html, task.id)).not.toContain('platform-decision')
  })
})
