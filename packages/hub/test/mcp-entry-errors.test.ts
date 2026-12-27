import { afterAll, expect, test } from 'bun:test'
import { mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { sha256Hex } from '../src/index.ts'
import { AA, roleSecret } from './mcp-entry-fixtures.ts'

/**
 * MCP 网络入口的出错映射、不回显与受控挂起（add-bot-access 2.9；role-network-entry "出错格式与不回显"
 * 的"请求里带标记串""内部出错""内部处理挂住"）。在子进程里跑 `fixtures/mcp-entry-errors-probe.ts`，
 * 捕获它的全部输出（含中枢日志与异常栈）；断言只比较状态码、机器码和"是否含标记、凭据、摘要"的布尔值。
 */

const dir = mkdtempSync(join(tmpdir(), 'raindown-entry-errors-'))
afterAll(() => rmSync(dir, { recursive: true, force: true }))

test('三种信封各自的出错格式、固定文字、不带标记凭据摘要；三种挂起 5 秒左右只回一次、内部只发一次；输出里也没有', async () => {
  const marker = `mk${crypto.randomUUID().replaceAll('-', '')}`
  const out = join(dir, 'result.json')
  const child = Bun.spawn(
    [process.execPath, join(import.meta.dir, 'fixtures', 'mcp-entry-errors-probe.ts')],
    {
      env: { ...process.env, RAINDOWN_ENTRY_PROBE_MARKER: marker, RAINDOWN_ENTRY_PROBE_OUT: out },
      stdout: 'pipe',
      stderr: 'pipe',
    },
  )
  const [stdout, stderr, code] = await Promise.all([
    new Response(child.stdout).text(),
    new Response(child.stderr).text(),
    child.exited,
  ])
  const output = `${stdout}\n${stderr}`
  const secret = roleSecret(AA)
  // 输出：确实捕获到了（正向对照），没有标记、凭据、摘要。
  expect([
    code,
    output.includes(`entry-probe-canary-${marker.length}`),
    output.includes(marker),
    output.includes(secret),
    output.includes(sha256Hex(secret)),
  ]).toEqual([0, true, false, false, false])
  // biome-ignore lint/suspicious/noExplicitAny: 子进程交回的结果
  const r = JSON.parse(readFileSync(out, 'utf8')) as Record<string, any>
  expect(r.crashed).toBeUndefined()
  const clean = { marker: false, secret: false, digest: false }
  const row = (name: string) => {
    const x = r[name]
    return [name, x.status, x.v1 ?? x.rpc ?? x.tool, x.id, x.hasData, x.leak]
  }
  expect(
    [
      'bad-json',
      'params-array',
      'version-header',
      'unknown-method',
      'cursor-number',
      'unknown-tool',
      'bad-args',
      'internal-500',
      'transport-throw',
      'handler-throw',
      'hang-response',
      'hang-body',
      'slow-then-hang-body',
    ].map(row),
  ).toEqual([
    // 信封层：/v1 信封，没有可信的 id。
    ['bad-json', 400, 'invalid_arguments', null, false, clean],
    ['params-array', 400, 'invalid_arguments', null, false, clean],
    // 版本不认识（add-bot-connect D10）：规范给了专门的码，附上支持哪些；同样没有可信的 id。
    ['version-header', 400, -32022, null, true, clean],
    // JSON-RPC 层：200、数字码、带回 id。
    ['unknown-method', 200, -32601, 'req-1', false, clean],
    ['cursor-number', 200, -32602, 'req-1', false, clean],
    // 工具层：200 的工具结果、机器码在正文里、带回 id。
    ['unknown-tool', 200, 'unknown_tool', 'req-1', false, clean],
    ['bad-args', 200, 'invalid_arguments', 'req-1', false, clean],
    // ② 内部请求回 500：工具结果 internal_error。
    ['internal-500', 200, 'internal_error', 'req-1', false, clean],
    // ③ 传输本身抛错、④ 处理器抛错被开发包接住：都是 500 的 /v1 信封，第二个不是 200。
    ['transport-throw', 500, 'internal_error', null, false, clean],
    ['handler-throw', 500, 'internal_error', null, false, clean],
    // ① 内部处理挂住（等响应、读响应体、先慢后挂）：工具结果 hub_unavailable。
    ['hang-response', 200, 'hub_unavailable', 'req-1', false, clean],
    ['hang-body', 200, 'hub_unavailable', 'req-1', false, clean],
    ['slow-then-hang-body', 200, 'hub_unavailable', 'req-1', false, clean],
  ])
  // 固定文字：子进程里已比较成"是哪一句固定文字"，父进程不接收说明原文。
  expect([
    r['unknown-tool'].toolMessage,
    r['internal-500'].toolMessage,
    r['transport-throw'].v1Message,
    r['handler-throw'].v1Message,
    r['hang-response'].toolMessage,
    r['hang-body'].toolMessage,
    r['slow-then-hang-body'].toolMessage,
  ]).toEqual([
    'unknownTool',
    'internal',
    'internal',
    'internal',
    'unavailable',
    'unavailable',
    'unavailable',
  ])
  expect([r['internal-500'].isError, r['internal-500'].hits]).toEqual(['true', 1])
  // 正向对照：内部 500 的原文确实带着标记，是网络通道把它换成了固定文字。
  expect(r.inner500).toEqual({ status: 500, marker: true })
  // 正向对照：同样的请求在不出错时成功。
  expect([r['control-list'].status, r['control-call'].status, r['control-call'].isError]).toEqual([
    200,
    200,
    'undefined',
  ])
  // 挂起：5 秒左右只回一次（先慢后挂的那次读响应体只用剩下的时长，总共仍是 5 秒左右）；
  // 放行之后连接上没有多出来的字节；内部请求只发了一次（三次挂起共 3 次，放行后不变）；没有未处理的拒绝。
  for (const name of ['hang-response', 'hang-body', 'slow-then-hang-body']) {
    const x = r[name]
    expect([name, x.elapsed >= 4900, x.elapsed < 6500, x.extraBytes, x.open]).toEqual([
      name,
      true,
      true,
      0,
      true,
    ])
  }
  expect(r.hangHits).toEqual({ atTimeout: 3, afterRelease: 3 })
  // 三路内部处理各自结束了一次（放行后按这三个信号等，不按固定时长）。
  expect(r.hangDone).toEqual({ 'hang-response': 1, 'hang-body': 1, 'slow-then-hang-body': 1 })
  expect(r.unhandled).toBe(0)
}, 60_000)

test('反例：故意失败的子进程测试，输出里有固定失败标签，没有响应标记、凭据和摘要', async () => {
  const marker = `mk${crypto.randomUUID().replaceAll('-', '')}`
  const child = Bun.spawn(
    [process.execPath, 'test', join(import.meta.dir, 'fixtures', 'mcp-entry-fail-probe.ts')],
    {
      env: { ...process.env, RAINDOWN_ENTRY_PROBE_MARKER: marker },
      stdout: 'pipe',
      stderr: 'pipe',
    },
  )
  const [stdout, stderr, code] = await Promise.all([
    new Response(child.stdout).text(),
    new Response(child.stderr).text(),
    child.exited,
  ])
  const output = `${stdout}\n${stderr}`
  const secret = roleSecret(AA)
  expect([
    code !== 0,
    output.includes('(fail) entry-probe-expected-failure'),
    output.includes('entry-probe-reached true'),
    output.includes(marker),
    output.includes(secret),
    output.includes(sha256Hex(secret)),
  ]).toEqual([true, true, true, false, false, false])
}, 60_000)
