import { afterAll, describe, expect, test } from 'bun:test'
import { readdirSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { join, relative } from 'node:path'
import { openDatabase, raindownPaths } from '../packages/core/src/index.ts'
import {
  brainDir,
  brainGit,
  call,
  copyHome,
  docOf,
  GLOBAL,
  kbWorld,
  kbWrite,
  leaseDispatch,
  NORM,
  normDoc,
  propose,
  queueManaged,
  WS,
} from './knowledge-e2e-fixtures.ts'
import {
  addRole,
  type Json,
  local,
  marker,
  newTask,
  type World,
} from './observations-e2e-fixtures.ts'

/**
 * 知识库不开模型的端到端测试（add-reviewed-knowledge 第 10 节）：验收 3"外部调研"。
 *
 * 角色 researcher 经真实接口写一条外部调研（标题、摘要、正文、出处各一个运行时标记串）。"同一请求、两份库"：
 * 这份库停机后整份复制，复制品里把这条调研从 brain 的历史里删掉（文件与 `log.md` 那一行，空了的提交去掉），
 * 两边就只差这一条；两个中枢在同一假时刻起来，普通角色（和已失去资格的提议角色）发同一批请求，比较状态码、
 * 去掉时间类之后的响应头与响应体，逐字节相同。
 *
 * 已有中枢级测试覆盖、这里不重写的组合：八种身份逐个路径的两份库对照、读到一半失去资格、笔记只有外部出处
 * （`hub/test/research-isolation.test.ts`）；写入的各种拒绝（`hub/test/kb-research-write.test.ts`）。
 *
 * 第 10.8 节：环境变量 `RAINDOWN_E2E_BREAK=10.3` 时故意改坏一个断言（见"10.8 改坏的断言"），由
 * `knowledge-e2e-output.test.ts` 在子进程里跑；`RAINDOWN_E2E_LEAK_FILE` 给出时把本次的标记串与凭据明文写进去，
 * 供它在捕获的输出里搜；`RAINDOWN_E2E_BREAK=10.3-leak` 时多一个直接比较原文的坏断言，作为输出检查的正向对照。
 * 平时都不设。
 */

const BREAK = process.env.RAINDOWN_E2E_BREAK === '10.3'
/** 10.8 的正向对照：故意写一个直接比较原文的坏断言，证明输出检查真能搜到漏出来的标记串。 */
const LEAKY = process.env.RAINDOWN_E2E_BREAK === '10.3-leak'
const T0 = local(2031, 1, 6, 10)
const QUERY = '竞品定价'
const MARKS = {
  title: marker('title'),
  summary: marker('summary'),
  body: marker('body'),
  source: marker('source'),
}
const marks = Object.values(MARKS)
const hasMark = (text: string) => marks.some((m) => text.includes(m))

/** 时间类响应头不比（各自的当前时间）；其余响应头、状态码与响应体逐字节比。 */
const TIME_HEADERS = new Set(['date'])
async function shot(w: World, path: string, token: string, body?: unknown) {
  const r = await call(w, body === undefined ? 'GET' : 'POST', path, { token, body })
  return {
    status: r.status,
    headers: r.headers.filter(([k]) => !TIME_HEADERS.has(k.toLowerCase())),
    bytes: r.bytes,
    text: r.text,
    body: r.body,
  }
}

/** 数据目录里除调研文件、git 对象和专用调研索引以外的全部文件，含没有标记串的个数与有标记的路径。 */
function scanHome(home: string, researchFile: string) {
  const hits: string[] = []
  let files = 0
  const walk = (dir: string) => {
    for (const name of readdirSync(dir)) {
      const abs = join(dir, name)
      const rel = relative(home, abs)
      if (
        rel === researchFile ||
        rel === 'brain/.git/objects' ||
        /^state\/index\.db(?:-wal|-shm)?$/.test(rel)
      )
        continue
      if (statSync(abs).isDirectory()) walk(abs)
      else {
        files++
        if (hasMark(readFileSync(abs, 'latin1')) || hasMark(readFileSync(abs, 'utf8')))
          hits.push(rel)
      }
    }
  }
  walk(home)
  return { files, hits }
}

/** brain 工作区（不含 .git）的全部文件：相对路径 → 内容。 */
function brainFiles(dir: string): Map<string, string> {
  const out = new Map<string, string>()
  const walk = (d: string) => {
    for (const name of readdirSync(d)) {
      const abs = join(d, name)
      if (name === '.git') continue
      if (statSync(abs).isDirectory()) walk(abs)
      else out.set(relative(dir, abs), readFileSync(abs, 'utf8'))
    }
  }
  walk(dir)
  return out
}

/** 索引库里除外部调研专用两张表（及其全文索引的影子表）以外的每张表，逐行找标记串。 */
async function trustedIndexHits(home: string) {
  const db = await openDatabase(join(raindownPaths(home).state, 'index.db'))
  try {
    const tables = (
      db.prepare("SELECT name FROM sqlite_master WHERE type = 'table'").all() as { name: string }[]
    ).map((t) => t.name)
    // 按表名前缀分组，只用来核对存放位置；读取外部调研仍只经 core 的函数（见 research-table-guard）。
    const group = (t: string) => t.split('_')[0]
    const research = tables.filter(
      (t) =>
        group(t) === 'research' &&
        /^(entries|search(?:_(?:data|idx|content|docsize|config))?)$/.test(
          t.split('_').slice(1).join('_'),
        ),
    )
    const trusted = tables.filter((t) => !research.includes(t) && group(t) !== 'sqlite')
    const hits = trusted.filter((t) =>
      hasMark(JSON.stringify(db.prepare(`SELECT * FROM "${t}"`).all())),
    )
    const inResearch = research.some((t) =>
      hasMark(JSON.stringify(db.prepare(`SELECT * FROM "${t}"`).all())),
    )
    return { trusted: trusted.length, hits, inResearch }
  } finally {
    db.close()
  }
}

describe('验收 3：外部调研', () => {
  let a: World
  let b: World
  afterAll(async () => {
    await a?.close()
    await b?.close()
  }, 60_000)

  test('researcher 经接口写入、未核实；普通角色与失去资格的提议角色在两份库上逐字节相同；派生物、账本与日志里没有标记；命令行单列"外部调研（未核实）"；researcher 自己检索命中、读到正文', async () => {
    a = await kbWorld(T0)
    b = await kbWorld(T0)
    await a.start()
    expect((await kbWrite(a, NORM, normDoc(1, '第一版：写明怎么核实'))).code).toBe(0)
    const researcher = await addRole(a, 'researcher', [
      '--kind',
      'automated',
      '--workspace',
      WS,
      '--reads-external',
      '--can',
      'kb_research',
    ])
    // fr 能读外部内容、能提知识修改；aa 是普通角色（不能读外部内容）。
    const fr = await addRole(a, 'fr', [
      '--kind',
      'automated',
      '--workspace',
      WS,
      '--workspace',
      GLOBAL,
      '--reads-external',
      '--can',
      'kb_propose',
    ])
    const aa = await addRole(a, 'aa', [
      '--kind',
      'automated',
      '--workspace',
      WS,
      '--workspace',
      GLOBAL,
    ])
    if (process.env.RAINDOWN_E2E_LEAK_FILE) {
      writeFileSync(
        process.env.RAINDOWN_E2E_LEAK_FILE,
        JSON.stringify([...marks, a.userToken, researcher.token, fr.token, aa.token]),
      )
    }
    // 一张固定了规范、指给 aa 的任务，在写调研之前建好并领取。
    const task = await newTask(a, { goal: `看一下${QUERY}`, assignee: 'aa' })
    expect((await a.api('POST', `/v1/tasks/${task.id}/claim`, {}, aa.token)).status).toBe(200)
    // 一张 ws/demo 的托管任务排着：两边中枢起来后各由节点领一次，拿派工令牌做字段查询（角色不能字段查询）。
    await queueManaged(a, WS)

    // researcher 经接口写一条：成功，只回编号、项目、到期日。
    const written = await a.api(
      'POST',
      '/v1/kb/research',
      {
        workspace: WS,
        title: `${QUERY} ${MARKS.title}`,
        summary: `摘要 ${MARKS.summary}`,
        body: `正文 ${MARKS.body}\n`,
        sources: [`https://example.com/${MARKS.source}`],
      },
      researcher.token,
    )
    const R = String(written.body?.data?.id ?? '')
    expect([
      written.status,
      /^research\/demo\/r-[0-9a-f]{12}$/.test(R),
      hasMark(written.text),
    ]).toEqual([200, true, false])
    // 本人写一条可信条目，外部调研是它的出处之一。
    const pricing = docOf(
      {
        type: 'plan',
        title: `${QUERY}的应对`,
        summary: '按竞品定价调整套餐',
        workspace: WS,
        sources: ['用户确认（2031-01-06）', R],
        verified_on: '2031-01-06',
      },
      '先看竞品，再定套餐。\n',
    )
    expect((await kbWrite(a, 'internal/pricing', pricing)).code).toBe(0)
    // fr 提一份引用它的差异，之后本人把 fr 移出 ws/demo（它此刻看不到这条调研了）。
    const diff = await propose(
      a,
      fr.token,
      'internal/pricing-note',
      docOf(
        {
          type: 'note',
          title: `${QUERY}笔记`,
          summary: '笔记',
          sources: ['用户确认（2031-01-06）', R],
        },
        '记一笔。\n',
      ),
    )
    expect(diff.status).toBe(201)
    expect((await a.rd(['role', 'edit', 'fr', '--workspace', GLOBAL])).code).toBe(0)

    // 正向对照：researcher 检索标题里的标记能命中（在包住的 data 里），kb_get 读到正文与出处，标着未核实。
    const hit = await a.api(
      'POST',
      '/v1/kb/search',
      { query: MARKS.title, research: true },
      researcher.token,
    )
    const items = hit.body?.data?.research?.items ?? []
    const got = await a.api('POST', '/v1/kb/get', { id: R }, researcher.token)
    const hitTitle = items.some((i: Json) => i.id === R) && hit.text.includes(MARKS.title)
    // 10.8 改坏的断言：正向对照命中标题（改坏时断言它没命中）。
    expect(hitTitle).toBe(!BREAK)
    if (LEAKY) expect(hit.text).toBe('')
    expect([
      got.status,
      got.body?.data?.unverified,
      got.text.includes(MARKS.body),
      got.text.includes(MARKS.source),
    ]).toEqual([200, true, true, true])
    // 命令行人读输出：默认查不到，带 --research 在"外部调研（未核实）"下列出。
    const plain = await a.rd(['kb', 'search', QUERY], { json: false })
    const withResearch = await a.rd(['kb', 'search', QUERY, '--research'], { json: false })
    expect(plain.code).toBe(0)
    expect([
      plain.out.includes(R),
      withResearch.code,
      withResearch.out.includes('外部调研（未核实）'),
      withResearch.out.includes(R),
    ]).toEqual([false, 0, true, true])
    await a.stop()

    // 磁盘：除调研文件、git 对象和专用调研索引外，找不到标记；调研文件与专用表里确实有（扫描器的正向对照）。
    const researchFile = `brain/${R}.md`
    const disk = scanHome(a.home, researchFile)
    const index = await trustedIndexHits(a.home)
    expect([
      disk.files > 20,
      disk.hits,
      hasMark(readFileSync(join(a.home, researchFile), 'utf8')),
      index.trusted > 0,
      index.hits,
      index.inResearch,
      hasMark(a.hubLog()),
    ]).toEqual([true, [], true, true, [], true, false])

    // —— 两份库：b 是 a 的整份复制，再从 brain 的历史里删掉这条调研。
    copyHome(a, b)
    const hex = R.slice(R.lastIndexOf('/') + 1)
    const filtered = await b.sb.run(
      [
        'git',
        '-C',
        brainDir(b),
        'filter-branch',
        '-f',
        '--prune-empty',
        '--tree-filter',
        `rm -f '${R}.md' && grep -v '${hex}' log.md > log.tmp; mv log.tmp log.md`,
        'HEAD',
      ],
      { ...b.sb.env(), FILTER_BRANCH_SQUELCH_WARNING: '1' },
    )
    expect(filtered.code).toBe(0)
    expect((await brainGit(b, ['update-ref', '-d', 'refs/original/refs/heads/main'])).code).toBe(0)
    // 只差这一条：两边 brain 的工作区（不含 .git）只有调研文件与 log.md 不同，log.md 只差含这个编号的那一行。
    const filesA = brainFiles(brainDir(a))
    const filesB = brainFiles(brainDir(b))
    const differing = [...new Set([...filesA.keys(), ...filesB.keys()])]
      .filter((p) => filesA.get(p) !== filesB.get(p))
      .sort()
    const logLines = (m: Map<string, string>) => (m.get('log.md') ?? '').split('\n')
    expect([
      differing,
      logLines(filesA)
        .filter((l) => !l.includes(hex))
        .join('\n') === filesB.get('log.md'),
      logLines(filesA).length - logLines(filesB).length,
    ]).toEqual([['log.md', `${R}.md`].sort(), true, 1])
    // 可丢弃的索引两边都删掉，起来时整体重建。
    for (const w of [a, b]) rmSync(join(raindownPaths(w.home).state, 'index.db'), { force: true })
    await a.start()
    await b.start()
    // 同一有资格的调用者确认两份库重建后确实一有一无。
    const yes = await shot(a, '/v1/kb/get', researcher.token, { id: R })
    const no = await shot(b, '/v1/kb/get', researcher.token, { id: R })
    expect([
      yes.status,
      marks.every((m) => yes.text.includes(m)),
      no.status,
      no.body?.error?.code,
    ]).toEqual([200, true, 404, 'not_found'])
    const dispatch = { a: await leaseDispatch(a), b: await leaseDispatch(b) }

    // 同一批请求：普通角色 aa 的 kb_get、kb_search（默认与 research: true）、字段查询、可信条目读取、任务说明与合同；
    // 失去资格的 fr 看建议列表与详情。
    const requests: [string, string, unknown?][] = [
      ['/v1/kb/get', aa.token, { id: R }],
      ['/v1/kb/search', aa.token, { query: QUERY }],
      ['/v1/kb/search', aa.token, { query: QUERY, research: true }],
      ['/v1/kb/search', aa.token, { query: MARKS.title, research: true }],
      ['/v1/kb/query', aa.token, { filters: [`workspace=${WS}`] }],
      ['/v1/kb/get', aa.token, { id: 'internal/pricing' }],
      [`/v1/tasks/${task.id}`, aa.token],
      [`/v1/tasks/${task.id}?section=contract`, aa.token],
      ['/v1/suggestions', fr.token],
      [`/v1/suggestions/${diff.id}`, fr.token],
    ]
    // 派工令牌各是各的（只在中枢内存里），请求相同。
    const DISPATCH = 'dispatch'
    requests.push(
      ['/v1/kb/query', DISPATCH, { filters: [`workspace=${WS}`] }],
      ['/v1/kb/search', DISPATCH, { query: QUERY, research: true }],
      ['/v1/kb/get', DISPATCH, { id: R }],
      [`/v1/tasks/${task.id}/claim`, aa.token, {}],
    )
    const pairs: [Awaited<ReturnType<typeof shot>>, Awaited<ReturnType<typeof shot>>][] = []
    for (const [path, token, body] of requests) {
      const as = (w: 'a' | 'b') => (token === DISPATCH ? dispatch[w] : token)
      pairs.push([await shot(a, path, as('a'), body), await shot(b, path, as('b'), body)])
    }
    // 先断言两边都有内容，再断言其中一边是预期的样子，最后逐字节比。
    expect(pairs.every(([x, y]) => x.text.length > 0 && y.text.length > 0)).toBe(true)
    const [
      getR,
      search,
      searchR,
      searchMark,
      roleQuery,
      trusted,
      brief,
      contract,
      list,
      show,
      query,
      dispatchSearch,
      dispatchGet,
      claimed,
    ] = pairs.map(([x]) => x)
    expect([
      getR?.status,
      getR?.body?.error?.code,
      search?.status,
      search?.body?.data?.results?.some((r: Json) => r.id === 'internal/pricing'),
      searchR?.body?.data?.research?.items,
      searchMark?.body?.data?.research?.items,
      roleQuery?.status,
      trusted?.status,
      trusted?.body?.data?.fields?.sources,
      brief?.status,
      contract?.body?.data?.knowledge?.norms?.[0]?.version,
      list?.body?.data?.suggestions?.map((s: Json) => s.id),
      show?.status,
      query?.body?.data?.results?.some((r: Json) => r.id === 'internal/pricing'),
      dispatchSearch?.body?.data?.research?.items,
      dispatchGet?.body?.error?.code,
    ]).toEqual([
      404,
      'not_found',
      200,
      true,
      [],
      [],
      403,
      200,
      ['用户确认（2031-01-06）'],
      200,
      1,
      [diff.id],
      200,
      true,
      [],
      'not_found',
    ])
    expect([claimed?.status, claimed?.body?.data?.brief?.norms?.items?.[0]?.version]).toEqual([
      200, 1,
    ])
    const same = pairs.map(
      ([x, y], i) =>
        `${requests[i]?.[0]} ${x.status === y.status && JSON.stringify(x.headers) === JSON.stringify(y.headers) && x.bytes.equals(y.bytes)}`,
    )
    expect(same).toEqual(requests.map(([path]) => `${path} true`))
    // 两份库的响应里都没有标记串。
    expect(pairs.some(([x, y]) => hasMark(x.text) || hasMark(y.text))).toBe(false)
    await a.stop()
    await b.stop()
    // 重启、查询与错误回执也会留下日志；先前的扫描尚未覆盖这些调用。
    for (const w of [a, b]) {
      expect(hasMark(w.hubLog())).toBe(false)
      expect(scanHome(w.home, researchFile).hits).toEqual([])
      expect((await trustedIndexHits(w.home)).hits).toEqual([])
      const history = await brainGit(w, ['log', '--format=%B'])
      expect([history.code, hasMark(history.out)]).toEqual([0, false])
    }
  }, 120_000)
})
