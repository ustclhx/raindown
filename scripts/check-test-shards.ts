/**
 * 核对自动检查的分份：仓库里的每个测试文件恰好在一份里跑过。
 *
 *   bun scripts/check-test-shards.ts <目录>            目录里是各份写出的 shard-*.json
 *   bun scripts/check-test-shards.ts <目录> --write    核对通过后，把实测耗时写回 scripts/test-timings.json
 *
 * 各份快慢差得多时重新量一次：`gh run download <运行编号> -p 'test-files-*' -D <目录>`，把其中的 shard-*.json 挪到同一层，再带 --write 跑。
 *
 * 只用自带的模块：这一步在云端单独一台机器上跑，不装依赖。
 * 各份实际跑过的文件来自 `bun test --timings=… --update-timings` 的输出，不是按分法推算的。
 */
import { execFileSync } from 'node:child_process'
import { readdirSync, readFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'

/** `bun test` 认作测试文件的名字。 */
export const isTestFile = (path: string) => /[._](test|spec)\.[cm]?[jt]sx?$/.test(path)

/** 每条问题一句话；空数组表示每个文件恰好跑了一次。 */
export function shardProblems(expected: string[], shards: Record<string, string[]>): string[] {
  const ranIn = new Map<string, string[]>()
  for (const [name, files] of Object.entries(shards))
    for (const f of files) ranIn.set(f, [...(ranIn.get(f) ?? []), name])
  const known = new Set(expected)
  return [
    ...expected.filter((f) => !ranIn.has(f)).map((f) => `没有任何一份跑到：${f}`),
    ...[...ranIn]
      .filter(([, names]) => names.length > 1)
      .map(([f, names]) => `不止一份跑到：${f}（${names.join('、')}）`),
    ...[...ranIn.keys()]
      .filter((f) => !known.has(f))
      .map((f) => `跑到了没有提交进仓库的文件：${f}`),
  ]
}

if (import.meta.main) {
  const root = join(import.meta.dir, '..')
  const [dir, flag] = process.argv.slice(2)
  if (!dir) {
    console.error('用法：bun scripts/check-test-shards.ts <各份耗时文件所在目录> [--write]')
    process.exit(2)
  }
  const expected = execFileSync('git', ['ls-files', '-z'], { cwd: root, encoding: 'utf8' })
    .split('\0')
    .filter(isTestFile)
  const timings: Record<string, number> = {}
  const shards: Record<string, string[]> = {}
  for (const name of readdirSync(dir).filter((n) => /^shard-\d+\.json$/.test(n))) {
    const { files } = JSON.parse(readFileSync(join(dir, name), 'utf8')) as {
      files: Record<string, number>
    }
    shards[name] = Object.keys(files)
    Object.assign(timings, files)
  }
  const problems = shardProblems(expected, shards)
  if (problems.length > 0) {
    console.error(problems.join('\n'))
    console.error(
      '每个测试文件必须恰好在一份里跑到。先看各份的 bun test 是否中途退出；再核对 .github/workflows/ci.yml 里 shard 的列表是不是正好 1 到 SHARDS。',
    )
    process.exit(1)
  }
  console.log(`${expected.length} 个测试文件都恰好跑了一次，共 ${Object.keys(shards).length} 份。`)
  if (flag === '--write') {
    const files = Object.fromEntries(
      Object.entries(timings)
        .sort(([a], [b]) => (a < b ? -1 : 1))
        .map(([f, ms]) => [f, Math.round(ms)]),
    )
    writeFileSync(
      join(root, 'scripts', 'test-timings.json'),
      `${JSON.stringify({ version: 1, files }, null, 2)}\n`,
    )
  }
}
