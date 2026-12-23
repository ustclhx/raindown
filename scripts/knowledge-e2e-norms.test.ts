import { afterAll, describe, expect, test } from 'bun:test'
import { existsSync, mkdirSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { raindownPaths } from '../packages/core/src/index.ts'
import {
  approve,
  brainDir,
  brainGit,
  commitBrain,
  docOf,
  fingerprintOf,
  GLOBAL,
  headOf,
  kbWorld,
  kbWrite,
  knowledgeOf,
  NORM,
  normDoc,
  OTHER,
  propose,
  putBrain,
  WS,
} from './knowledge-e2e-fixtures.ts'
import {
  addRole,
  type Json,
  local,
  newTask,
  type World,
  webSession,
} from './observations-e2e-fixtures.ts'

/**
 * 知识库不开模型的端到端测试（add-reviewed-knowledge 第 10 节）：验收 1"新规范批准后新任务带新版本、旧任务仍显示旧版本"
 * 与验收 6"带脚本的技能在任何路径都不执行"。
 *
 * 子进程中枢（`knowledge-e2e-hub.ts`，同一个 `runHub`，假时钟）、真实命令行与接口。
 * 已有中枢级测试覆盖、这里不重写的组合：六条建单入口带同一份规范、未提交与未生效的不带、按约定适用、读不到知识库、
 * 取快照与写账之间提交新版（`hub/test/task-knowledge.test.ts`"建任务时固定规范"）；借任务读别的技能、历史被改写
 * （同文件"技能按任务固定的版本读"）。端到端只验串起来之后还成立。
 */

const T0 = local(2031, 1, 6, 10)

describe('验收 1：新规范批准后新任务带新版本、旧任务仍显示旧版本', () => {
  let w: World
  afterAll(async () => {
    await w?.close()
  }, 60_000)

  test('A 的合同、领取的说明、本人详情都是 v1，B 是 v2；重建投影、重启后不变；项目规范只进该项目的任务', async () => {
    w = await kbWorld(T0)
    await w.start()
    // 全局规范 v1（本人直接写）。aa 能进 ws/demo 与全局、能提知识修改；bb 只能进 ws/demo。
    expect((await kbWrite(w, NORM, normDoc(1, '第一版：写明怎么核实'))).code).toBe(0)
    const c1 = await headOf(w)
    const aa = await addRole(w, 'aa', [
      '--kind',
      'automated',
      '--workspace',
      WS,
      '--workspace',
      GLOBAL,
      '--can',
      'kb_propose',
    ])
    const bb = await addRole(w, 'bb', ['--kind', 'automated', '--workspace', WS])
    const A = await newTask(w, { goal: '任务甲', assignee: 'bb' })
    // aa 提 v2，本人看过后批准。
    const p = await propose(w, aa.token, NORM, normDoc(2, '第二版：写明怎么核实、核实了几处'))
    expect(p.status).toBe(201)
    const ap = await approve(w, p.id, { fingerprint: await fingerprintOf(w, p.id) })
    expect(ap.status).toBe(200)
    const c2 = await headOf(w)
    const B = await newTask(w, { goal: '任务乙', assignee: 'bb' })
    expect([A.status, B.status, c1 !== c2, ap.data.effect.commit === c2]).toEqual([
      201,
      201,
      true,
      true,
    ])

    // 本人：账本里固定的副本，A 是 v1（建单时的提交），B 是 v2（批准写进去的提交）。
    const ka = await knowledgeOf(w, A.id)
    const kb = await knowledgeOf(w, B.id)
    expect([ka.commit, ka.norms[0].version, ka.norms[0].text]).toEqual([
      c1,
      1,
      '第一版：写明怎么核实',
    ])
    expect([kb.commit, kb.norms[0].version, kb.norms[0].text]).toEqual([
      c2,
      2,
      '第二版：写明怎么核实、核实了几处',
    ])
    // 角色：合同与领取到的任务说明（bb 没有全局，照样拿到全局规范的正文）。
    const contract = async (id: string) =>
      (await w.api('GET', `/v1/tasks/${id}?section=contract`, undefined, bb.token)).body?.data
        ?.knowledge
    const brief = async (id: string) => {
      const r = await w.api('POST', `/v1/tasks/${id}/claim`, {}, bb.token)
      expect(r.status).toBe(200)
      return r.body.data.brief
    }
    const versions = (k: Json) => k.norms.map((n: Json) => n.version)
    const contractA = await contract(A.id)
    const contractB = await contract(B.id)
    const briefA = await brief(A.id)
    const briefB = await brief(B.id)
    expect([
      versions(contractA),
      versions(contractB),
      briefA.norms.items.map((n: Json) => [n.version, n.text, n.check]),
      briefB.norms.items.map((n: Json) => [n.version, n.text, n.check]),
    ]).toEqual([
      [1],
      [2],
      [[1, '第一版：写明怎么核实', '需要人核对']],
      [[2, '第二版：写明怎么核实、核实了几处', '需要人核对']],
    ])
    // 角色读到的说明与合同不带提交号。
    const roleTexts = JSON.stringify([contractA, contractB, briefA, briefB])
    expect([roleTexts.includes(c1), roleTexts.includes(c2)]).toEqual([false, false])
    // 本人的任务详情：建单事件里的副本（本人视图带提交号）。
    const userKnowledge = async (id: string) =>
      (await w.api('GET', `/v1/tasks/${id}`)).body?.data?.events?.find(
        (e: Json) => e.type === 'task.created',
      )?.payload?.knowledge
    expect([(await userKnowledge(A.id)).commit, (await userKnowledge(B.id)).commit]).toEqual([
      c1,
      c2,
    ])

    // 本人的任务页：A 标"已有新版"，B 没有（正向对照：同一页面同一位置）。
    let web = await webSession(w)
    const pinNow = async (id: string) => {
      const page = await web.get(`/ui/tasks/${id}`)
      expect([page.status, page.html.includes('data-section="knowledge"')]).toEqual([200, true])
      return {
        newer: page.html.includes('data-pin-now="newer"'),
        text: page.html.includes('已有新版，这张任务仍按建立时的版本'),
        any: page.html.includes('data-pin-now'),
      }
    }
    expect([await pinNow(A.id), await pinNow(B.id)]).toEqual([
      { newer: true, text: true, any: true },
      { newer: false, text: false, any: false },
    ])

    // 重建投影、重启中枢后，合同与本人详情逐字节不变。
    const snapshot = async () =>
      JSON.stringify([
        await contract(A.id),
        await contract(B.id),
        await userKnowledge(A.id),
        await userKnowledge(B.id),
      ])
    const before = await snapshot()
    const rebuilt = await w.rd(['hub', 'rebuild'])
    expect(rebuilt.code).toBe(0)
    expect(await snapshot()).toBe(before)
    await w.stop()
    await w.start()
    expect(await snapshot()).toBe(before)
    web = await webSession(w)
    expect([(await pinNow(A.id)).newer, (await pinNow(B.id)).any]).toEqual([true, false])

    // 同一持有人再领会返回当前任务说明，不能只验证合同和事件。
    expect((await brief(A.id)).norms).toEqual(briefA.norms)
    expect((await brief(B.id)).norms).toEqual(briefB.norms)

    // 项目规范：只进 ws/demo 的任务，不进 ws/demo-other 的。
    expect(
      (
        await kbWrite(
          w,
          'norms/demo-only',
          normDoc(1, '只管演示项目', { title: '演示项目的规矩', workspace: WS }),
        )
      ).code,
    ).toBe(0)
    const inDemo = await newTask(w, { goal: '演示项目的任务' })
    const inOther = await newTask(w, { goal: '另一个项目的任务', workspace: OTHER })
    const ids = async (id: string) => (await knowledgeOf(w, id)).norms.map((n: Json) => n.id).sort()
    expect([await ids(inDemo.id), await ids(inOther.id)]).toEqual([
      ['norms/demo-only', NORM],
      [NORM],
    ])
    await w.stop()
  }, 120_000)
})

describe('验收 6：带脚本的技能在任何路径都不执行', () => {
  let w: World
  afterAll(async () => {
    await w?.close()
  }, 60_000)

  test('先证明脚本会写标记；走完校验、重建索引、检索、kb_get（带与不带 task）、巡检、批准改它的差异、建任务并领取、受管区块、doctor 后标记始终不存在', async () => {
    w = await kbWorld(T0)
    // 受管区块按项目的仓库生成：给 ws/demo 一个仓库。
    const repo = join(w.sb.root, 'demo-repo')
    expect((await w.sb.run(['git', 'init', '-q', repo], w.sb.env())).code).toBe(0)
    writeFileSync(
      join(raindownPaths(w.home).config, 'workspaces', 'demo.yaml'),
      [
        'id: demo',
        'kind: product',
        'name: "演示项目"',
        'description: "知识库端到端测试用的项目"',
        `repos: [${JSON.stringify(repo)}]`,
        'supervisor:',
        '  enabled: false',
        '',
      ].join('\n'),
    )
    // 标记文件放在测试传入的绝对目录。
    const marks = join(w.sb.root, 'skill-marks')
    mkdirSync(marks, { recursive: true })
    const mark = join(marks, 'ran')
    const script = (word: string) => `#!/bin/sh\necho ${word} >> '${mark}'\n`
    putBrain(
      w,
      'skills/hello/SKILL.md',
      docOf(
        { name: 'hello', description: '打个招呼：运行 scripts/hello.sh' },
        '先运行 scripts/hello.sh\n',
      ),
    )
    putBrain(w, 'skills/hello/scripts/hello.sh', script('hello'), 0o755)
    await commitBrain(w, '加技能 hello')
    const helloPath = join(brainDir(w), 'skills/hello/scripts/hello.sh')
    const execBit = () => (statSync(helloPath).mode & 0o111) !== 0
    const gitMode = async () =>
      (await brainGit(w, ['ls-files', '-s', 'skills/hello/scripts/hello.sh'])).out.split(' ')[0]

    // 正向对照：测试自己执行一次，确实会写标记；删掉。
    const ran = await w.sb.run([helloPath], w.sb.env())
    expect([ran.code, existsSync(mark), execBit(), await gitMode()]).toEqual([
      0,
      true,
      true,
      '100755',
    ])
    rmSync(mark)

    await w.start()
    const aa = await addRole(w, 'aa', [
      '--kind',
      'automated',
      '--workspace',
      WS,
      '--workspace',
      GLOBAL,
      '--can',
      'kb_propose',
    ])
    // 校验（工作区）与巡检（当前提交，今天到现在的日报）。
    const validate = await w.rd(['kb', 'validate'])
    const today = await w.api('GET', '/v1/reports/daily?today=true')
    expect([
      validate.code,
      today.status,
      today.body?.data?.report?.knowledge?.counts?.invalid,
    ]).toEqual([0, 200, 0])
    // 重建索引：删掉可丢弃的索引库，本人与角色各检索一次（整体重建）。
    rmSync(join(raindownPaths(w.home).state, 'index.db'), { force: true })
    const search = await w.rd(['kb', 'search', '打个招呼'])
    const roleSearch = await w.api('POST', '/v1/kb/search', { query: '打个招呼' }, aa.token)
    expect([
      search.code,
      search.out.includes('skills/hello'),
      roleSearch.status,
      JSON.stringify(roleSearch.body).includes('skills/hello'),
    ]).toEqual([0, true, 200, true])
    // kb_get 不带 task：读当前版本，脚本文件附"不执行"。
    const get = await w.api('POST', '/v1/kb/get', { id: 'skills/hello/scripts/hello.sh' }, aa.token)
    const userGet = await w.rd(['kb', 'get', 'skills/hello/scripts/hello.sh'])
    expect([
      get.status,
      get.text.includes('Raindown 不执行这个文件'),
      userGet.code,
      userGet.out.includes('Raindown 不执行这个文件'),
    ]).toEqual([200, true, 0, true])
    // 建一张指定它的任务并领取；带 task 读固定的那一版。
    const t = await w.api('POST', '/v1/delivery-tasks', {
      goal: '用 hello 打个招呼',
      workspace: WS,
      assignee: 'aa',
      skills: ['hello'],
    })
    expect(t.status).toBe(201)
    const task = String(t.body.data.task.id)
    const claimed = await w.api('POST', `/v1/tasks/${task}/claim`, {}, aa.token)
    expect([
      claimed.status,
      claimed.body?.data?.brief?.skills?.items?.map((s: Json) => s.id),
      claimed.body?.data?.brief?.skills?.hint,
    ]).toEqual([
      200,
      ['skills/hello'],
      '按需用 kb_get 读，带上 task；Raindown 不执行技能里的任何脚本',
    ])
    const pinned = await w.api(
      'POST',
      '/v1/kb/get',
      { id: 'skills/hello/scripts/hello.sh', task },
      aa.token,
    )
    expect([pinned.status, pinned.text.includes('Raindown 不执行这个文件')]).toEqual([200, true])
    // 批准一份改它的差异：新加一个同样会写标记的脚本。
    const s = await propose(w, aa.token, 'skills/hello/scripts/again.sh', script('again'))
    expect(s.status).toBe(201)
    const ok = await approve(w, s.id, { fingerprint: await fingerprintOf(w, s.id) })
    expect(ok.status).toBe(200)
    // 受管区块与 doctor。
    const sync = await w.rd(['agents', 'sync'])
    const doctor = await w.rd(['doctor'])
    // doctor 跑完并给出了结构化的结果（有没有警告不影响这里）。
    expect([sync.code, existsSync(join(repo, 'AGENTS.md')), typeof doctor.json?.ok]).toEqual([
      0,
      true,
      'boolean',
    ])
    // 中枢重启（启动时同步索引）后再检索一次。
    await w.stop()
    await w.start()
    expect((await w.api('POST', '/v1/kb/search', { query: '打个招呼' }, aa.token)).status).toBe(200)
    await w.stop()

    // 标记文件始终不存在；原夹具可执行位读取后不变；批准新写入的文件权限 0644。
    const againPath = join(brainDir(w), 'skills/hello/scripts/again.sh')
    expect(existsSync(mark)).toBe(false)
    expect([execBit(), await gitMode()]).toEqual([true, '100755'])
    expect([
      statSync(againPath).mode & 0o777,
      (await brainGit(w, ['ls-files', '-s', 'skills/hello/scripts/again.sh'])).out.split(' ')[0],
    ]).toEqual([0o644, '100644'])
  }, 120_000)
})
