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

/** 系统写的说明里提到的项目（不用在使用者或 AI 写的文字上）。 */
const REF_IN_TEXT = /\bws\/[a-z0-9][a-z0-9-]*/g

export class ProjectNames {
  readonly #labels: ReadonlyMap<string, string>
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
          : hide(sanitizeExternal(p.name)).replace(/\s+/g, ' ').trim(),
    }))
    const times = new Map<string, number>([[GLOBAL_NAME, 0]])
    for (const { name } of named) times.set(name, (times.get(name) ?? 0) + 1)
    this.#hide = hide
    this.refs = projects.map((p) => p.ref)
    this.#labels = new Map(
      named.flatMap(({ ref, name }) =>
        name === ''
          ? []
          : [[ref, (times.get(name) ?? 0) > 1 ? `${name}（${projectId(ref)}）` : name] as const],
      ),
    )
  }

  /** 这个项目在网页上叫什么。 */
  of(ref: string): string {
    return this.#labels.get(ref) ?? (ref === GLOBAL_REF ? GLOBAL_NAME : this.#hide(projectId(ref)))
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
