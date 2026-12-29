import { afterEach, describe, expect, setDefaultTimeout, test } from 'bun:test'
import { createHash } from 'node:crypto'
import {
  DATASET_EXAMPLE,
  DATASET_SECTIONS,
  searchIndex,
  suggestionDigest,
  writeKnowledge,
} from '@raindown/core'
import { WS } from './delivery-fixtures.ts'
import { ev, sg } from './kb-auto-fixtures.ts'
import {
  approveKb,
  BOT2,
  CURATOR,
  commits,
  fingerprintKb,
  type KbEnv,
  kbEnv,
  proposedKb,
  proposeKb,
  readBrain,
} from './kb-diff-fixtures.ts'
import { must } from './ledger-helpers.ts'

/** 资料库页（add-playbook-pages P10）。 */

setDefaultTimeout(60_000)
const envs: KbEnv[] = []
afterEach(async () => {
  for (const e of envs.splice(0)) await e.cleanup()
})
const sha = (s: string) => createHash('sha256').update(s, 'utf8').digest('hex')
const { id: ID } = DATASET_EXAMPLE
const TEXT = DATASET_EXAMPLE.text.replace('ws/demo', WS)
async function start() {
  const e = await kbEnv()
  envs.push(e)
  const save = (content: string) => writeKnowledge(e.home, { id: ID, content }, { actor: 'user' })
  return { e, save }
}
/** 去掉一节：连标题带内容。 */
const without = (text: string, name: string) =>
  text.replace(new RegExp(`## ${name}\\n[\\s\\S]*?(?=\\n## |$)`), '')

test('样例原样存得进；搜“退款口径”找得到；能进项目的 bot 读到全文', async () => {
  const { e, save } = await start()
  e.must(await save(TEXT))
  expect(readBrain(e, `${ID}.md`)).toBe(TEXT)
  const hit = await searchIndex(e.home, { query: '退款口径' }, { kind: 'user' })
  expect(hit.ok && hit.data.results.map((r) => r.id)).toContain(ID)
  const read = await e.roleCall(BOT2, 'POST', '/v1/kb/get', { id: ID })
  expect(read.status).toBe(200)
  expect(JSON.stringify(read.body)).toContain('检验口径')
  expect(JSON.stringify(read.body)).toContain('select count(*)')
})

describe('缺的一次列全，brain 没有提交', () => {
  test('缺 updates 和“谁能写”；五节一节都没有', async () => {
    const { e, save } = await start()
    const before = await commits(e)
    const said = async (text: string) => {
      const r = await save(text)
      if (r.ok) throw new Error('不该存进去')
      expect(r.error.code).toBe('validation_failed')
      return JSON.stringify(r.error)
    }
    const two = await said(without(TEXT, '谁能写').replace(/^updates:.*\n/m, ''))
    expect([two.includes('updates'), two.includes('缺少“谁能写”')]).toEqual([true, true])
    expect(two).not.toContain('缺少“口径”')
    const all = await said(DATASET_SECTIONS.reduce(without, TEXT))
    expect(DATASET_SECTIONS.filter((s) => !all.includes(`缺少“${s}”`))).toEqual([])
    // 有标题没内容、只剩注释、标题写在代码块里，都算缺。
    const empty = without(TEXT, '谁能写')
    for (const s of [
      '## 谁能写\n',
      '## 谁能写\n<!-- 待补 -->\n',
      '```\n## 谁能写\n只有后台\n```\n',
      '<!--\n## 谁能写\n只有后台\n-->\n',
    ])
      expect(await said(`${empty}\n${s}`)).toContain('缺少“谁能写”')
    expect(await commits(e)).toBe(before)
  })

  test('代码块里的注释不算注释；技能的附件不是资料库页，不核', async () => {
    const { e, save } = await start()
    const quoted = TEXT.replace('只有商店后台会写。', '```html\n<!--\n```\n只有后台会写。')
    e.must(await save(quoted))
    const skill = (path: string, content: string) =>
      writeKnowledge(e.home, { id: `skills/hello${path}`, content }, { actor: 'user' })
    e.must(await skill('', `---\nname: hello\ndescription: 打招呼\n---\n用法\n`))
    e.must(await skill('/template.md', without(TEXT, '谁能写')))
  })

  test('角色提、批准同样核；别的资源不受影响', async () => {
    const { e } = await start()
    const bad = await proposeKb(e, CURATOR, ID, without(TEXT, '口径'))
    expect([bad.body.error?.code, bad.text.includes('缺少“口径”')]).toEqual([
      'validation_failed',
      true,
    ])
    const id = await proposedKb(e, CURATOR, ID, TEXT)
    expect((await approveKb(e, id, { fingerprint: await fingerprintKb(e, id) })).body.ok).toBe(true)
    const domain = await writeKnowledge(
      e.home,
      {
        id: 'internal/site',
        content: `---\ntype: resource\nresource_kind: domain\ntitle: 主站\nsummary: 主站域名\nworkspace: ${WS}\nsources: [用户确认（2026-12-29）]\nverified_on: 2026-12-29\n---\n正文\n`,
      },
      { actor: 'user' },
    )
    expect(domain.ok).toBe(true)
  })
})

