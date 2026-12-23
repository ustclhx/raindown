import { afterAll, beforeAll, describe, expect, test } from 'bun:test'
import { existsSync, mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { BUN, REPO } from './bot-access-e2e-fixtures.ts'

/**
 * 决策成效不开模型的端到端测试（add-decision-outcomes 第 9 节）：9.9 失败输出检查。
 *
 * 在子进程里只跑 `outcomes-e2e-verdicts.test.ts` 的 A 库，用 `RAINDOWN_E2E_BREAK=9.3` 故意改坏它的一个断言
 * （未达标那份的结论）。A 库在改坏之前已经从临时采样库确认标记串入了库，再把推送数据里的标记串、orders 的接入密钥
 * 和本人凭据写进本测试给的临时文件（`RAINDOWN_E2E_LEAK_FILE`）。先断言子进程输出里有这个用例的名字和改坏那一行
 * （证明真的走到了），再在捕获的全部输出（标准输出与标准错误，含异常栈与代码片段）里搜这三样——都搜不到。
 * 正向对照 `9.3-leak` 走同一条路，只是坏断言直接比较原文，同样的搜法三样都搜得到。
 * 两次子进程同时跑（各自的沙盒与端口），省一半时间。
 */

const FILE = 'outcomes-e2e-verdicts.test.ts'
const BROKEN = "if (BREAK === '9.3') expect(missedVerdict).toBe('met')"

interface Run {
  code: number
  all: string
  secrets: { kind: string; value: string }[]
}

describe('9.9 失败输出检查', () => {
  const dir = mkdtempSync(join(tmpdir(), 'raindown-oc-out-'))
  const runs: Record<string, Run> = {}

  /** 子进程里跑 A 库（改坏一个断言），返回退出码、全部输出与它写下的标记串和凭据明文。 */
  async function runBroken(mode: string): Promise<Run> {
    const leak = join(dir, `leak-${mode}.txt`)
    const env = {
      HOME: dir,
      TMPDIR: dir,
      PATH: process.env.PATH ?? '/usr/bin:/bin',
      TZ: 'Asia/Shanghai',
      GIT_CONFIG_NOSYSTEM: '1',
      RAINDOWN_HOME: join(dir, `unused-home-${mode}`),
    }
    const child = Bun.spawn([BUN, 'test', `scripts/${FILE}`, '-t', 'A 库'], {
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
    const secrets = existsSync(leak)
      ? readFileSync(leak, 'utf8')
          .split('\n')
          .filter((l) => l !== '')
          .map((l) => {
            const i = l.indexOf(' ')
            return { kind: l.slice(0, i), value: l.slice(i + 1) }
          })
      : []
    return { code, all: `${out}\n${err}`, secrets }
  }

  beforeAll(async () => {
    const [broken, control] = await Promise.all([runBroken('9.3'), runBroken('9.3-leak')])
    runs.broken = broken
    runs.control = control
  }, 360_000)
  afterAll(() => {
    rmSync(dir, { recursive: true, force: true })
  })

  test('改坏 9.3 A 库的一个断言：失败输出里有用例名与改坏那一行，没有标记串、接入密钥与本人凭据', () => {
    const source = readFileSync(join(import.meta.dir, FILE), 'utf8').split('\n')
    const line = source.findIndex((l) => l.includes(BROKEN)) + 1
    expect(line > 0).toBe(true)
    const { code, all, secrets } = runs.broken as Run
    // 走到了：A 库失败，输出里有用例名、改坏那一行的位置与预期值；B 库被 -t 筛掉没跑。
    expect([
      code,
      all.includes('(fail) 9.3 三组数据三种结论 > A 库同一观察日'),
      all.includes(`${FILE}:${line}:`),
      all.includes('Expected: "met"') && all.includes('Received: "missed"'),
      all.includes('(pass) 9.3 三组数据三种结论 > B 库'),
    ]).toEqual([1, true, true, true, false])
    // 子进程写下了这次的标记串、接入密钥和本人凭据；输出里一个也没有。
    expect(secrets.map((s) => [s.kind, s.value.length >= 16])).toEqual([
      ['sample', true],
      ['key', true],
      ['token', true],
    ])
    expect(secrets.map((s) => [s.kind, all.includes(s.value)])).toEqual(
      secrets.map((s) => [s.kind, false]),
    )
  })

  test('正向对照：坏断言直接比较原文时，同样的搜法在输出里三样都搜得到', () => {
    const { code, all, secrets } = runs.control as Run
    const source = readFileSync(join(import.meta.dir, FILE), 'utf8').split('\n')
    const line = source.findIndex((l) => l.includes("if (BREAK === '9.3-leak') expect(")) + 1
    expect(
      line > 0 &&
        all.includes(`${FILE}:${line}:`) &&
        all.includes('(fail) 9.3 三组数据三种结论 > A 库同一观察日') &&
        all.includes('Expected: "met"'),
    ).toBe(true)
    expect(secrets.every((s) => s.value.length >= 16)).toBe(true)
    expect([code, secrets.map((s) => [s.kind, all.includes(s.value)])]).toEqual([
      1,
      [
        ['sample', true],
        ['key', true],
        ['token', true],
      ],
    ])
  })
})
