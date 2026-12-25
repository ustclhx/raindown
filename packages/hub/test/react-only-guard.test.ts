import { describe, expect, test } from 'bun:test'
import { existsSync, readdirSync, readFileSync } from 'node:fs'
import { join, relative } from 'node:path'
import ts from 'typescript'

/**
 * 网页只用 React 出 HTML（redesign-web-ui D2）：源码里不再有 Hono 的 JSX 和 `html` 模板，
 * 动态文字一律由 React 转义，不直接塞 HTML。按语法树找，注释里提到这些名字不算。
 */

const ROOT = join(import.meta.dir, '..', '..', '..')
/** 准许直接塞 HTML 的文件（相对仓库根）→ 原因。只留给服务端标出部件的 `Island`（任务 1.2）。 */
const RAW_HTML_ALLOWED: Record<string, string> = {}

const HONO_VIEW = /^hono\/(?:jsx|html)(?:\/|$)/
const RAW_HTML = 'dangerouslySetInnerHTML'
const HONO_FIX = '页面用 React 写，出 HTML 用 hub/src/ui/render.ts 的 page／fragment'
const RAW_FIX = '把文字直接写进 JSX，由 React 转义；要在浏览器里接管的部件用 Island'

function scan(file: string, code: string): string[] {
  const src = ts.createSourceFile(file, code, ts.ScriptTarget.Latest, true)
  const out: string[] = []
  if (/@jsxImportSource\s+hono/.test(code)) out.push(`${file} 指定了 Hono 的 JSX：${HONO_FIX}`)
  const visit = (n: ts.Node) => {
    if (ts.isStringLiteralLike(n) && HONO_VIEW.test(n.text))
      out.push(`${file} 引用了 ${n.text}：${HONO_FIX}`)
    if (
      (ts.isIdentifier(n) || ts.isStringLiteralLike(n)) &&
      n.text === RAW_HTML &&
      !(file in RAW_HTML_ALLOWED)
    )
      out.push(`${file} 用了 ${RAW_HTML}：${RAW_FIX}`)
    ts.forEachChild(n, visit)
  }
  visit(src)
  return out
}

function sources(): string[] {
  const packages = join(ROOT, 'packages')
  return readdirSync(packages)
    .map((p) => join(packages, p, 'src'))
    .filter((dir) => existsSync(dir))
    .flatMap((dir) =>
      readdirSync(dir, { recursive: true, encoding: 'utf8' }).map((f) => join(dir, f)),
    )
    .filter((f) => /\.tsx?$/.test(f))
}

describe('网页只用 React 出 HTML', () => {
  test('源码里没有 Hono 的 JSX、html 模板和直接塞 HTML', () => {
    const files = sources()
    expect(files.length).toBeGreaterThan(100)
    expect(files.flatMap((f) => scan(relative(ROOT, f), readFileSync(f, 'utf8')))).toEqual([])
  })

  test('全仓库的 JSX 按 React 编译', () => {
    const config = ts.readConfigFile(join(ROOT, 'tsconfig.base.json'), ts.sys.readFile)
    expect(config.config.compilerOptions.jsxImportSource).toBe('react')
  })

  test('各种写法都认得出，注释不算', () => {
    for (const bad of [
      `import type { FC } from 'hono/jsx'`,
      `import { html } from 'hono/html'`,
      `const m = await import('hono/jsx/dom')`,
      '/** @jsxImportSource hono/jsx */',
      `const a = <p ${RAW_HTML}={{ __html: s }} />`,
      `const a = createElement('p', { ${RAW_HTML}: { __html: s } })`,
      `const a = { '${RAW_HTML}': { __html: s } }`,
    ])
      expect(scan('a.tsx', bad)).toHaveLength(1)
    expect(scan('a.tsx', `/** 不用 ${RAW_HTML}、hono/jsx */\nimport { Hono } from 'hono'`)).toEqual(
      [],
    )
  })
})
