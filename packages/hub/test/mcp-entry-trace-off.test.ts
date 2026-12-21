import { expect, test } from 'bun:test'
import { readdirSync, readFileSync, statSync } from 'node:fs'
import { join, relative } from 'node:path'

/**
 * 网络入口的诊断记录（add-bot-access 2.10）只在测试和预探时能打开：它是构造中枢时注入的 `mcpEntry` 选项，
 * 只有测试夹具会传；生产启动（`raindown hub start` 等任何 src 下的代码）不传，入口目录也不读任何环境变量，
 * 所以默认关、且没有办法从外面打开。这里按源码核对：`mcpEntry` 只出现在定义与转交它的三处，入口目录不碰
 * `process.env`。带违规夹具证明判定会失败。
 */

const ROOT = join(import.meta.dir, '..', '..', '..')
/** 只有这些生产文件可以提到 `mcpEntry`：定义（app.ts）、转交给 app（start.ts）。 */
const ALLOWED = new Set(['packages/hub/src/app.ts', 'packages/hub/src/server/start.ts'])

function walk(dir: string, out: string[] = []): string[] {
  for (const name of readdirSync(dir)) {
    if (name === 'node_modules' || name === 'test') continue
    const path = join(dir, name)
    if (statSync(path).isDirectory()) walk(path, out)
    else if (/\.(ts|tsx)$/.test(name)) out.push(path)
  }
  return out
}

/** 判定：返回问题（空数组表示通过）。 */
export function traceProblems(files: Readonly<Record<string, string>>): string[] {
  const problems: string[] = []
  for (const [file, source] of Object.entries(files)) {
    if (/\bmcpEntry\b/.test(source) && !ALLOWED.has(file)) {
      problems.push(
        `${file} 提到了 mcpEntry：网络入口的诊断记录只能由测试夹具注入，生产代码不能打开它`,
      )
    }
    if (file.startsWith('packages/hub/src/mcp-entry/') && /process\.env|Bun\.env/.test(source)) {
      problems.push(`${file} 读了环境变量：网络入口不能按环境变量改变行为`)
    }
  }
  return problems.sort()
}

const productionFiles = () => {
  const files: Record<string, string> = {}
  for (const base of ['packages', 'scripts']) {
    const dir = join(ROOT, base)
    const roots = base === 'packages' ? readdirSync(dir).map((p) => join(dir, p, 'src')) : [dir]
    for (const root of roots) {
      try {
        for (const f of walk(root)) {
          if (/\.test\.tsx?$/.test(f)) continue
          files[relative(ROOT, f)] = readFileSync(f, 'utf8')
        }
      } catch {
        // 没有 src 的包
      }
    }
  }
  return files
}

test('生产代码打不开网络入口的诊断记录', () => {
  const files = productionFiles()
  expect(Object.keys(files).some((f) => f.startsWith('packages/hub/src/mcp-entry/'))).toBe(true)
  expect(Object.keys(files).includes('packages/cli/src/commands/hub.ts')).toBe(true)
  expect(traceProblems(files)).toEqual([])
})

test('反向：命令行启动里传了 mcpEntry、入口读了环境变量，判定失败', () => {
  const files = {
    ...productionFiles(),
    'packages/cli/src/commands/hub.ts': 'runHub({ home, mcpEntry: { trace } })',
    'packages/hub/src/mcp-entry/route.ts': "const on = process.env.RAINDOWN_MCP_TRACE === '1'",
  }
  expect(traceProblems(files)).toEqual([
    'packages/cli/src/commands/hub.ts 提到了 mcpEntry：网络入口的诊断记录只能由测试夹具注入，生产代码不能打开它',
    'packages/hub/src/mcp-entry/route.ts 读了环境变量：网络入口不能按环境变量改变行为',
  ])
})
