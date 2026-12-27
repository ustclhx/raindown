import type { ReactNode } from 'react'
import { cn } from '../cn.ts'
import { Badge } from '../components/badge.tsx'
import {
  BackIcon,
  BoardIcon,
  BotIcon,
  ChatIcon,
  ExpandIcon,
  KnowledgeIcon,
  LogOutIcon,
  ProjectIcon,
  ReportIcon,
} from '../icons.tsx'

/** 导航里的几项。 */
export type SiteSection = 'board' | 'chats' | 'projects' | 'knowledge' | 'reports' | 'roles'

const SECTIONS = {
  board: { href: '/ui/board', label: '看板', Icon: BoardIcon },
  chats: { href: '/ui/chats', label: '对话', Icon: ChatIcon },
  projects: { href: '/ui/projects', label: '项目', Icon: ProjectIcon },
  knowledge: { href: '/ui/knowledge', label: '知识', Icon: KnowledgeIcon },
  reports: { href: '/ui/reports', label: '日报', Icon: ReportIcon },
  roles: { href: '/ui/roles', label: 'bot 和角色', Icon: BotIcon },
} as const

/** 手机底部栏；日报从看板进。 */
const TABS = ['board', 'chats', 'projects', 'knowledge', 'roles'] as const

/** 面包屑的上级；当前页不写，由 `title` 补上。 */
export interface Crumb {
  label: string
  href: string
}

/** 导航里那一项当面包屑的第一级，名称和地址与导航一致。 */
export const sectionCrumb = (section: SiteSection): Crumb => ({
  label: SECTIONS[section].label,
  href: SECTIONS[section].href,
})

export interface AppShellProps {
  /** 导航标出哪一项。日报没有放进手机底部栏，手机上标"看板"。 */
  current: SiteSection
  /** 这一页叫什么。没有 `crumbs` 时它就是一级标题；有 `crumbs` 时是面包屑的最后一级，一级标题由正文里的 `PageHeader` 写。 */
  title: string
  /** 上级页面，从最外层写起。顶层的页面不写。手机上只显示最近的一级，用来返回。 */
  crumbs?: Crumb[] | undefined
  /** 同一页的几种看法（`Segmented`），在标题右边；手机上另起一行。 */
  views?: ReactNode
  /** 顶部条右边的主要操作。 */
  actions?: ReactNode
  /** 等你的数量；读不到时为 null，不显示。 */
  waiting: number | null
  /** 导航里有没有“对话”；对话的页面接上时去掉这一项，一直都有（add-conversation 7.1）。 */
  withChats?: boolean
  /** 侧栏列出的项目。`current` 是正文说的那个项目。 */
  projects: { href: string; label: string; current?: boolean }[]
  children: ReactNode
}

const navRow = cn(
  'flex h-control w-full cursor-pointer items-center gap-2 rounded-control px-2 text-body text-muted-foreground no-underline focus-ring -outline-offset-2 hover:bg-muted hover:text-foreground current:bg-accent current:font-medium current:text-foreground touch:h-touch',
)

/** 等你的数量；0 和读不到时不显示。 */
const Waiting = ({ count, className }: { count: number | null; className?: string }) =>
  count ? (
    <Badge variant="count" className={cn(className)}>
      <span className="sr-only">等你 </span>
      {count > 99 ? '99+' : count}
    </Badge>
  ) : null

const NavGroup = ({ label, children }: { label?: ReactNode; children: ReactNode }) => (
  <div className="flex flex-col gap-0.5">
    {typeof label === 'string' ? (
      <p className="px-2 pt-3 pb-1 text-note text-muted-foreground">{label}</p>
    ) : (
      label
    )}
    {children}
  </div>
)

/** 退出登录。桌面在侧栏最下面，手机在 bot 和角色页最下面。 */
export const LogoutButton = ({ className }: { className?: string }) => (
  <form method="post" action="/ui/logout" className={cn(className)}>
    <button type="submit" className={navRow}>
      <LogOutIcon className="text-icon" />
      退出登录
    </button>
  </form>
)