test('连接串里有密码：头部、正文、角色提都被拒，返回里没有这个密码；端口和 @ 不误伤', async () => {
  const { e, save } = await start()
  const secret = ['hunter', '2', 'orders'].join('-')
  const url = `postgres://reader:${secret}@db.example.com:5432/orders`
  const read = (line: string) => TEXT.replace(/^read_with:.*$/m, `read_with: "${line}"`)
  const before = await commits(e)
  for (const text of [
    read(url),
    read(`host=db.example.com user=reader ${'pass'}word=${secret}`),
    read(`host=db user=demo ${'pass'}word='${secret}'`),
    read(`host=db user=demo ${'pass'}word = ${secret}`),
    read(`server=db;uid=demo;${'pw'}d=${secret}`),
    TEXT.replace(/^read_with:.*$/m, `read_with: >-\n  host=db\n  ${'pass'}wd = "${secret}"`),
    `${TEXT}\n连接：${url}\n`,
  ]) {
    const r = await save(text)
    if (r.ok) throw new Error('不该存进去')
    expect(JSON.stringify(r)).not.toContain(secret)
    expect(JSON.stringify(r)).toContain('连接串有密码')
    const asked = await proposeKb(e, CURATOR, ID, text)
    expect([asked.body.ok, asked.text.includes(secret)]).toEqual([false, false])
  }
  expect(await commits(e)).toBe(before)
  e.must(await save(read('https://admin.example.com:8443/@team 用自己的账号登录')))
})

test('连接串里有密码：升级前提的那份，批准时也拦', async () => {
  const { e } = await start()
  const secret = ['hunter', '2', 'orders'].join('-')
  const after = TEXT.replace(/^read_with:.*$/m, `read_with: host=db ${'pass'}word = ${secret}`)
  // 升级前提的：提的时候还没有这道检查，直接写进账本。
  const content = {
    workspace: WS,
    by: 'curator',
    kind: 'kb_diff' as const,
    kb_diff: { tier: 'internal' as const, path: ID, base: null, after, after_digest: sha(after) },
    why: '写下来',
    touches: ['other' as const],
    target: ID,
  }
  const id = sg(1)
  const event = ev('suggestion.created', { id, ...content, digest: suggestionDigest(content) })
  must(e.store.append(event, { actor: 'role:curator' }))
  const before = await commits(e)
  const r = await approveKb(e, id, { fingerprint: await fingerprintKb(e, id) })
  expect(r.body.ok).toBe(false)
  expect(JSON.stringify(r.body)).toContain('连接串有密码')
  expect(JSON.stringify(r.body)).not.toContain(secret)
  expect(await commits(e)).toBe(before)
})

test('占位的密码、不是连接串的 pwd 不拦', async () => {
  const { e, save } = await start()
  e.must(
    await save(
      `${TEXT}\n先 pwd=/tmp，再查 where password = ?。\n${[
        'password=',
        "password=''",
        'password=$ORDERS_PW',
        'password=<向管理员要>',
        'password={pw}',
        'password=***',
        'password=:pw',
        'host=db pwd=?',
        'postgres://reader:<密码>@db/orders',
        'postgres://reader:$PW@db/orders',
      ].join('\n')}\n`,
    ),
  )
})

test('常用查询只是文字：会写数据的语句照样存、搜、读，内容一个字不变，没有往外连', async () => {
  const { e, save } = await start()
  const hits: string[] = []
  const db = Bun.serve({
    port: 0,
    hostname: '127.0.0.1',
    fetch(req) {
      hits.push(req.url)
      return new Response('')
    },
  })
  try {
    const text = `${TEXT.replace(/^read_with:.*$/m, `read_with: http://127.0.0.1:${db.port}/orders`)}\n\`\`\`sql\ndelete from orders;\n\`\`\`\n`
    e.must(await save(text))
    await searchIndex(e.home, { query: 'delete from orders' }, { kind: 'user' })
    await e.roleCall(BOT2, 'POST', '/v1/kb/get', { id: ID })
    await e.create()
    expect(readBrain(e, `${ID}.md`)).toBe(text)
    expect(hits).toEqual([])
  } finally {
    db.stop(true)
  }
})
