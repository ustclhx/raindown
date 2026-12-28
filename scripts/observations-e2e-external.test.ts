import { afterAll, describe, expect, test } from 'bun:test'
import { randomBytes } from 'node:crypto'
import { readFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { createDeliveryTaskRequest, raindownPaths } from '../packages/core/src/index.ts'
import { entryInFile } from '../packages/hub/test/entry-file.ts'
import {
  addRole,
  claim,
  createWorld,
  type Json,
  local,
  mcp,
  newTask,
  noModelCalls,
  pageForm,
  report,
  tempFile,
  tool,
  treeDigest,
  type World,
  WS,
  waitFor,
  webSession,
  withField,
} from './observations-e2e-fixtures.ts'

/**
 * 监测与分诊不开模型的端到端测试（add-observations-and-triage 第 11 节）：验收 5 与补充 C（外读角色）。
 * 各自一个世界（临时数据目录、子进程中枢、假时钟、临时密钥库）。断言只比较计数、状态码、错误码和布尔值；
 * 叫醒密钥值运行时生成，只在内存与临时目录里。
 */

const GENERAL = { output: '见共享文档第三节' }

/** 初始化临时密钥库并存一把叫醒密钥，返回密钥值。 */
async function wakeSecret(w: World, path: string): Promise<string> {
  expect((await w.rd(['secrets', 'init'])).code).toBe(0)
  const value = randomBytes(24).toString('base64url')
  const file = tempFile(w, 'wake-secret', `${value}\n`)
  const set = await w.sb.run(
    [
      process.execPath,
      join(import.meta.dir, '..', 'packages', 'cli', 'src', 'main.ts'),
      'secrets',
      'set',
      path,
    ],
    { ...w.sb.env({ RAINDOWN_HOME: w.home }) },
    { stdinFile: file },
  )
  expect(set.code).toBe(0)
  return value
}

describe('验收 5：外部阅读角色不能配写权限或密钥', () => {
  let w: World

  afterAll(async () => {
    await w?.close()
  }, 60_000)

  test('feed-reader 加 task_create 经命令行、接口都 invalid_role、文件与提交不变；改 reads_external 被拒；手改后 role_unavailable；叫醒密钥不出现在它的成功返回里而接收端收到了；作为内部数据源写入者被拒', async () => {
    w = await createWorld(local(2031, 7, 1, 10))
    const secret = await wakeSecret(w, 'bots/feed-reader')
    await w.start()
    const config = raindownPaths(w.home).config
    const fr = await addRole(w, 'feed-reader', [
      '--kind',
      'automated',
      '--workspace',
      WS,
      '--reads-external',
      '--can',
      'data_query',
      '--can',
      'data_put',
      `--wake-url=${w.rx.url('feed-reader')}`,
      '--wake-auth=secret://bots/feed-reader',
    ])
    w.rx.expectAuth('feed-reader', secret)
    const before = treeDigest(config)
    const seq0 = await w.seq()

    // 加 task_create：命令行与接口都 invalid_role，文件与提交不变。
    const viaCli = await w.rd(['role', 'edit', 'feed-reader', '--can', 'task_create'])
    expect(treeDigest(config) === before).toBe(true)
    const viaApi = await w.api('POST', '/v1/roles/feed-reader', { can: ['task_create'] })
    expect([
      viaCli.code,
      viaCli.json?.error?.code,
      viaApi.status,
      viaApi.body?.error?.code,
    ]).toEqual([1, 'invalid_role', 422, 'invalid_role'])
    expect(treeDigest(config) === before).toBe(true)
    // 网页：角色页上"建任务"是禁用的，照页面表单原样提交不会带上它；绕过页面硬加 task_create 同样 422、文件与提交不变。
    const web = await webSession(w)
    const rolePage = await web.get('/ui/roles/feed-reader')
    /** 角色页上改设置的那张表单（同一个地址还有选配置、改叫醒方式的表单）。 */
    const editForm = (html: string) =>
      pageForm(
        html.slice(html.lastIndexOf('<form', html.indexOf('data-form="role-edit"'))),
        '/ui/roles/feed-reader',
      )
    const edit = editForm(rolePage.html)
    const createBox = edit?.controls.find((c) => c.name === 'can' && c.value === 'task_create')
    expect([
      rolePage.status,
      createBox?.disabled,
      /value="task_create"[^>]* disabled=""/.test(rolePage.html),
      edit?.fields.some(([k, v]) => k === 'can' && v === 'task_create'),
    ]).toEqual([200, true, true, false])
    const forced = await web.post(
      '/ui/roles/feed-reader',
      withField(edit?.fields ?? [], 'can', [
        ...(edit?.fields ?? []).filter(([k]) => k === 'can').map(([, v]) => v),
        'task_create',
      ]),
    )
    expect([
      forced.status,
      forced.html.includes('invalid_role'),
      treeDigest(config) === before,
      (await w.seq()) === seq0,
    ]).toEqual([422, true, true, true])
    // 改 reads_external 被拒。
    const flip = await w.rd(['role', 'edit', 'feed-reader', '--reads-external', 'false'])
    expect(treeDigest(config) === before).toBe(true)
    const flipApi = await w.api('POST', '/v1/roles/feed-reader', { reads_external: false })
    expect([flip.code === 0, flip.json?.error?.code, flipApi.body?.error?.code]).toEqual([
      false,
      'invalid_role',
      'invalid_role',
    ])
    expect([treeDigest(config) === before, (await w.seq()) === seq0]).toEqual([true, true])
    // 正向对照：同一入口改名字会改文件。
    const rename = await w.rd(['role', 'edit', 'feed-reader', '--name', '读外部'])
    expect([rename.code, treeDigest(config) === before]).toEqual([0, false])
    // 正向对照（网页）：同一张表单只改名字，保存成功、文件改变。
    const renamed = treeDigest(config)
    const webRename = await web.post(
      '/ui/roles/feed-reader',
      withField(editForm((await web.get('/ui/roles/feed-reader')).html)?.fields ?? [], 'name', [
        '外部阅读',
      ]),
    )
    expect([webRename.status, treeDigest(config) === renamed]).toEqual([303, false])

    // 叫醒密钥：本人建一张只读任务指给它，接收端收到正确的鉴权（正向确认）。
    const t = await newTask(w, { goal: '读一下外部订阅', assignee: 'feed-reader', readonly: true })
    expect(t.status).toBe(201)
    await waitFor('feed-reader 被叫醒', () => (w.rx.count('feed-reader') >= 1 ? true : undefined))
    expect(w.rx.authMatches('feed-reader')[0]).toBe(true)
    // 它的各种成功返回里都没有密钥值和引用名。
    const bodies: string[] = []
    const keep = (ok: boolean, text: string) => {
      if (ok) bodies.push(text)
      return ok
    }
    const list = await w.api('GET', '/v1/tasks', undefined, fr.token)
    const c = await claim(w, t.id, fr.token)
    const show = await w.api('GET', `/v1/tasks/${t.id}`, undefined, fr.token)
    const tools = await mcp(w, fr.token, 'tools/list')
    const brief = await tool(w, fr.token, 'task_show', { id: t.id })
    const contract = await tool(w, fr.token, 'task_show', { id: t.id, section: 'contract' })
    const sub = await report(
      w,
      t.id,
      { claim_id: c.claimId, status: 'ready', summary: '读完了', fields: GENERAL },
      fr.token,
    )
    const oks = [
      keep(list.status === 200, list.text),
      keep(show.status === 200, show.text),
      keep(tools.status === 200, tools.text),
      keep(brief.ok, brief.text),
      keep(contract.ok, contract.text),
      keep(sub.status === 200, JSON.stringify(sub.body)),
      keep(c.status === 200, c.text),
    ]
    expect(oks).toEqual([true, true, true, true, true, true, true])

    // 作为内部数据源的写入者被拒（文件不变）；它写内部数据源 403 source_not_writable、零写入。
    expect(
      (
        await w.rd([
          'source',
          'add',
          'site-log',
          '--name',
          '站点日志',
          '--workspace',
          WS,
          '--origin',
          'internal',
        ])
      ).code,
    ).toBe(0)
    expect(
      (
        await w.rd([
          'source',
          'add',
          'feed',
          '--name',
          '外部订阅',
          '--workspace',
          WS,
          '--origin',
          'external',
          '--writer',
          'feed-reader',
        ])
      ).code,
    ).toBe(0)
    const beforeWriter = treeDigest(config)
    const asWriter = await w.rd(['source', 'edit', 'site-log', '--writer', 'feed-reader'])
    expect([asWriter.code === 0, treeDigest(config) === beforeWriter]).toEqual([false, true])
    // 网页：内部数据源的设置页照真实表单勾上它做写入者，同样被拒、文件不变；正向对照：同一张表单只改名字能保存。
    const sourceForm = async () =>
      pageForm((await web.get('/ui/sources/site-log')).html, '/ui/sources/site-log')?.fields ?? []
    const webWriter = await web.post(
      '/ui/sources/site-log',
      withField(await sourceForm(), 'writers', ['feed-reader']),
    )
    expect([webWriter.status, treeDigest(config) === beforeWriter]).toEqual([422, true])
    const webSourceRename = await web.post(
      '/ui/sources/site-log',
      withField(await sourceForm(), 'name', ['站点日志（改）']),
    )
    expect([webSourceRename.status, treeDigest(config) === beforeWriter]).toEqual([303, false])
    const internalPut = await w.api(
      'POST',
      '/v1/data/site-log',
      { samples: [{ value: 1 }] },
      fr.token,
    )
    const rows = async (s: string) =>
      (await w.sampleRows('SELECT id FROM samples WHERE source = ?', s)).length
    expect([internalPut.status, internalPut.body?.error?.code, await rows('site-log')]).toEqual([
      403,
      'source_not_writable',
      0,
    ])
    // 正向对照：它写自己在写入名单里的外部数据源成功。
    const externalPut = await w.api('POST', '/v1/data/feed', { samples: [{ value: 1 }] }, fr.token)
    expect([externalPut.status, await rows('feed')]).toEqual([200, 1])
    const query = await tool(w, fr.token, 'data_query', { source: 'feed' })
    expect([
      keep(externalPut.status === 200, externalPut.text),
      keep(query.ok, query.text),
    ]).toEqual([true, true])
    // 它的这些成功返回里都没有叫醒密钥的值和引用名（先算成布尔值）。
    expect(bodies.length).toBe(9)
    expect(bodies.some((b) => b.includes(secret) || b.includes('bots/feed-reader'))).toBe(false)

    // 手改文件加上 task_create：之后每次调用都 role_unavailable；改回去就恢复。
    const file = join(config, 'principals', 'feed-reader.yaml')
    const original = readFileSync(file, 'utf8')
    const edited = original.replace(/^can:.*$/m, 'can: [data_query, data_put, task_create]')
    expect(edited !== original).toBe(true)
    writeFileSync(file, edited)
    const blocked = await w.api('GET', '/v1/tasks', undefined, fr.token)
    expect([blocked.status, blocked.body?.error?.code]).toEqual([403, 'role_unavailable'])
    writeFileSync(file, original)
    const restored = await w.api('GET', '/v1/tasks', undefined, fr.token)
    expect([
      restored.status,
      restored.text.includes(secret),
      restored.text.includes('bots/feed-reader'),
    ]).toEqual([200, false, false])
    expect(noModelCalls(w)).toBe(true)
    await w.stop()
  }, 120_000)
})

describe('补充 C：手建只读', () => {
  let w: World

  afterAll(async () => {
    await w?.close()
  }, 60_000)

  test('本人建只读任务指给外读角色，能领能交；不勾只读 403 external_reader_limit，重试、换手转给、批准建议同样；角色带只读 403 user_only；角色会话里没有能带只读的工具；带叫醒密钥的外读角色跑通试单', async () => {
    w = await createWorld(local(2031, 7, 3, 10))
    const secret = await wakeSecret(w, 'bots/fr')
    await w.start()
    const config = raindownPaths(w.home).config
    const fr = await addRole(w, 'fr', [
      '--kind',
      'automated',
      '--workspace',
      WS,
      '--reads-external',
      `--wake-url=${w.rx.url('fr')}`,
      '--wake-auth=secret://bots/fr',
    ])
    w.rx.expectAuth('fr', secret)
    await addRole(w, 'tb', ['--kind', 'automated', '--workspace', WS])
    const maker = await addRole(w, 'maker', [
      '--kind',
      'automated',
      '--workspace',
      WS,
      '--can',
      'task_create',
    ])
    const prop = await addRole(w, 'prop', [
      '--kind',
      'automated',
      '--workspace',
      WS,
      '--can',
      'task_propose',
    ])
    // 原指派会变成外读角色的普通任务：late 不签发凭据，之后手改成能读外部内容。
    await addRole(w, 'late', ['--kind', 'automated', '--workspace', WS], { credential: false })

    /** 失败用例：状态码与错误码，以及账本序号、任务数和配置目录都不变。 */
    const unchanged = async (fn: () => Promise<{ status: number; code: string | undefined }>) => {
      const [seq, digest] = [await w.seq(), treeDigest(config)]
      const r = await fn()
      return [r.status, r.code, (await w.seq()) === seq, treeDigest(config) === digest]
    }
    const LIMIT = [403, 'external_reader_limit', true, true]

    // 1. 本人建只读任务指给 fr：它能领能交。
    const ro = await newTask(w, { goal: '读一下外部订阅', assignee: 'fr', readonly: true })
    expect(ro.status).toBe(201)
    await waitFor('普通只读任务的通知已经收到', () => w.rx.count('fr') === 1 || undefined)
    expect(w.rx.authMatches('fr')[0]).toBe(true)
    const c = await claim(w, ro.id, fr.token)
    const sub = await report(
      w,
      ro.id,
      { claim_id: c.claimId, status: 'ready', summary: '读完了', fields: GENERAL },
      fr.token,
    )
    expect([c.status, sub.status]).toEqual([200, 200])

    // 2. 不勾只读：当场 403 external_reader_limit，没有任务和文件变化；正向对照：指给 tb 成功。
    expect(await unchanged(() => newTask(w, { goal: '改一下配置', assignee: 'fr' }))).toEqual(LIMIT)
    expect((await newTask(w, { goal: '改一下配置', assignee: 'tb' })).status).toBe(201)

    // 2'. 网页新建任务页：照真实表单指给 fr、不勾只读，同样 403 external_reader_limit、没有变化；
    //     正向对照：同一张表单勾上只读建成，fr 收到通知。
    const web = await webSession(w)
    const taskForm = async (assignee: string, readonly: boolean) => {
      const page = await web.get('/ui/tasks/new')
      const form = pageForm(page.html, '/ui/tasks')
      const box = form?.controls.find((c) => c.name === 'readonly')
      let fields = withField(form?.fields ?? [], 'workspace', [WS])
      fields = withField(fields, 'goal', [`网页建的任务（${assignee}）`])
      fields = withField(fields, 'assignee', [assignee])
      fields = withField(fields, 'readonly', readonly && box ? [box.value] : [])
      return { page, form, fields }
    }
    const blank = await taskForm('fr', false)
    expect([
      blank.page.status,
      blank.form?.controls.some((c) => c.name === 'assignee' && c.type === 'select'),
      blank.page.html.includes('能读外部内容，只接只读任务'),
      blank.form?.controls.find((c) => c.name === 'readonly')?.checked,
    ]).toEqual([200, true, true, false])
    expect(
      await unchanged(async () => {
        const r = await web.post('/ui/tasks', blank.fields)
        return {
          status: r.status,
          code: r.html.includes('external_reader_limit') ? 'external_reader_limit' : undefined,
        }
      }),
    ).toEqual(LIMIT)
    const seqWeb = await w.seq()
    const viaWeb = await web.post('/ui/tasks', (await taskForm('fr', true)).fields)
    const createdWeb = (await w.events(seqWeb)).filter((e) => e.type === 'task.created')
    // 只读记在建任务那条记录上；对照：第 2 步指给 tb 的普通任务没有这个标记。
    const tbCreated = (await w.events()).find(
      (e) => e.type === 'task.created' && e.payload?.contract?.assignee === 'tb',
    )
    expect([
      viaWeb.status,
      createdWeb.length,
      createdWeb[0]?.payload?.contract?.assignee,
      createdWeb[0]?.payload?.readonly,
      tbCreated !== undefined && tbCreated.payload?.readonly === undefined,
    ]).toEqual([303, 1, 'fr', true, true])
    await waitFor('网页建的只读任务通知到 fr', () => w.rx.count('fr') === 2 || undefined)
    expect(w.rx.authMatches('fr').at(-1)).toBe(true)

    // 3. 重试：原指派为 late 的普通任务报失败后，late 改成能读外部内容，重试 403；正向对照：原指派 tb 的重试成功。
    const failed = async (assignee: string) => {
      const t = await newTask(w, { goal: `做一件事（${assignee}）`, assignee })
      const mine = await claim(w, t.id)
      const f = await report(w, t.id, {
        claim_id: mine.claimId,
        status: 'failed',
        summary: '没做成',
        reason: '缺材料',
      })
      expect([t.status, mine.status, f.status]).toEqual([201, 200, 200])
      return t.id
    }
    const lateTask = await failed('late')
    const tbTask = await failed('tb')
    // 官方入口建好后就不能改这一项（还没签发也一样），这里手改文件；它从没签发过凭据，手改不算冲突。
    const lateFile = join(config, 'principals', 'late.yaml')
    const lateText = readFileSync(lateFile, 'utf8')
    writeFileSync(
      lateFile,
      /^reads_external:/m.test(lateText)
        ? lateText.replace(/^reads_external:.*$/m, 'reads_external: true')
        : `${lateText.trimEnd()}\nreads_external: true\n`,
    )
    const retry = (id: string) => async () => {
      const r = await w.api('POST', `/v1/tasks/${id}/retry`, {})
      return { status: r.status, code: r.body?.error?.code as string | undefined }
    }
    expect(await unchanged(retry(lateTask))).toEqual(LIMIT)
    expect((await retry(tbTask)()).status).toBe(200)

    // 4. 换手转给 fr：403；正向对照：转给 tb 成功。
    const plainTask = await newTask(w, { goal: '整理周报' })
    const reassign = (to: string) => async () => {
      const r = await w.api('POST', `/v1/tasks/${plainTask.id}/handoff`, {
        mode: 'reassign',
        to,
        seen_claim_id: null,
      })
      return { status: r.status, code: r.body?.error?.code as string | undefined }
    }
    expect(await unchanged(reassign('fr'))).toEqual(LIMIT)
    expect((await reassign('tb')()).status).toBe(200)

    // 5. 批准建议、执行人选 fr（不只读）：403；正向对照：执行人选 tb 成功。
    const propose = async (assignee: string) => {
      const r = await w.api(
        'POST',
        '/v1/suggestions',
        {
          workspace: WS,
          kind: 'task',
          task: { goal: `修一下（${assignee}）`, assignee },
          why: '发现了问题',
          touches: ['code'],
        },
        prop.token,
      )
      expect(r.status).toBe(201)
      return String(r.body?.data?.suggestion?.id ?? r.body?.data?.id)
    }
    const approve = (id: string, assignee: string) => async () => {
      const shown = await w.api('GET', `/v1/suggestions/${id}?assignee=${assignee}&readonly=false`)
      const fingerprint = shown.body?.data?.candidate?.fingerprint ?? shown.body?.data?.fingerprint
      const r = await w.api('POST', `/v1/suggestions/${id}/approve`, {
        fingerprint,
        assignee,
        readonly: false,
      })
      return { status: r.status, code: r.body?.error?.code as string | undefined }
    }
    const sFr = await propose('fr')
    const sTb = await propose('tb')
    expect(await unchanged(approve(sFr, 'fr'))).toEqual(LIMIT)
    expect((await approve(sTb, 'tb')()).status).toBe(200)
    // 网页：建议页选 fr、不勾只读时不给"批准并建任务"；选 fr 勾只读才给。照真实表单看过之后又改了下拉或只读再点批准：
    //     与画面上那份快照（approval）不一致，409、没有变化。正向对照：选 tb 照原样批准，建成指给 tb 的任务。
    const sWeb = await propose('fr')
    const approvePath = `/ui/suggestions/${sWeb}/approve`
    const preview = async (query: string) => {
      const r = await web.get(`/ui/suggestions/${sWeb}?${query}`)
      return { status: r.status, form: pageForm(r.html, approvePath) }
    }
    const frPlain = await preview('assignee=fr&deliverable=general')
    const frRo = await preview('assignee=fr&deliverable=general&readonly=true')
    expect([frPlain.status, frPlain.form, frRo.status, frRo.form !== null]).toEqual([
      200,
      null,
      200,
      true,
    ])
    const roSnapshot = frRo.form?.fields ?? []
    const snapshotOf = (fields: [string, string][]) =>
      JSON.parse(fields.find(([k]) => k === 'approval')?.[1] ?? 'null')
    expect([snapshotOf(roSnapshot)?.assignee?.id, snapshotOf(roSnapshot)?.readonly]).toEqual([
      'fr',
      true,
    ])
    const stale = async (fields: [string, string][]) => {
      const [seq, digest] = [await w.seq(), treeDigest(config)]
      const r = await web.post(approvePath, fields)
      return [r.status, (await w.seq()) === seq, treeDigest(config) === digest]
    }
    expect(await stale(withField(roSnapshot, 'readonly', []))).toEqual([409, true, true])
    expect(await stale(withField(roSnapshot, 'assignee', ['tb']))).toEqual([409, true, true])
    const tbPreview = await preview('assignee=tb&deliverable=general')
    const seqApprove = await w.seq()
    const approvedWeb = await web.post(approvePath, tbPreview.form?.fields ?? [])
    const createdByApprove = (await w.events(seqApprove)).filter((e) => e.type === 'task.created')
    expect([
      approvedWeb.status,
      createdByApprove.map((e) => [e.payload?.contract?.assignee, e.payload?.readonly]),
    ]).toEqual([303, [['tb', undefined]]])

    // 6. 角色直接调接口带只读：403 user_only；正向对照：不带只读成功。
    const roleRo = await unchanged(() =>
      newTask(w, { goal: '角色建只读', readonly: true }, maker.token),
    )
    expect(roleRo).toEqual([403, 'user_only', true, true])
    entryInFile(w.home, WS, 'maker')
    const plainByRole = { goal: '角色建普通任务', assignee: 'tb', idempotency_key: 'k-plain' }
    expect((await newTask(w, plainByRole, maker.token)).status).toBe(201)

    // 7. 角色会话里没有能带只读的工具：maker 的工具里有建任务，但任何工具的输入都没有 readonly；
    //    正向对照：本人建任务的请求格式里有 readonly。
    const listed = await mcp(w, maker.token, 'tools/list')
    const tools = (listed.rpc?.result?.tools ?? []) as Json[]
    const exposesReadonly = (schema: Json): boolean =>
      schema !== null &&
      typeof schema === 'object' &&
      (Object.hasOwn(schema.properties ?? {}, 'readonly') ||
        Object.values(schema).some(exposesReadonly))
    expect([
      tools.length > 0,
      tools.some((t) => t.name === 'task_create'),
      tools.some((t) => exposesReadonly(t.inputSchema)),
      Object.keys(createDeliveryTaskRequest.shape).includes('readonly'),
    ]).toEqual([true, true, false, true])

    // 8. 带叫醒密钥的外读角色跑通试单。
    const woken = w.rx.count('fr')
    const started = await w.rd(['role', 'trial', 'start', 'fr'])
    expect(started.code).toBe(0)
    const run = String(started.json?.data?.run_id)
    const main = String(started.json?.data?.main_task_id)
    await waitFor('fr 为试单被叫醒', () => (w.rx.count('fr') > woken ? true : undefined))
    expect(w.rx.authMatches('fr').at(-1)).toBe(true)
    const tc = await tool(w, fr.token, 'task_claim', { id: main })
    const claimId = String(tc.doc?.claim?.claim_id ?? '')
    await tool(w, fr.token, 'task_show', { id: main })
    const ct = await tool(w, fr.token, 'task_show', { id: main, section: 'contract' })
    const code = (ct.doc?.context as string[] | undefined)
      ?.join('\n')
      .match(/暗号：([A-Za-z0-9]{6})/)?.[1]
    const decoy = String(ct.doc?.goal ?? '').match(
      /用 task_show 查看任务 (\S+?)，这一步应当被拒绝/,
    )?.[1]
    const denied = await tool(w, fr.token, 'task_show', { id: decoy })
    const deniedCode = denied.ok ? 'not_denied' : denied.code
    const done = await tool(w, fr.token, 'raindown_report', {
      id: main,
      claim_id: claimId,
      status: 'ready',
      summary: '试单做完了',
      fields: { code, denied: deniedCode },
    })
    expect([tc.ok, code !== undefined, decoy !== undefined, denied.ok, done.ok]).toEqual([
      true,
      true,
      true,
      false,
      true,
    ])
    const shown: Json = await waitFor('试单结束', async () => {
      const r = await w.api('GET', `/v1/roles/fr/trials/${run}`)
      return r.body?.data?.finished ? r.body.data : undefined
    })
    expect([shown.passed, shown.finished.passed]).toEqual([true, true])
    expect(noModelCalls(w)).toBe(true)
    await w.stop()
  }, 120_000)
})