/** 每一页的外壳：桌面侧栏、手机底部栏、顶部条。除登录页外每页都用，`current` 漏了编译不过。 */
export function AppShell({
  current,
  title,
  crumbs,
  views,
  actions,
  waiting,
  withChats = false,
  projects,
  children,
}: AppShellProps) {
  const item = (section: SiteSection, extra?: ReactNode) => {
    const { href, label, Icon } = SECTIONS[section]
    return (
      <a href={href} aria-current={section === current ? 'page' : undefined} className={navRow}>
        <Icon className="text-icon" />
        {label}
        {extra}
      </a>
    )
  }
  const tab = current === 'reports' ? 'board' : current
  // 项目自己的页面标出那个项目，不再同时标"项目"；别的页面说到某个项目时，只把它的名字加重。
  const inProject = current === 'projects' && projects.some((p) => p.current)
  return (
    <div className="flex min-h-dvh">
      <a
        href="#main"
        className="sr-only z-30 rounded-control bg-card px-3 py-2 text-foreground shadow-popup focus-ring focus:not-sr-only focus:fixed focus:top-2 focus:left-2"
      >
        跳到正文
      </a>
      <aside className="sticky top-0 hidden h-dvh w-sidebar shrink-0 flex-col border-r border-border bg-sidebar md:flex">
        <a
          href="/ui/board"
          className="flex h-bar shrink-0 items-center gap-2 border-b border-border px-4 text-section font-semibold text-foreground no-underline focus-ring -outline-offset-2"
        >
          <img src="/ui/static/icon.svg" alt="" className="size-6" />
          Raindown
        </a>
        <nav aria-label="页面" className="flex min-h-0 flex-1 flex-col">
          <div className="border-b border-border px-2 py-3">
            {item('board', <Waiting count={waiting} className="ml-auto" />)}
            {withChats ? item('chats') : null}
          </div>
          <div className="min-h-0 flex-1 overflow-y-auto px-2 pt-2 pb-3">
            <NavGroup
              label={
                <a
                  href={SECTIONS.projects.href}
                  aria-current={current === 'projects' && !inProject ? 'page' : undefined}
                  className={cn(navRow, 'h-control-sm text-note')}
                >
                  {SECTIONS.projects.label}
                </a>
              }
            >
              {projects.map((p) => (
                <a
                  key={p.href}
                  href={p.href}
                  aria-current={p.current ? (inProject ? 'page' : 'true') : undefined}
                  className={cn(navRow, p.current && 'font-medium text-foreground')}
                >
                  <ProjectIcon className="text-icon" />
                  <span className="truncate">{p.label}</span>
                </a>
              ))}
            </NavGroup>
            <NavGroup label="资料">
              {item('knowledge')}
              {item('reports')}
            </NavGroup>
            <NavGroup label="成员">{item('roles')}</NavGroup>
          </div>
        </nav>
        <LogoutButton className="px-2 py-3" />
      </aside>

      <div className="tabbar-space flex min-w-0 flex-1 flex-col">
        <header className="sticky top-0 z-20 flex min-h-bar flex-wrap items-center gap-x-3 gap-y-1 border-b border-border bg-background px-4 py-1.5 md:px-6">
          {crumbs?.length ? (
            <Crumbs trail={crumbs} title={title} />
          ) : (
            <h1 className="min-w-0 truncate text-section font-semibold">{title}</h1>
          )}
          {views ? <div className="order-last w-full sm:order-none sm:w-auto">{views}</div> : null}
          {actions ? (
            <div className="ml-auto flex shrink-0 items-center gap-2">{actions}</div>
          ) : null}
        </header>
        <main id="main" className="flex min-w-0 flex-1 flex-col">
          {children}
        </main>
      </div>

      <nav
        aria-label="页面"
        className={cn(
          'tabbar fixed inset-x-0 bottom-0 z-20 grid border-t border-border bg-background md:hidden',
          withChats ? 'grid-cols-5' : 'grid-cols-4',
        )}
      >
        {TABS.filter((section) => withChats || section !== 'chats').map((section) => {
          const { href, label, Icon } = SECTIONS[section]
          return (
            <a
              key={section}
              href={href}
              aria-current={section === tab ? 'page' : undefined}
              className="flex flex-col items-center justify-center gap-0.5 text-tag text-muted-foreground no-underline focus-ring -outline-offset-2 current:font-semibold current:text-foreground"
            >
              <span className="relative">
                <Icon className="size-6" />
                {section === 'board' ? (
                  <Waiting count={waiting} className="absolute -top-1 left-4" />
                ) : null}
              </span>
              {section === 'roles' ? 'bot' : label}
            </a>
          )
        })}
      </nav>
    </div>
  )
}

/** 顶部条里的位置：上级都是链接，最后一级是当前页。手机上只留最近的上级，用来返回。 */
function Crumbs({ trail, title }: { trail: Crumb[]; title: string }) {
  return (
    <nav aria-label="位置" className="min-w-0 flex-1">
      <ol className="flex min-w-0 items-center gap-1 text-body text-muted-foreground">
        {trail.map((c, i) => (
          <li
            key={c.href}
            className={cn(
              'min-w-0 items-center gap-1 md:flex',
              i === trail.length - 1 ? 'flex' : 'hidden',
            )}
          >
            <BackIcon className="text-icon md:hidden" />
            <a
              href={c.href}
              className="touch-target min-w-0 rounded-tag text-foreground no-underline focus-ring hover:underline md:text-muted-foreground"
            >
              {/* 截断放在里层：写在链接上会把扩大的点击范围一起裁掉。 */}
              <span className="block truncate">{c.label}</span>
            </a>
            <ExpandIcon className="hidden text-icon md:block" />
          </li>
        ))}
        <li aria-current="page" className="hidden min-w-0 truncate text-foreground md:block">
          {title}
        </li>
      </ol>
    </nav>
  )
}
