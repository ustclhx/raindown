import { describe, expect, test } from 'bun:test'
import {
  type CommandOutput,
  type CommandRunner,
  createGitHubCli,
  parsePrUrl,
  parseRemoteUrl,
  sameRepo,
} from '../src/index.ts'
import { PR_URL, REPO } from './github-helpers.ts'

/** gh 封装与地址解析（add-m1-supervisor 5.2 / 5.4）。runner 注入假实现，绝不调用真实 gh。 */

function fakeRunner(reply: (args: readonly string[]) => CommandOutput) {
  const calls: Array<{ bin: string; args: readonly string[] }> = []
  const run: CommandRunner = async (bin, args) => {
    calls.push({ bin, args })
    return reply(args)
  }
  return { run, calls }
}
const out = (stdout: string, code = 0, stderr = ''): CommandOutput => ({ code, stdout, stderr })

describe('地址解析', () => {
  test('PR 链接', () => {
    expect(parsePrUrl(PR_URL)).toEqual({ url: PR_URL, ...REPO, number: 7 })
    for (const bad of [
      'https://github.com/acme/demo/pull/0',
      'https://github.com/acme/demo/pull/7/files',
      'http://github.com/acme/demo/pull/7',
      'https://github.com/acme/pull/7',
    ])
      expect(parsePrUrl(bad)).toBeUndefined()
  })

  test('remote 地址：https、ssh、scp 形式；本地路径、多级路径、带凭证与首尾空白拒绝', () => {
    for (const url of [
      'https://github.com/acme/demo.git',
      'https://github.com/acme/demo',
      'https://GitHub.com/acme/demo/',
      'git@github.com:acme/demo.git',
      'ssh://git@github.com/acme/demo.git',
      'ssh://git@github.com:22/acme/demo',
    ]) {
      const r = parseRemoteUrl(url)
      expect(r && sameRepo(r, REPO)).toBe(true)
    }
    expect(sameRepo({ host: 'github.com', owner: 'ACME', repo: 'Demo' }, REPO)).toBe(true)
    for (const url of [
      '/tmp/origin.git',
      'file:///tmp/origin.git',
      'https://github.com/acme/demo/extra',
      'https://user:secret@github.com/acme/demo.git',
      ' https://github.com/acme/demo.git',
      'https://github.com/acme/demo.git\n',
      'https://github.com/../demo',
      '',
    ])
      expect(parseRemoteUrl(url)).toBeUndefined()
    expect(sameRepo(parseRemoteUrl('https://example.com/acme/demo') ?? REPO, REPO)).toBe(false)
  })
})

describe('gh 封装', () => {
  test('每条命令都显式指定 PR 链接', async () => {
    const { run, calls } = fakeRunner(() => out('{}'))
    const gh = createGitHubCli({ run })
    await gh.prView(PR_URL)
    await gh.prDiff(PR_URL)
    expect(calls.map((c) => c.args.slice(0, 3).join(' '))).toEqual([
      `pr view ${PR_URL}`,
      `pr diff ${PR_URL}`,
    ])
    expect(calls.every((c) => c.bin === 'gh')).toBe(true)
  })

  test('pr view 读取 isCrossRepository 与 headRefName；缺少它们时 gh_bad_output（fork 判定 fail-closed）', async () => {
    const view = {
      number: 7,
      url: PR_URL,
      state: 'OPEN',
      isDraft: false,
      baseRefName: 'main',
      headRefOid: 'a'.repeat(40),
      mergeable: 'MERGEABLE',
    }
    const f = fakeRunner(() =>
      out(JSON.stringify({ ...view, isCrossRepository: true, headRefName: 'x/y' })),
    )
    expect(await createGitHubCli({ run: f.run }).prView(PR_URL)).toMatchObject({
      ok: true,
      data: { isCrossRepository: true, headRefName: 'x/y' },
    })
    expect(f.calls[0]?.args.join(' ')).toContain('isCrossRepository,headRefName')
    for (const partial of [{ isCrossRepository: false }, { headRefName: 'x/y' }]) {
      const missing = createGitHubCli({
        run: fakeRunner(() => out(JSON.stringify({ ...view, ...partial }))).run,
      })
      expect(await missing.prView(PR_URL)).toMatchObject({
        ok: false,
        error: { code: 'gh_bad_output' },
      })
    }
  })

  test('输出不合 schema、非零退出码与找不到 gh 都返回失败', async () => {
    const bad = createGitHubCli({ run: fakeRunner(() => out('{"number":"7"}')).run })
    expect(await bad.prView(PR_URL)).toMatchObject({ ok: false, error: { code: 'gh_bad_output' } })
    const failing = createGitHubCli({ run: fakeRunner(() => out('', 1, 'boom')).run })
    expect(await failing.prDiff(PR_URL)).toMatchObject({ ok: false, error: { code: 'gh_failed' } })
    const missing = createGitHubCli({
      run: async () => {
        throw Object.assign(new Error('spawn gh ENOENT'), { code: 'ENOENT' })
      },
    })
    expect(await missing.prView(PR_URL)).toMatchObject({
      ok: false,
      error: { code: 'gh_not_found' },
    })
  })
})
