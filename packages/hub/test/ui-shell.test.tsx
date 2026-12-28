import { expect, test } from 'bun:test'
import { GLOBAL_REF, ProjectNames } from '../src/ui/project-names.ts'
import { page } from '../src/ui/render.ts'
import { readShell, SitePage, withShell } from '../src/ui/shell.tsx'
import { navOf } from './shell-html.ts'

/** 外壳要的数据（redesign-web-ui D4）：读不到时外壳照样显示。 */

const NAMES = new ProjectNames([
  { ref: GLOBAL_REF, name: '全局' },
  { ref: 'ws/b', name: '乙' },
  { ref: 'ws/a', name: '甲' },
])
const fails = () => Promise.reject(new Error('读不到'))

test('两样各读各的，一样读不到不影响另一样；项目里不含"全局"', async () => {
  // 按名称的拼音排。
  const projects = [
    { ref: 'ws/a', label: '甲' },
    { ref: 'ws/b', label: '乙' },
  ]
  expect(await readShell({ waiting: async () => 2, projects: async () => NAMES })).toEqual({
    waiting: 2,
    projects,
  })
  expect(await readShell({ waiting: fails, projects: async () => NAMES })).toEqual({
    waiting: null,
    projects,
  })
  expect(await readShell({ waiting: async () => 2, projects: fails })).toEqual({
    waiting: 2,
    projects: [],
  })
})

test('全都读不到，导航和正文照样显示；没带外壳数据的页面直接报错', async () => {
  const one = (
    <SitePage current="knowledge" title="知识">
      <p>正文</p>
    </SitePage>
  )
  const html = page(withShell(one, await readShell({ waiting: fails, projects: fails })))
  expect(navOf(html).map((n) => n.label)).toEqual([
    '看板',
    '对话',
    '项目',
    '知识',
    '日报',
    'bot 和角色',
  ])
  expect(html).toContain('<p>正文</p>')
  expect(() => page(one)).toThrow('gate.page')
})
