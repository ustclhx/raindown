import { describe, expect, test } from 'bun:test'
import {
  managedContract,
  mayCarryReview,
  normalizePrUrl,
  parseRemoteUrl,
  prRepoOf,
  reviewerRoleProblem,
  samePrUrl,
  sameRepo,
  stripUntrustedReview,
  taskResult,
} from '../src/index.ts'

/** 合并请求链接、仓库地址的比较，审查结论的入账条件，以及哪些执行配置能做审查。 */

const PR = 'https://github.com/acme/demo/pull/7'
const REPO = { host: 'github.com', owner: 'acme', repo: 'demo' }

describe('合并请求链接比较', () => {
  test('host、owner、repo 不分大小写；去掉 :443；www.github.com 就是 github.com', () => {
    for (const url of [
      PR,
      'https://github.com/ACME/Demo/pull/7',
      'https://www.github.com/acme/demo/pull/7',
      'https://github.com:443/acme/demo/pull/7',
      'https://WWW.GitHub.com:443/Acme/Demo/pull/7',
    ]) {
      expect([url, samePrUrl(url, PR), normalizePrUrl(url)]).toEqual([url, true, PR])
    }
  })

  test('编号、端口、结尾斜杠不同，或任何一边不是合法链接：不相同', () => {
    for (const url of [
      'https://github.com/acme/demo/pull/8',
      'https://github.com/acme/demo/pull/70',
      'https://github.com:8443/acme/demo/pull/7',
      'https://github.com/acme/demo/pull/7/',
      'not a url',
    ]) {
      expect([url, samePrUrl(url, PR), samePrUrl(PR, url)]).toEqual([url, false, false])
    }
    // 两边一样但都不合法，也不算相同。
    expect(samePrUrl('not a url', 'not a url')).toBe(false)
    expect(normalizePrUrl('not a url')).toBeUndefined()
  })

  test('其他主机的 www. 前缀保留：不一定是同一个服务', () => {
    expect(
      samePrUrl('https://www.ghe.example.com/a/b/pull/1', 'https://ghe.example.com/a/b/pull/1'),
    ).toBe(false)
    expect(normalizePrUrl('https://www.ghe.example.com/A/B/pull/1')).toBe(
      'https://www.ghe.example.com/a/b/pull/1',
    )
  })
})

describe('仓库地址比较', () => {
  test('https、ssh、scp 三种写法解析出同一个仓库，比较不分大小写', () => {
    for (const url of [
      'https://github.com/acme/demo',
      'https://GitHub.com/ACME/Demo.git',
      'git@github.com:ACME/Demo.git',
      'ssh://git@github.com:22/acme/demo.git',
    ]) {
      const parsed = parseRemoteUrl(url)
      expect([url, parsed !== undefined && sameRepo(parsed, REPO)]).toEqual([url, true])
    }
  })

  test('换了 host、owner 或 repo 就是别的仓库', () => {
    for (const url of [
      'https://example.com/acme/demo',
      'https://github.com/someone/demo',
      'https://github.com/acme/demo2',
    ]) {
      const parsed = parseRemoteUrl(url)
      expect([url, parsed !== undefined && sameRepo(parsed, REPO)]).toEqual([url, false])
    }
  })

  test('本地路径、多级路径、带凭据的地址解析不出仓库', () => {
    for (const url of [
      '/tmp/origin.git',
      'file:///tmp/origin.git',
      'https://github.com/acme/demo/extra',
      ['https://user', 'x@github.com/acme/demo.git'].join(':'),
      '',
    ]) {
      expect([url, parseRemoteUrl(url)]).toEqual([url, undefined])
    }
  })

  test('从合并请求链接取仓库，可以和仓库地址直接比较', () => {
    const repo = prRepoOf('https://www.github.com/ACME/Demo/pull/7')
    expect(repo).toEqual(REPO)
    expect(repo && sameRepo(repo, { ...REPO, owner: 'someone' })).toBe(false)
    expect(prRepoOf('https://github.com/acme/demo')).toBeUndefined()
  })
})

describe('审查结论入账', () => {
  const contract = (over: Record<string, unknown> = {}) =>
    managedContract.parse({
      kind: 'managed',
      goal: '审查',
      workspace: 'ws/demo',
      role: 'pr-reviewer',
      executor: 'claude-sdk',
      inputs: { review: { pr: PR } },
      ...over,
    })
  const result = taskResult.parse({
    summary: '好',
    executor: 'claude-sdk',
    node_id: 'n-1',
    review: { verdict: 'approve', reviewed_sha: 'a'.repeat(40) },
  })

  test('审查任务完成时保留结论；失败、取消时去掉', () => {
    expect(mayCarryReview(contract())).toBe(true)
    expect(stripUntrustedReview(contract(), result).review).toEqual(result.review)
    for (const outcome of ['failed', 'cancelled'] as const)
      expect(stripUntrustedReview(contract(), result, outcome)).not.toHaveProperty('review')
  })

  test('没有审查对象或换了执行器：去掉结论，其余内容不变', () => {
    for (const over of [{ inputs: {} }, { executor: 'fake' }]) {
      expect(mayCarryReview(contract(over))).toBe(false)
      const stripped = stripUntrustedReview(contract(over), result)
      expect(stripped).not.toHaveProperty('review')
      expect(stripped.summary).toBe(result.summary)
    }
  })
})

test('只有真正只读的执行配置能做审查', () => {
  const role = (over: Record<string, unknown> = {}, permissions: Record<string, unknown> = {}) =>
    ({
      executor: 'claude-sdk',
      kind: 'read',
      permissions: {
        setting_sources: [],
        read_scope: 'cwd',
        allowedTools: ['Read', 'Grep', 'Glob'],
        disallowedTools: ['Bash', 'Edit', 'Write', 'MultiEdit', 'NotebookEdit'],
        ...permissions,
      },
      ...over,
    }) as Parameters<typeof reviewerRoleProblem>[0]
  expect(reviewerRoleProblem(role())).toBeUndefined()
  expect(reviewerRoleProblem(role({ executor: 'codex-exec' }))).toContain('claude-sdk')
  expect(reviewerRoleProblem(role({}, { setting_sources: ['project'] }))).toContain('read')
  expect(reviewerRoleProblem(role({}, { read_scope: undefined }))).toContain('read_scope')
  expect(reviewerRoleProblem(role({}, { allowedTools: ['Bash(gh pr review:*)'] }))).toContain(
    'read',
  )
})
