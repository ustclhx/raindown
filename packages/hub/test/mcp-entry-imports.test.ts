import { expect, test } from 'bun:test'
import { readdirSync, readFileSync } from 'node:fs'
import { join } from 'node:path'

/**
 * 网络入口的导入守卫（add-bot-access D2；role-network-entry "入口里直接查账本"）：`hub/src/mcp-entry/`
 * 只许导入 `@raindown/mcp`、`hono`、本目录、`../server/auth.ts`、`../server/body.ts`。
 * 账本、交付、知识、角色服务都不能直接导入（`@raindown/core` 里有知识检索与账本函数，同样不许）。
 * 这是小范围的检查；主要证据是按工具的运行测试（mcp-entry-routing.test.ts）。
 */

const DIR = join(import.meta.dir, '..', 'src', 'mcp-entry')
const ALLOWED = new Set(['@raindown/mcp', 'hono', '../server/auth.ts', '../server/body.ts'])
const MESSAGE = '网络入口不能直接读写数据：工具调用一律经 HubClient 的网络通道重走 /v1 接口'

/** 一个文件里全部的导入来源（静态导入、导出转发、动态导入，含只导入类型的）。 */
export function importSources(source: string): string[] {
  const found: string[] = []
  const patterns = [
    /\b(?:import|export)\s[^'"`;]*?\sfrom\s*['"]([^'"]+)['"]/g,
    /\bimport\s*['"]([^'"]+)['"]/g,
    /\bimport\s*\(\s*['"]([^'"]+)['"]\s*\)/g,
    /\brequire\s*\(\s*['"]([^'"]+)['"]\s*\)/g,
  ]
  for (const re of patterns) for (const m of source.matchAll(re)) found.push(m[1] as string)
  return found
}

/** 守卫的判定：返回问题（空数组表示通过）。 */
export function importProblems(files: Readonly<Record<string, string>>): string[] {
  const problems: string[] = []
  for (const [file, source] of Object.entries(files)) {
    for (const from of importSources(source)) {
      const ok = ALLOWED.has(from) || (from.startsWith('./') && !from.slice(2).includes('/'))
      if (!ok) problems.push(`${file} 导入了 ${from}：${MESSAGE}`)
    }
  }
  return problems.sort()
}

const realFiles = () =>
  Object.fromEntries(
    readdirSync(DIR)
      .filter((f) => f.endsWith('.ts'))
      .map((f) => [f, readFileSync(join(DIR, f), 'utf8')]),
  )

test('网络入口目录只导入允许的模块', () => {
  const files = realFiles()
  // 目录里确实有文件、确实有导入（防止读错目录后空跑通过）。
  expect(Object.keys(files).sort()).toEqual([
    'index.ts',
    'modern.ts',
    'origin.ts',
    'route.ts',
    'text.ts',
    'types.ts',
  ])
  expect(Object.values(files).flatMap(importSources)).toContain('@raindown/mcp')
  expect(importProblems(files)).toEqual([])
})

test('反向：入口目录下加一个导入账本模块的文件，守卫失败并写明原因', () => {
  const files = {
    ...realFiles(),
    'peek.ts': "import { openLedger } from '../ledger/store.ts'\nexport const peek = openLedger\n",
    'peek2.ts': "import type { Principal } from '@raindown/core'\nexport type P = Principal\n",
    'peek3.ts': "export const load = () => import('../delivery/service.ts')\n",
  }
  expect(importProblems(files)).toEqual([
    `peek.ts 导入了 ../ledger/store.ts：${MESSAGE}`,
    `peek2.ts 导入了 @raindown/core：${MESSAGE}`,
    `peek3.ts 导入了 ../delivery/service.ts：${MESSAGE}`,
  ])
})
