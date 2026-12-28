import { afterAll, describe, expect, test } from 'bun:test'
import { existsSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { raindownPaths } from '../packages/core/src/index.ts'
import { entryInFile } from '../packages/hub/test/entry-file.ts'
import {
  addRole,
  claim,
  type Json,
  newTask,
  noModelCalls,
  report,
  treeDigest,
  type World,
  WS,
  waitFor,
} from './observations-e2e-fixtures.ts'
import {
  at,
  daysAgo,
  HOUR,
  inBackup,
  latestBackup,
  MIN,
  outcomeWorld,
  restoreBackup,
} from './outcomes-e2e-fixtures.ts'

/**
 * 决策成效不开模型的端到端总验收（add-decision-outcomes 第 9 节）：9.4 恢复备份后已撤权限不复活。
 *
 * 备份是中枢定时做的真实在线备份（12:00）。备份之后才撤凭据、改角色，再停中枢、放回备份、启动。
 * 每一种被拒各用一个身份隔开原因：
 * - 旧凭据：只差撤销。它发的领取请求，新凭据原样发一次就成功；
 * - worker 拿掉 `task_create`：在它仍看得见的 `ws/keep` 里建任务；
 * - worker 拿掉 `ws/demo`：看不见，持有的领取也用不了；
 * - reader 仍看得见 `ws/keep` 里那张只读任务，只是开了 `task_create` 后没有持有只读任务的资格。
 * 最后逐项改回来，同一请求都成功：证明备份里的领取没过期、凭据有效，被拒只因为那一项设置。
 *
 * 不重写的：撤销即时生效见 `scripts/bot-access-e2e.test.ts` 8.11；没有备份参与时的各条领取规则见 `packages/hub/test`。
 * 断言只比较状态码、错误码、计数和布尔值。
 */

const KEEP = 'ws/keep'
const FIELDS = { output: '见共享文档第三节' }

describe('9.4 恢复备份后已撤权限不复活', () => {
  let w: World

  afterAll(async () => {
    await w?.close()
  }, 60_000)

  test('放回备份后旧凭据领取、上报、建任务都 401；新凭据在看得见的项目建任务 403，拿掉的项目里的任务与不存在相同，持有的领取上报与交单都被拒；只去掉领取资格的角色看得见任务但持有动作 403。正向对照：备份前旧凭据能领能建，逐项改回后同一请求成功', async () => {
    const T0 = at(daysAgo(6), 11)
    w = await outcomeWorld(T0, { backupAt: '12:00' })
    const paths = raindownPaths(w.home)
    writeFileSync(
      join(paths.config, 'workspaces', 'keep.yaml'),
      [
        'id: keep',
        'kind: product',
        'name: "保留的项目"',
        'description: "撤掉 ws/demo 之后角色仍看得见的项目"',
        'repos: []',
        '',
      ].join('\n'),
    )
    await w.start()
    const DAY_MINUTES = ['--claim-minutes', '1440']
    const old = await addRole(
      w,
      'worker',
      [
        '--kind',
        'automated',
        '--workspace',
        WS,
        '--workspace',
        KEEP,
        '--can',
        'task_create',
        ...DAY_MINUTES,
      ],
      { maxActive: 20 },
    )
    // 总入口派给它；它不领，不影响下面数的领取。
    await addRole(w, 'reader2', ['--kind', 'automated', '--workspace', KEEP, ...DAY_MINUTES])
    const reader = await addRole(w, 'reader', [
      '--kind',
      'automated',
      '--workspace',
      KEEP,
      ...DAY_MINUTES,
    ])
    // 角色里只有总入口能建任务（add-conversation D10）。
    entryInFile(w.home, KEEP, 'worker')
    let made = 0
    const create = (token: string, workspace = KEEP) =>
      newTask(
        w,
        {
          goal: '角色建的任务',
          workspace,
          assignee: 'reader2',
          idempotency_key: `k${++made}`,
        },
        token,
      )
    const readyBody = (claimId: string) => ({
      claim_id: claimId,
      status: 'ready',
      summary: '做完了',
      fields: FIELDS,
    })
    const blockedBody = (claimId: string) => ({
      claim_id: claimId,
      status: 'blocked',
      summary: '缺材料',
      missing: '一份说明',
      tried: '找过了',
    })
    const ready = (id: string, claimId: string, token: string) =>
      report(w, id, readyBody(claimId), token)
    const blocked = (id: string, claimId: string, token: string) =>
      report(w, id, blockedBody(claimId), token)

    // ---------- 备份之前：旧凭据确实能领、能建 ----------
    const hiddenGoal = '在要撤掉的项目里'
    const demoTask = await newTask(w, { goal: hiddenGoal })
    const openTask = await newTask(w, { goal: '还没人领', workspace: KEEP })
    const readTask = await newTask(w, {
      goal: '只读看一眼',
      workspace: KEEP,
      readonly: true,
      assignee: 'reader',
    })
    const held = await claim(w, demoTask.id, old.token)
    const heldRead = await claim(w, readTask.id, reader.token)
    expect([
      demoTask.status,
      openTask.status,
      readTask.status,
      held.status,
      heldRead.status,
      (await create(old.token)).status,
    ]).toEqual([201, 201, 201, 200, 200, 201])

    // ---------- 真实在线备份，核对里面有这两条有效领取 ----------
    await w.advance(HOUR + MIN)
    await waitFor('12:00 的备份已记录', async () =>
      (await w.events()).some((e) => e.type === 'hub.backup_done') ? true : undefined,
    )
    const backup = await latestBackup(w)
    const claimRows = `SELECT c.task_id, c.claim_id, c.claimant, c.due_at, c.claimed_seq
      FROM task_claims c JOIN events e ON e.seq = c.claimed_seq AND e.type = 'task.claimed'
      AND e.task_id = c.task_id AND json_extract(e.payload_json,'$.claim_id') = c.claim_id
      AND json_extract(e.payload_json,'$.claimant') = c.claimant
      AND json_extract(e.payload_json,'$.due_at') = c.due_at
      WHERE c.state = 'active' ORDER BY c.claimed_seq`
    const claims = await inBackup<{
      task_id: string
      claim_id: string
      claimant: string
      due_at: string
      claimed_seq: number
    }>(backup.file, claimRows)
    expect(claims.map((c) => [c.task_id, c.claim_id, c.claimant])).toEqual([
      [demoTask.id, held.claimId, 'role:worker'],
      [readTask.id, heldRead.claimId, 'role:reader'],
    ])
    expect(claims.every((c) => Date.parse(c.due_at) > w.now + 12 * HOUR)).toBe(true)

    // ---------- 备份之后：新签一份，撤旧的，改两个角色 ----------
    const issued = await w.rd(['role', 'credential', 'issue', 'worker', '--note', '新的一份'])
    expect(issued.code).toBe(0)
    const fresh = (await Bun.file(String(issued.json?.data?.credential?.file)).text()).trim()
    expect(fresh !== old.token && fresh.length > 0).toBe(true)
    // 正向对照：拿掉能力之前，同一份新凭据在同一项目建得了任务，也看得见要撤掉的项目里的任务。
    const later = await create(fresh)
    const detail = await w.api('GET', `/v1/tasks/${demoTask.id}`, undefined, fresh)
    const beforeList = await w.api('GET', '/v1/tasks?limit=50', undefined, fresh)
    const contains = (body: Json, id: string) => body?.data?.tasks?.some((t: Json) => t.id === id)
    const createdLater = (await w.events(backup.seq)).find(
      (e) => e.type === 'task.created' && e.task_id === later.id,
    )
    expect([
      later.status,
      createdLater !== undefined,
      detail.status,
      detail.body?.data?.id === demoTask.id,
      beforeList.status,
      contains(beforeList.body, demoTask.id),
      beforeList.text.includes(hiddenGoal),
    ]).toEqual([201, true, 200, true, 200, true, true])
    const listed = await w.api('GET', '/v1/roles/worker')
    const oldId = String(
      (await w.events()).find((e) => e.type === 'task.claimed' && e.task_id === demoTask.id)
        ?.payload.credential.id,
    )
    expect([listed.status, listed.text.includes(oldId)]).toEqual([200, true])
    const edits = [
      await w.rd(['role', 'credential', 'revoke', oldId]),
      await w.rd(['role', 'edit', 'worker', '--workspace', KEEP, '--clear-can']),
      await w.rd(['role', 'edit', 'reader', '--can', 'task_create']),
    ]
    expect(edits.map((r) => r.code)).toEqual([0, 0, 0])
    const config = treeDigest(paths.config)

    /** 与一个从没有过的编号逐字相同（只把编号换掉），账本不变。 */
    const missing = `${demoTask.id.slice(0, -4)}zzzz`
    const sameAsMissing = async (
      method: 'GET' | 'POST',
      suffix: string,
      body: unknown,
      token: string,
    ) => {
      const real = await w.api(method, `/v1/tasks/${demoTask.id}${suffix}`, body, token)
      const none = await w.api(method, `/v1/tasks/${missing}${suffix}`, body, token)
      return [
        real.status,
        real.body?.error?.code,
        none.status,
        real.text.replaceAll(demoTask.id, missing) === none.text,
      ]
    }
    /** 撤掉的都用不了：放回备份前后各验一遍，两遍的期望完全相同。 */
    const denied = async () => {
      const seq = await w.seq()
      const oldCalls = [
        (await claim(w, openTask.id, old.token)).status,
        (await blocked(demoTask.id, held.claimId, old.token)).status,
        (await ready(demoTask.id, held.claimId, old.token)).status,
        (await create(old.token)).status,
      ]
      const inKeep = await create(fresh)
      const list = await w.api('GET', '/v1/tasks?limit=50', undefined, fresh)
      const seen = await w.api('GET', `/v1/tasks/${readTask.id}`, undefined, reader.token)
      const readBlocked = await blocked(readTask.id, heldRead.claimId, reader.token)
      const readReady = await ready(readTask.id, heldRead.claimId, reader.token)
      return {
        old: oldCalls,
        create: [inKeep.status, inKeep.code],
        hidden: [
          await sameAsMissing('GET', '', undefined, fresh),
          await sameAsMissing('POST', '/claim', {}, fresh),
          await sameAsMissing('POST', '/report', blockedBody(held.claimId), fresh),
          await sameAsMissing('POST', '/report', readyBody(held.claimId), fresh),
        ],
        list: [
          list.status,
          contains(list.body, openTask.id),
          list.text.includes(demoTask.id),
          list.text.includes(hiddenGoal),
        ],
        reader: [
          seen.status,
          seen.body?.data?.id === readTask.id,
          readBlocked.status,
          readBlocked.code,
          readReady.status,
          readReady.code,
        ],
        written: (await w.seq()) - seq,
      }
    }
    const HIDDEN = [404, 'not_found', 404, true]
    const DENIED = {
      old: [401, 401, 401, 401],
      create: [403, 'forbidden'],
      hidden: [HIDDEN, HIDDEN, HIDDEN, HIDDEN],
      list: [200, true, false, false],
      reader: [200, true, 403, 'readonly_task', 403, 'readonly_task'],
      written: 0,
    }
    expect(await denied()).toEqual(DENIED)

    // ---------- 停中枢，放回备份，启动 ----------
    await w.stop()
    const noSecrets = async () => {
      const written = `${w.hubLog()}\n${JSON.stringify(await w.events())}`
      return ![old.token, fresh, reader.token].some((t) => written.includes(t))
    }
    // 换库会移走备份之后的事件，先检查一次。
    expect(await noSecrets()).toBe(true)
    expect(noModelCalls(w)).toBe(true)
    restoreBackup(w, backup.file)
    w.now += MIN
    await w.start({ backup: false })
    // 确实回到了备份那一刻：备份之后建的任务没了，两条领取仍有效、没到期；设置没有跟着回退。
    const gone = await w.api('GET', `/v1/tasks/${later.id}`)
    const live = await w.ledgerRows(claimRows)
    expect([
      gone.status,
      gone.body?.error?.code,
      (await w.events()).some((e) => e.task_id === later.id),
      live.every((c) => Date.parse(String(c.due_at)) > w.now),
      treeDigest(paths.config) === config,
      existsSync(old.file),
    ]).toEqual([404, 'not_found', false, true, true, false])
    expect(live).toEqual(claims)
    expect(await denied()).toEqual(DENIED)

    // ---------- 正向对照：一次只改回一项，刚才被拒的同一请求成功 ----------
    // 旧凭据领不了的那张，新凭据原样领到。
    const freshClaim = await claim(w, openTask.id, fresh)
    // 同一写法的"报卡住"本身是合法的：刚领到的这张上报成功。
    const stopped = await blocked(openTask.id, freshClaim.claimId, fresh)
    expect([
      freshClaim.status,
      stopped.status,
      (await w.events()).some(
        (e) =>
          e.seq === stopped.body?.data?.seq &&
          e.task_id === openTask.id &&
          e.type === 'task.blocked',
      ),
    ]).toEqual([200, 200, true])
    // 交单成功必须是原领取的有效回执，不能只看 HTTP 状态。
    const submitted = async (task: string, claimId: string, token: string) => {
      const r = await ready(task, claimId, token)
      const id = r.body?.data?.submission?.submission_id
      expect(r.status).toBe(200)
      expect(
        typeof id === 'string' &&
          id.length > 0 &&
          (await w.events()).some(
            (e) =>
              e.type === 'task.submitted' &&
              e.task_id === task &&
              e.payload.claim_id === claimId &&
              e.payload.submission_id === id,
          ),
      ).toBe(true)
    }
    // 只收回 reader 多出的能力：同一条领取交单成功。
    expect((await w.rd(['role', 'edit', 'reader', '--clear-can'])).code).toBe(0)
    await submitted(readTask.id, heldRead.claimId, reader.token)
    // 只加回项目：备份里的那条领取交单成功，建任务仍被拒。
    expect(
      (await w.rd(['role', 'edit', 'worker', '--workspace', WS, '--workspace', KEEP])).code,
    ).toBe(0)
    await submitted(demoTask.id, held.claimId, fresh)
    expect((await create(fresh)).status).toBe(403)
    // 再加回能力：建任务成功。旧凭据到最后仍是 401。
    expect((await w.rd(['role', 'edit', 'worker', '--can', 'task_create'])).code).toBe(0)
    expect([
      (await create(fresh)).status,
      (await create(old.token)).status,
      (await claim(w, openTask.id, old.token)).status,
    ]).toEqual([201, 401, 401])
    expect(noModelCalls(w)).toBe(true)
    await w.stop()
    expect(await noSecrets()).toBe(true)
  }, 300_000)
})
