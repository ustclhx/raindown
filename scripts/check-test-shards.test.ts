import { expect, test } from 'bun:test'
import { isTestFile, shardProblems } from './check-test-shards.ts'

test('每个文件恰好一份：通过；漏跑、重复、没提交的文件各报一条', () => {
  const all = ['a.test.ts', 'b.test.ts', 'c.test.ts']
  expect(shardProblems(all, { s1: ['a.test.ts'], s2: ['c.test.ts', 'b.test.ts'] })).toEqual([])
  expect(
    shardProblems(all, { s1: ['a.test.ts', 'b.test.ts'], s2: ['b.test.ts', 'x.test.ts'] }),
  ).toEqual([
    '没有任何一份跑到：c.test.ts',
    '不止一份跑到：b.test.ts（s1、s2）',
    '跑到了没有提交进仓库的文件：x.test.ts',
  ])
  expect(shardProblems(all, {})).toHaveLength(3)
})

test('认得 bun 会当作测试跑的各种文件名', () => {
  expect(
    ['a.test.ts', 'a.test.tsx', 'a_test.js', 'a.spec.mts', 'a.ts', 'test.ts', 'atest.ts'].map(
      isTestFile,
    ),
  ).toEqual([true, true, true, true, false, false, false])
})
