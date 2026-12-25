import { loadWorkspaces, sanitizeExternal } from '@raindown/core'

/**
 * 网页上的项目叫法（add-project-names）：给本人看的页面一律显示项目名称，不显示 `ws/<标识>`。
 *
 * - 名称重复时后面带标识：`商店（shop-a）`；
 * - 项目文件读不了、已删，或名称是空白时退回标识（不带 `ws/`，和新建项目表单里的"标识"一致）；
 * - 自带的 `ws/global` 叫"全局"，和知识页一样。
 *
 * 名称是手写得到的文字：清洗控制字符、按现有规则遮密钥，输出时由 JSX 转义。
 * 命令行、接口、给角色看的内容和日志不经过这里。漏用由 `test/project-names-guard.test.ts` 拦住。
 */
export const GLOBAL_REF = 'ws/global'
const GLOBAL_NAME = '全局'

/** 项目标识（`ws/shop` → `shop`）：网址里用的，也是新建项目时填的那个。 */
export const projectId = (ref: string): string => ref.replace(/^ws\//, '')

/** 项目页的地址。 */
export const projectHref = (ref: string) => `/ui/projects/${encodeURIComponent(projectId(ref))}`

/** 系统写的说明里提到的项目（不用在使用者或 AI 写的文字上）。 */
const REF_IN_TEXT = /\bws\/[a-z0-9][a-z0-9-]*/g

export class ProjectNames {
  readonly #labels: ReadonlyMap<string, string>
  readonly #plain: ReadonlyMap<string, string>
  readonly #shown: ReadonlySet<string>
  readonly #hide: (text: string) => string
  /** 现在能用的项目，第一个是 `ws/global`。 */
  readonly refs: readonly string[]

  constructor(
    projects: readonly { ref: string; name: string }[] = [],
    hide: (text: string) => string = (text) => text,
  ) {
    const named = projects.map((p) => ({
      ref: p.ref,
      name:
        p.ref === GLOBAL_REF
          ? GLOBAL_NAME
          : hide(hide(sanitizeExternal(p.name)).replace(/\s+/g, ' ').trim()),
    }))
    const times = new Map<string, number>()
    for (const { name } of named) times.set(name, (times.get(name) ?? 0) + 1)
    this.#hide = hide
    this.refs = projects.map((p) => p.ref)
    this.#plain = new Map(named.flatMap(({ ref, name }) => (name === '' ? [] : [[ref, name]])))
    const ids = new Set(this.refs.map(projectId))
    const labels = new Map<string, string>()
    for (const { ref, name } of named) {
      if (!name) continue
      const id = projectId(ref)
      // 筛选项、别人的标识和重名时自动加的后缀都可能被直接填作名称。
      const ambiguous =
        (times.get(name) ?? 0) > 1 ||
        (name !== id && ids.has(name)) ||
        (name === GLOBAL_NAME && ref !== GLOBAL_REF) ||
        ['全部', '全部项目', '所有项目'].includes(name) ||
        name.startsWith('全局（') ||
        name.endsWith('（项目已不可用）') ||
        /（[a-z0-9][a-z0-9-]*）$/.test(name)
      labels.set(ref, ambiguous ? `${name}（${hide(id)}）` : name)
    }
    this.#labels = labels
    this.#shown = new Set(labels.values())
  }

  /** 这个项目在网页上叫什么。 */
  of(ref: string): string {
    const label = this.#labels.get(ref)
    if (label !== undefined) return label
    if (ref === GLOBAL_REF) return GLOBAL_NAME
    const id = this.#hide(projectId(ref))
    return this.#shown.has(id) ? `${id}（项目已不可用）` : id
  }

  /** 只要名称，重名也不带标识：只用在旁边已经写着标识的地方（项目列表）。 */
  plain(ref: string): string {
    return this.#plain.get(ref) ?? this.of(ref)
  }

  /** 几个项目连着写。 */
  list(refs: readonly string[]): string {
    return refs.map((ref) => this.of(ref)).join('、')
  }

  /** 把系统写的说明（和命令行共用的那些）里的 `ws/<标识>` 换成名称。 */
  inText(text: string): string {
    return text.replace(REF_IN_TEXT, (ref) => this.of(ref))
  }
}

/** 每次打开页面时现读项目文件，改了名称刷新就能看到。 */
export async function loadProjectNames(
  home: string,
  hide: (text: string) => string,
): Promise<ProjectNames> {
  const loaded = await loadWorkspaces(home)
  return new ProjectNames(loaded.ok ? loaded.data.workspaces : [], hide)
}
