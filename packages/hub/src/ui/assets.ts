import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { fail, ok, type Result } from '@raindown/core'
import { z } from 'zod'
import { assetDigest } from './asset-digest.ts'

/**
 * 页面的静态资源（redesign-web-ui D7）。样式和脚本由 `bun run ui:build` 从源文件构建到 `dist/ui/`，中枢启动时读入内存，
 * 由 `/ui/static/*` 提供；CSP 只允许同源脚本与样式，因此页面中没有任何内联脚本或样式。
 */
const DIST = fileURLToPath(new URL('../../dist/ui', import.meta.url))

const manifestSchema = z.object({ 'app.css': z.string().min(1), 'app.js': z.string().min(1) })
export type UiAssetName = keyof z.infer<typeof manifestSchema>

export interface UiAssets {
  files: Record<UiAssetName, string>
  /** 内容摘要：内容变了它就变。 */
  versions: Record<UiAssetName, string>
}

export const ICON_SVG = readFileSync(new URL('./static/icon.svg', import.meta.url), 'utf8')

let loaded: UiAssets | undefined

/** 读构建结果并核对摘要；缺了、不完整或和清单对不上时说明该运行什么。中枢启动时先查这一步。 */
export function loadUiAssets(dir = DIST): Result<UiAssets> {
  try {
    const read = (name: string) => readFileSync(join(dir, name), 'utf8')
    const versions = manifestSchema.parse(JSON.parse(read('manifest.json')))
    const files = { 'app.css': read('app.css'), 'app.js': read('app.js') }
    for (const name of ['app.css', 'app.js'] as const)
      if (assetDigest(files[name]) !== versions[name]) throw new Error(`${name} 与清单不一致`)
    const assets = { files, versions }
    if (dir === DIST) loaded ??= assets
    return ok(assets)
  } catch {
    return fail(
      'failure',
      'ui_not_built',
      '网页的样式和脚本还没有构建好，中枢不能启动。请在 Raindown 代码目录运行 bun run ui:build，再启动一次',
    )
  }
}

/** 正在提供的那一份：第一次用到时读入，之后不变，页面引用的版本和给出的内容总是同一份。 */
export function uiAssets(): UiAssets {
  if (loaded) return loaded
  const result = loadUiAssets()
  if (!result.ok) throw new Error(result.error.message)
  return result.data
}

/** 页面引用样式和脚本用的地址，带内容摘要：升级后浏览器会取新的。 */
export const assetHref = (name: UiAssetName) => `/ui/static/${name}?v=${uiAssets().versions[name]}`
