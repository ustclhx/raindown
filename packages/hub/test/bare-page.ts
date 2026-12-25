import type { ReactNode } from 'react'
import { page } from '../src/ui/render.ts'
import { withShell } from '../src/ui/shell.tsx'
import type { UiGate } from '../src/ui/task-routes.tsx'

/** 不起整个网页应用、只出一页的测试用：外壳里没有数量和项目。 */
export const inShell = (node: ReactNode) => withShell(node, { waiting: null, projects: [] })
export const barePage: UiGate['page'] = async (c, node, status = 200) =>
  c.html(page(inShell(node)), status as 200)
