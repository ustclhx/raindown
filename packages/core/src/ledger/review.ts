import { PR_URL_RE, type TaskResult, type TaskView } from './task.ts'

/** 只有这个执行器的审查任务（合同带 `inputs.review`）产出审查结论。 */
export const REVIEW_EXECUTOR = 'claude-sdk'

/**
 * PR 链接的规范形式：host 小写并去掉 `:443`，owner/repo 小写；`www.github.com` 归为 `github.com`
 * （GitHub 的已知别名）。其他 host 的 `www.` 前缀保留：GitHub Enterprise 等主机上 `www.<host>` 与 `<host>`
 * 不一定是同一个服务，不确定时不视为相同。不符合 `PR_URL_RE` 时返回 undefined。
 */
export function normalizePrUrl(url: string): string | undefined {
  if (!PR_URL_RE.test(url)) return undefined
  const m = /^https:\/\/([^/]+)\/(.+)$/.exec(url)
  if (!m?.[1] || !m[2]) return undefined
  let host = m[1].toLowerCase().replace(/:443$/, '')
  if (host === 'www.github.com') host = 'github.com'
  return `https://${host}/${m[2].toLowerCase()}`
}

/**
 * 两个 PR 链接是否指向同一个 PR。两边都必须符合 `PR_URL_RE`（否则返回 false，fail-closed）；比较前做规范化：
 * host 去掉 `:443`（`www.github.com` 视为 `github.com`），host、owner、repo 按 GitHub 规则不区分大小写。
 */
export function samePrUrl(a: string, b: string): boolean {
  const x = normalizePrUrl(a)
  return x !== undefined && x === normalizePrUrl(b)
}

/** 合同是否可能产出审查结论（不看执行配置；执行配置是否只读由执行器在开始前核对）。 */
export function mayCarryReview(contract: TaskView['contract']): boolean {
  return (
    contract.kind === 'managed' &&
    contract.executor === REVIEW_EXECUTOR &&
    contract.inputs?.review !== undefined
  )
}

/**
 * 节点提交的结果中，不可能是审查结论的 `review` 一律丢弃（中枢入账前调用）：
 * 结果不是 done、合同没有 `inputs.review` 或执行器不是 claude-sdk 时，`result.review` 不入账。
 */
export function stripUntrustedReview<T extends Pick<TaskResult, 'review'>>(
  contract: TaskView['contract'],
  result: T,
  outcome: 'done' | 'failed' | 'cancelled' = 'done',
): T {
  // 只有 done 的审查任务才可能产出结论：failed / cancelled 一律不入账 review。
  if (result.review === undefined || (outcome === 'done' && mayCarryReview(contract))) return result
  const { review: _dropped, ...rest } = result
  return rest as T
}

/** 仓库标识（host/owner/repo）。 */
export interface RepoRef {
  host: string
  owner: string
  repo: string
}

const SEGMENT = /^[A-Za-z0-9_.-]+$/

/**
 * 解析 remote 地址：`https://host/owner/repo(.git)`、`ssh://[user@]host[:port]/owner/repo(.git)`、
 * `[user@]host:owner/repo(.git)`。其他形式（本地路径、file://、多级路径、带凭证的 https）返回 undefined。
 */
export function parseRemoteUrl(url: string): RepoRef | undefined {
  const trimmed = url.trim()
  if (trimmed !== url || url === '') return undefined
  const forms = [
    /^https:\/\/([A-Za-z0-9.-]+(?::\d+)?)\/(.+)$/,
    /^ssh:\/\/(?:[A-Za-z0-9._-]+@)?([A-Za-z0-9.-]+)(?::\d+)?\/(.+)$/,
    /^(?:[A-Za-z0-9._-]+@)?([A-Za-z0-9.-]+):(?!\/)(.+)$/,
  ]
  const m = forms.map((re) => re.exec(url)).find((x) => x !== null)
  const host = m?.[1]
  const path = m?.[2]
  if (!host || !path) return undefined
  // https 地址的端口保留在 host 中，与 PR 链接的 host（同样可能带端口）原样比较；ssh 的端口不属于仓库标识。
  const parts = path
    .replace(/\/+$/, '')
    .replace(/\.git$/, '')
    .split('/')
  if (parts.length !== 2) return undefined
  const [owner, repo] = parts
  if (!owner || !repo || !SEGMENT.test(owner) || !SEGMENT.test(repo)) return undefined
  if (owner === '.' || owner === '..' || repo === '.' || repo === '..') return undefined
  return { host: host.toLowerCase(), owner, repo }
}

/** 两个仓库是否为同一个（host、owner、repo 不区分大小写）。 */
export function sameRepo(a: RepoRef, b: RepoRef): boolean {
  const eq = (x: string, y: string) => x.toLowerCase() === y.toLowerCase()
  return eq(a.host, b.host) && eq(a.owner, b.owner) && eq(a.repo, b.repo)
}

/** PR 链接所在的仓库（host 小写）；不是合法 PR 链接时返回 undefined。 */
export function prRepoOf(url: string): RepoRef | undefined {
  const norm = normalizePrUrl(url)
  const m = norm ? /^https:\/\/([^/]+)\/([^/]+)\/([^/]+)\/pull\/\d+$/.exec(norm) : null
  if (!m?.[1] || !m[2] || !m[3]) return undefined
  return { host: m[1], owner: m[2], repo: m[3] }
}
