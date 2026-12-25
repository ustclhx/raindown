import { afterEach, describe, expect, test } from 'bun:test'
import { existsSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { runHub } from '../src/index.ts'
import { assetHref, loadUiAssets, uiAssets } from '../src/ui/assets.ts'
import { type UiEnv, uiEnv } from './ui-fixtures.ts'

/** 网页的样式和脚本由构建得来（redesign-web-ui D7；web-ui"页面与文件是同一版"）。 */

const dirs: string[] = []
const envs: UiEnv[] = []
const temp = () => {
  const dir = mkdtempSync(join(tmpdir(), 'raindown-ui-assets-'))
  dirs.push(dir)
  return dir
}
afterEach(async () => {
  for (const e of envs.splice(0)) await e.cleanup()
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true })
})

describe('没有构建', () => {
  test('中枢拒绝启动，写明要运行的命令，还没动数据目录', async () => {
    const home = join(temp(), 'home')
    const started = await runHub({ home, port: 0, uiDist: join(temp(), 'none') })
    expect(started.ok).toBe(false)
    if (started.ok) return
    expect(started.error.code).toBe('ui_not_built')
    expect(started.error.message).toContain('bun run ui:build')
    expect(existsSync(home)).toBe(false)
  })

  test('文件和清单对不上（构建中断过），拒绝启动', async () => {
    const dir = temp()
    const { files, versions } = uiAssets()
    writeFileSync(join(dir, 'app.js'), files['app.js'])
    writeFileSync(join(dir, 'manifest.json'), JSON.stringify(versions))
    writeFileSync(join(dir, 'app.css'), files['app.css'])
    expect(loadUiAssets(dir).ok).toBe(true)
    writeFileSync(join(dir, 'app.css'), `${files['app.css']}a{}`)
    const started = await runHub({ home: join(temp(), 'home'), port: 0, uiDist: dir })
    expect(started).toMatchObject({ ok: false, error: { code: 'ui_not_built' } })
  })

  test('清单在、文件缺了，也算没有构建', () => {
    const dir = temp()
    writeFileSync(join(dir, 'manifest.json'), '{"app.css":"a","app.js":"b"}')
    expect(loadUiAssets(dir)).toMatchObject({ ok: false, error: { code: 'ui_not_built' } })
  })
})

test('地址带内容摘要时长期缓存；没带或是旧的每次都来问；内容相同', async () => {
  const e = await uiEnv()
  envs.push(e)
  for (const name of ['app.css', 'app.js'] as const) {
    const cache = async (path: string) => {
      const { res, html } = await e.get(path)
      expect([path, res.status, html]).toEqual([path, 200, uiAssets().files[name]])
      return res.headers.get('cache-control')
    }
    expect(assetHref(name)).toMatch(new RegExp(`^/ui/static/${name}\\?v=[0-9a-f]{12}$`))
    expect(await cache(assetHref(name))).toBe('public, max-age=31536000, immutable')
    expect(await cache(`/ui/static/${name}`)).toBe('no-cache')
    expect(await cache(`/ui/static/${name}?v=old`)).toBe('no-cache')
  }
})
