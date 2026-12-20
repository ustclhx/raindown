import { afterEach, describe, expect, test } from 'bun:test'
import { chmodSync, existsSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { fail, raindownPaths } from '@raindown/core'
import { credentialsDir, hubTokensPath } from '../src/index.ts'
import { REGISTERED, WS } from './delivery-fixtures.ts'
import { principalPath, writePrincipal } from './roles-fixtures.ts'
import { issueOnPage, type UiEnv, uiEnv, unescapeHtml } from './ui-fixtures.ts'

/**
 * 角色页上只成功了一部分、或还没有结果的情形（add-role-claims 第 10A 节）：签发进行中与签发失败、
 * 撤销没保存进登记表、删除没提交到配置仓库、接不下去的试单。都用真实的服务；只有签发的结束时刻
 * 与"留下了凭据文件"这种失败由测试替换服务的签发函数来控制。
 */

const envs: UiEnv[] = []
const restores: (() => void)[] = []
afterEach(() => {
  for (const r of restores.splice(0)) r()
  for (const e of envs.splice(0)) e.cleanup()
})
async function setup() {
  const e = await uiEnv({ roles: true })
  envs.push(e)
  return e
}
const svcOf = (e: UiEnv) => {
  if (!e.principals) throw new Error('没有角色服务')
  return e.principals
}
const registryIds = (e: UiEnv) =>
  (
    JSON.parse(readFileSync(hubTokensPath(e.home), 'utf8')) as {
      tokens: { id: string; actor: string; revoked_at: string | null }[]
    }
  ).tokens
/** 把目录设成只读（测试结束时恢复）。 */
const readOnly = (dir: string) => {
  chmodSync(dir, 0o500)
  const restore = () => chmodSync(dir, 0o700)
  restores.push(restore)
  return restore
}

/** 让签发停在服务里，直到 `release()`；`outcome` 决定放行后成功还是失败（失败时留下一份凭据文件）。 */
function holdIssue(e: UiEnv, outcome: 'ok' | 'fail', left = '') {
  const svc = svcOf(e)
  const original = svc.issueCredential
  let release!: () => void
  const gate = new Promise<void>((r) => {
    release = r
  })
  let calls = 0
  svc.issueCredential = async (id, req) => {
    calls++
    await gate
    if (outcome === 'ok') return original(id, req)
    return fail('failure', 'credential_not_issued', `凭据未签发，留下的凭据文件没能删掉：${left}`, {
      files_not_removed: [left],
    })
  }
  return { release, calls: () => calls }
}
const until = async (ok: () => boolean) => {
  for (let i = 0; i < 200 && !ok(); i++) await new Promise((r) => setTimeout(r, 5))
  expect(ok()).toBe(true)
}

describe('签发进行中与签发失败', () => {
  test('首笔还没结束：同一张表单再提交得到 202"正在签发"，不说已签发、不给凭据编号和配置入口；首笔成功后才是"已签发过"', async () => {
    const e = await setup()
    const hold = holdIssue(e, 'ok')
    const page = await e.get('/ui/roles/helper')
    const once = e.hidden(page.html, '_once')
    const first = e.post('/ui/roles/helper/credentials', { _once: once, note: '给甲' })
    await until(() => hold.calls() === 1)
    const second = await e.post('/ui/roles/helper/credentials', { _once: once })
    expect(second.status).toBe(202)
    expect(second.res.headers.get('cache-control')).toBe('no-store')
    expect(second.html).toContain('正在签发，结果还没确定')
    expect(second.html).toContain('请稍后回到角色页查看凭据列表')
    expect(second.html).not.toContain('data-issued')
    expect(second.html).not.toContain('已签发')
    expect(second.html).not.toContain('#config')
    expect(second.html).not.toMatch(/tok_[0-9a-f]{12}/)
    hold.release()
    const done = await first
    expect(done.status).toBe(200)
    expect(done.html).toContain('data-secret')
    const third = await e.post('/ui/roles/helper/credentials', { _once: once })
    expect(third.status).toBe(200)
    expect(third.html).toContain('这份凭据已签发，明文不再显示')
    expect(hold.calls()).toBe(1)
  })

  test('首笔失败（留下了凭据文件）：处理中的另一窗口只得到 202；失败页列出文件、回填遮蔽后的备注，不再签发', async () => {
    const e = await setup()
    const left = join(credentialsDir(e.home), 'tok_00000000abcd.token')
    const hold = holdIssue(e, 'fail', left)
    const before = registryIds(e).length
    const page = await e.get('/ui/roles/helper')
    const once = e.hidden(page.html, '_once')
    const note = `给甲用 ${REGISTERED}`
    const first = e.post('/ui/roles/helper/credentials', { _once: once, note })
    await until(() => hold.calls() === 1)
    const second = await e.post('/ui/roles/helper/credentials', { _once: once })
    expect(second.status).toBe(202)
    expect(second.html).not.toContain('已签发')
    hold.release()
    const failed = await first
    expect(failed.status).toBeGreaterThanOrEqual(400)
    expect(failed.res.headers.get('cache-control')).toBe('no-store')
    expect(failed.html).toContain(left)
    expect(failed.html).toMatch(/id="cred-note" name="note" maxlength="200" value="给甲用 [^"]+"/)
    expect(failed.html).not.toContain(REGISTERED)
    expect(failed.html).not.toContain('data-secret')
    const again = await e.post('/ui/roles/helper/credentials', { _once: once })
    expect(again.status).toBe(409)
    expect(again.html).toContain('这张签发表单已经过期')
    expect(hold.calls()).toBe(1)
    expect(registryIds(e).length).toBe(before)
  })

  test('类别不一致：说明原因，备注回填并遮蔽，没有签发', async () => {
    const e = await setup()
    const before = registryIds(e).length
    const page = await e.get('/ui/roles/helper')
    writePrincipal(e.home, 'helper', {
      name: '写作助手',
      kind: 'automated',
      workspaces: [WS],
      claim_minutes: 60,
    })
    const r = await e.post('/ui/roles/helper/credentials', {
      _once: e.hidden(page.html, '_once'),
      note: `备注 ${REGISTERED}`,
    })
    expect(r.status).toBe(409)
    expect(r.html).toContain('data-error-code="role_kind_immutable"')
    expect(r.html).toMatch(/id="cred-note" name="note" maxlength="200" value="备注 [^"]+"/)
    expect(r.html).not.toContain(REGISTERED)
    expect(registryIds(e).length).toBe(before)
  })

  test('角色文件失效：说明要先改好角色文件，不给签发表单，没有签发', async () => {
    const e = await setup()
    const before = registryIds(e).length
    const page = await e.get('/ui/roles/helper')
    writeFileSync(principalPath(e.home, 'helper'), `name: [\nnote: ${REGISTERED}\n`)
    const r = await e.post('/ui/roles/helper/credentials', {
      _once: e.hidden(page.html, '_once'),
      note: `备注 ${REGISTERED}`,
    })
    expect(r.status).toBe(422)
    expect(r.html).toContain('data-error-code="invalid_role"')
    expect(r.html).toContain('data-role-problems')
    expect(r.html).not.toContain('data-form="issue"')
    expect(r.html).not.toContain(REGISTERED)
    expect(registryIds(e).length).toBe(before)
  })
})

describe('撤销与删除只成功了一部分', () => {
  test('撤销没写进登记表、凭据文件也没删掉：显示文件路径、未保存提醒和"重试保存撤销"；恢复后重试成功', async () => {
    const e = await setup()
    const { credential, r } = await issueOnPage(e, 'helper', '给甲')
    const file = unescapeHtml(/凭据文件：<code>([^<]+)<\/code>/.exec(r.html)?.[1] ?? '')
    expect(existsSync(file)).toBe(true)
    const unlockState = readOnly(dirname(hubTokensPath(e.home)))
    const unlockCreds = readOnly(credentialsDir(e.home))
    const failed = await e.post(`/ui/roles/helper/credentials/${credential}/revoke`)
    expect(failed.status).toBeGreaterThanOrEqual(500)
    expect(failed.html).toContain(`data-revoke-retry="${credential}"`)
    expect(failed.html).toContain('撤销还没保存进登记表')
    expect(failed.html).toContain(file)
    expect(failed.html).toContain(
      `action="/ui/roles/helper/credentials/${credential}/revoke" enctype="multipart/form-data" data-form="revoke-retry"`,
    )
    expect(failed.html).toContain('重试保存撤销')
    // 列表里这一份已是撤销状态，记录下没有撤销按钮（重试只在这次的失败提示里）。
    const li = failed.html.slice(failed.html.indexOf(`data-credential-id="${credential}"`))
    const item = li.slice(0, li.indexOf('</li>'))
    expect(item).toContain('data-state="revoked"')
    expect(item).not.toContain('data-form="revoke"')
    expect(registryIds(e).find((t) => t.id === credential)?.revoked_at).toBeNull()

    unlockState()
    unlockCreds()
    const retried = await e.post(`/ui/roles/helper/credentials/${credential}/revoke`)
    expect(retried.status).toBe(303)
    expect((await e.get(retried.location ?? '')).html).toContain(`data-revoked="${credential}"`)
    expect(registryIds(e).find((t) => t.id === credential)?.revoked_at).not.toBeNull()
    expect(existsSync(file)).toBe(false)
    // 正常打开详情页：已撤销的记录没有重试入口。
    expect((await e.get('/ui/roles/helper')).html).not.toContain('data-revoke-retry')
  })

  test('删除没提交到配置仓库：写明凭据已撤销、角色文件已删，请先检查配置仓库；没删掉的文件照列，不说找不到角色', async () => {
    const e = await setup()
    const { r } = await issueOnPage(e, 'helper', '给甲')
    const file = unescapeHtml(/凭据文件：<code>([^<]+)<\/code>/.exec(r.html)?.[1] ?? '')
    const lock = join(raindownPaths(e.home).config, '.git', 'index.lock')
    writeFileSync(lock, '')
    restores.push(() => rmSync(lock, { force: true }))
    readOnly(credentialsDir(e.home))
    const removed = await e.post('/ui/roles/helper/remove')
    expect(removed.status).toBeGreaterThanOrEqual(500)
    expect(removed.html).toContain(
      '凭据已全部撤销，角色文件已删除，但删除记录没能保存到配置仓库。请先检查配置仓库。',
    )
    expect(removed.html).toContain(`这份凭据文件没能删掉，请手动删除：${file}`)
    expect(removed.html).not.toContain('找不到这个角色')
    expect(existsSync(principalPath(e.home, 'helper'))).toBe(false)
    const helper = registryIds(e).filter((t) => t.actor === 'role:helper')
    expect(helper.length).toBe(3)
    expect(helper.every((t) => t.revoked_at !== null)).toBe(true)
  })
})

describe('接不下去的试单', () => {
  const stoppedPages = async (e: UiEnv, role: string, run: string, after: string) => {
    const pages = [
      (await e.get(after)).html,
      (await e.get(`/ui/roles/${role}/trials/${run}`)).html,
      (await e.get(`/ui/roles/${role}`)).html,
    ]
    return pages
  }

  test('领取时那份凭据已撤销：结果页、旧试单地址和详情页都不再给提示词，说明原因并引导重跑；账本不变', async () => {
    const e = await setup()
    const started = await e.post('/ui/roles/bot2/trials')
    const run = /\/trials\/(tr-[0-9a-f]{12})/.exec(started.location ?? '')?.[1] ?? ''
    const shown = e.trials?.show('bot2', run)
    if (!shown?.ok) throw new Error('试单不在')
    const main = shown.data.main_task_id
    expect((await e.roleCall(3, 'POST', `/v1/tasks/${main}/claim`, {})).status).toBe(200)
    expect((await e.get(`/ui/roles/bot2/trials/${run}`)).html).toContain('data-trial-prompt')
    const revoked = await e.post('/ui/roles/bot2/credentials/tok_000000000003/revoke')
    expect(revoked.status).toBe(303)
    const seq = e.store.seq()
    for (const html of await stoppedPages(e, 'bot2', run, revoked.location ?? '')) {
      expect(html).toContain('data-trial-stopped')
      expect(html).toContain('这一轮领取时用的那份凭据已经撤销，这一轮接不下去了')
      expect(html).not.toContain('data-trial-prompt')
      expect(html).not.toContain('把下面这段话原样交给工具')
      expect(html).toContain('data-step="claimed" data-passed="true"')
    }
    expect(e.store.seq()).toBe(seq)
    expect(e.store.getTask(main)?.status).toBe('running')
  })

  test('主任务的项目被移出范围：三处同样不给提示词，说明原因；账本不变', async () => {
    const e = await setup()
    const started = await e.post('/ui/roles/bot/trials')
    const run = /\/trials\/(tr-[0-9a-f]{12})/.exec(started.location ?? '')?.[1] ?? ''
    const shown = e.trials?.show('bot', run)
    if (!shown?.ok) throw new Error('试单不在')
    const main = shown.data.main_task_id
    expect((await e.roleCall(2, 'POST', `/v1/tasks/${main}/claim`, {})).status).toBe(200)
    const edited = await e.post('/ui/roles/bot', {
      name: '自动评审',
      kind: 'automated',
      workspaces: ['ws/xuanxue-saas'],
      can: 'task_create',
      claim_minutes: '60',
    })
    expect(edited.status).toBe(303)
    const seq = e.store.seq()
    for (const html of await stoppedPages(e, 'bot', run, edited.location ?? '')) {
      expect(html).toContain('这一轮试单所在的项目已经不在它的范围里')
      expect(html).not.toContain('data-trial-prompt')
    }
    expect(e.store.seq()).toBe(seq)
    expect(e.store.getTask(main)?.status).toBe('running')
  })
})
