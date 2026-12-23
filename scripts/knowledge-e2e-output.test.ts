import { afterAll, describe, expect, test } from 'bun:test'
import { existsSync, mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { BUN, REPO } from './bot-access-e2e-fixtures.ts'

/**
 * 知识库不开模型的端到端测试（add-reviewed-knowledge 第 10 节）：10.8 失败输出检查。
 *
 * 在子进程里跑 `knowledge-e2e-research.test.ts`，用 `RAINDOWN_E2E_BREAK=10.3` 故意改坏它的一个断言（正向对照
 * "researcher 检索标题命中"那一条）。先断言子进程输出里有这个用例的名字和预期的失败位置（证明真的走到了），
 * 再在捕获的全部输出（标准输出与标准错误，含异常栈与代码片段）里搜这次运行的标记串与凭据明文——都搜不到。
 * 标记串与凭据由子进程在运行时写进本测试给的临时文件（`RAINDOWN_E2E_LEAK_FILE`），只用来算布尔值。
 */

const FILE = 'knowledge-e2e-research.test.ts'
const BROKEN = 'expect(hitTitle).toBe(!BREAK)'

describe('10.8 失败输出检查', () => {
  const dir = mkdtempSync(join(tmpdir(), 'raindown-kb-out-'))
  afterAll(() => {
    rmSync(dir, { recursive: true, force: true })
  })

  /** 子进程里跑验收 3（改坏一个断言），返回退出码、全部输出与它写下的标记串和凭据明文。 */
  async function runBroken(mode: string) {
    const leak = join(dir, `leak-${mode}.json`)
    const env: Record<string, string> = {}
    for (const [k, v] of Object.entries(process.env)) {
      // 会话自带的这几个变量会让无关用例失败（见共同约定）；这里只跑一份文件，照样去掉。
      if (v !== undefined && k !== 'CLAUDE_CONFIG_DIR' && k !== 'CLAUDE_SECURESTORAGE_CONFIG_DIR')
        env[k] = v
    }
    const child = Bun.spawn([BUN, 'test', `scripts/${FILE}`], {
      cwd: REPO,
      env: { ...env, RAINDOWN_E2E_BREAK: mode, RAINDOWN_E2E_LEAK_FILE: leak },
      stdout: 'pipe',
      stderr: 'pipe',
    })
    const [out, err, code] = await Promise.all([
      new Response(child.stdout).text(),
      new Response(child.stderr).text(),
      child.exited,
    ])
    const secrets = existsSync(leak) ? (JSON.parse(readFileSync(leak, 'utf8')) as string[]) : []
    return { code, all: `${out}\n${err}`, secrets }
  }

  test('改坏验收 3 的一个断言：失败输出里有用例名与失败位置，没有标记串与凭据明文', async () => {
    const source = readFileSync(join(import.meta.dir, FILE), 'utf8').split('\n')
    const line = source.findIndex((l) => l.includes(BROKEN)) + 1
    expect(line > 0).toBe(true)
    const { code, all, secrets } = await runBroken('10.3')
    // 走到了：用例失败，输出里有用例名和改坏那一行的位置。
    expect([
      code,
      all.includes('(fail) 验收 3：外部调研 > researcher 经接口写入'),
      all.includes(`${FILE}:${line}:`),
      all.includes('Expected: false'),
    ]).toEqual([1, true, true, true])
    // 子进程写下了这次的四个标记串与四份凭据明文；输出里一个也没有。
    expect([secrets.length, secrets.every((s) => s.length >= 16)]).toEqual([8, true])
    expect(secrets.map((s) => all.includes(s))).toEqual(secrets.map(() => false))
  }, 90_000)

  test('正向对照：坏断言直接比较原文时，同样的搜法在输出里搜得到标记串', async () => {
    const { code, all, secrets } = await runBroken('10.3-leak')
    expect([code, secrets.length, secrets.slice(0, 4).some((s) => all.includes(s))]).toEqual([
      1,
      8,
      true,
    ])
  }, 90_000)
})
