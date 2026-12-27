import { AppShell, type Crumb, type SiteSection } from '@raindown/ui'
import { createContext, type ReactNode, use } from 'react'
import { assetHref } from './assets.ts'
import { GLOBAL_REF, type ProjectNames, projectHref } from './project-names.ts'

/** 每页都有的部分（redesign-web-ui D4）：文档头和外壳。 */

/** 外壳要的数据；读不到时外壳照样显示，只是少了数量或名单。 */
export interface ShellData {
  /** 等你的数量，和看板"等你"一组相同；读不到为 null。 */
  waiting: number | null
  /** 侧栏列出的项目；读不到为空。 */
  projects: { ref: string; label: string }[]
  /** 导航里有没有“对话”（add-conversation 7.1 接上时去掉）。 */
  withChats?: boolean
}

const ShellContext = createContext<ShellData | null>(null)

/** 给一整页带上外壳的数据，由 `gate.page` 调用。 */
export const withShell = (node: ReactNode, data: ShellData): ReactNode => (
  <ShellContext value={data}>{node}</ShellContext>
)

/** 统一取外壳要的数据：两样各读各的，一样读不到不影响另一样，也不影响这一页。 */
export async function readShell(from: {
  waiting?: (() => Promise<number>) | undefined
  projects: () => Promise<ProjectNames>
}): Promise<ShellData> {
  const [waiting, names] = await Promise.all([
    from.waiting?.().catch(() => null) ?? null,
    from.projects().catch(() => null),
  ])
  return {
    waiting,
    projects: names
      ? names.refs
          .filter((ref) => ref !== GLOBAL_REF)
          .map((ref) => ({ ref, label: names.of(ref) }))
          .sort((a, b) => a.label.localeCompare(b.label, 'zh-CN'))
      : [],
  }
}

/** 文档头。登录页只用它，没有外壳。 */
export const Document = ({
  title,
  script = false,
  children,
}: {
  /** 浏览器标题，后面自动加产品名。 */
  title: string
  script?: boolean
  children: ReactNode
}) => (
  <html lang="zh-CN">
    <head>
      <meta charSet="utf-8" />
      <meta name="viewport" content="width=device-width, initial-scale=1, viewport-fit=cover" />
      <meta name="color-scheme" content="light dark" />
      <meta name="referrer" content="same-origin" />
      <title>{`${title} · Raindown`}</title>
      <link rel="icon" href="/ui/static/icon.svg" type="image/svg+xml" />
      <link rel="stylesheet" href={assetHref('app.css')} />
      {script ? <script src={assetHref('app.js')} defer /> : null}
    </head>
    <body>{children}</body>
  </html>
)

export interface SitePageProps {
  /** 导航标出哪一项。 */
  current: SiteSection
  /** 这一页叫什么。没有上级（`crumbs`）时它就是一级标题，正文里不再写；有上级时正文用 `PageHeader` 写一级标题。 */
  title: string
  /** 浏览器标题，和 `title` 不同时才写（例如带上数量）。 */
  tabTitle?: string
  /** 上级页面，第一级用 `sectionCrumb(…)`。 */
  crumbs?: Crumb[]
  /** 这一页说的是哪个项目（`ws/…`）：侧栏里那一项加粗。 */
  project?: string
  /** 标题右边切换看法的 `Segmented`。 */
  views?: ReactNode
  /** 顶部条右边的主要操作。 */
  actions?: ReactNode
  children: ReactNode
}

/** 一整页：除登录页外每页都用。外壳的数据自动带上，不用传。 */
export function SitePage({ title, tabTitle = title, project, children, ...shell }: SitePageProps) {
  const data = use(ShellContext)
  if (!data) throw new Error('这一页没有外壳的数据：路由里用 gate.page(c, …) 出页面')
  return (
    <Document title={tabTitle} script>
      <AppShell
        {...shell}
        title={title}
        waiting={data.waiting}
        withChats={data.withChats ?? false}
        projects={data.projects.map((p) => ({
          href: projectHref(p.ref),
          label: p.label,
          current: p.ref === project,
        }))}
      >
        {children}
      </AppShell>
    </Document>
  )
}
