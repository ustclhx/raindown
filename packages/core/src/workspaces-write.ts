import { randomUUID } from 'node:crypto'
import { linkSync, lstatSync, readFileSync, statSync, unlinkSync } from 'node:fs'
import { mkdir, unlink, writeFile } from 'node:fs/promises'
import { isAbsolute, join, resolve } from 'node:path'
import { stringify } from 'yaml'
import { inspectConfigSubdir, readRegularFile } from './deliverables/load.ts'
import { git, gitCommit, raindownAuthor } from './git.ts'
import { raindownPaths } from './home.ts'
import { redactSecrets } from './ledger/redact.ts'
import { replaceFile } from './replace-file.ts'
import { fail, ok, type Result } from './result.ts'
import { WORKSPACE_ID_RE } from './schema/common.ts'
import { WORKSPACE_KIND_PROBLEM, workspaceItems } from './schema/workspace.ts'
import { UNRECORDED_CHECK, unrecorded, unstage } from './unrecorded.ts'
import {
  editWorkspaceEntry,
  editWorkspaceItem,
  readWorkspaceEntrySync,
  readWorkspaceItemsSync,
  WORKSPACE_FILE_MAX_BYTES,
  type WorkspaceEntryNext,
  type WorkspaceEntryRead,
  type WorkspaceItemEdit,
  type WorkspaceItemsRead,
  workspaceTextProblem,
} from './workspace-entry.ts'
import { brokenWorkspaceFile, loadWorkspaces, unusableWorkspaceText } from './workspaces.ts'
import { withWriteLock } from './write/lock.ts'

/**
 * 项目文件的官方写入（add-workspace-create）：网页"新建项目"与 `raindown ws create` 都经中枢走这里，
 * 写法照 `principals/write.ts` 的新建：排他写入 `config/workspaces/<标识>.yaml`，在 `config/` 仓库只提交
 * 这一个路径，提交失败时撤下自己写的文件；同名文件已有、已暂存改动或仓库检查不了时停下，不碰原有内容。
 */

const SUBDIR = 'workspaces'
export const WORKSPACE_ID_MAX = 40
export const WORKSPACE_NAME_MAX = 40
export const WORKSPACE_DESCRIPTION_MAX = 200
export const WORKSPACE_REPOS_MAX = 50

const HEADER = '# 项目：任务、角色和数据源都归在某个项目下。改这个文件立即生效。\n'

/** 不能用的标识：`global` 是自带的项目；`new` 是网页"新建项目"的地址（/ui/projects/new）。 */
const RESERVED: Readonly<Record<string, string>> = {
  global: 'global 是 Raindown 自带的项目，请换一个标识',
  new: 'new 留给了“新建项目”页面的地址，请换一个标识',
}

export interface WorkspaceInput {
  id: string
  name: string
  description: string
  /** 缺省 product。 */
  kind?: string | undefined
  repos?: string[] | undefined
}

export interface CreatedWorkspace {
  id: string
  ref: string
  kind: 'product' | 'function'
  name: string
  description: string
  repos: string[]
  /** 相对数据目录的文件位置。 */
  file: string
}

/** 逐项问题：`path` 为 id、name、description、kind、repos 或 repos.<序号>。 */
export interface WorkspaceProblem {
  path: string
  message: string
}

const repoPath = (id: string) => `${SUBDIR}/${id}.yaml`
const filePath = (id: string) => `config/${repoPath(id)}`
const config = (home: string) => raindownPaths(home).config

function textProblem(path: string, value: string, what: string, max: number): WorkspaceProblem[] {
  if (value === '') return [{ path, message: `请填写${what}` }]
  if (Array.from(value).length > max) return [{ path, message: `${what}最多 ${max} 个字` }]
  return []
}

function repoProblem(path: string, repo: string): WorkspaceProblem[] {
  const shown = `“${redactSecrets(repo)}”`
  if (!isAbsolute(repo)) {
    return [
      {
        path,
        message: `${shown} 不是完整路径。请从 / 开始写全，例如 /Users/me/work/shop（不能用 ~ 开头）`,
      },
    ]
  }
  try {
    const dir = statSync(repo)
    if (dir.isDirectory()) {
      // 符号链接之后的 .. 按文件系统解释，可能与写入时的路径化简指向不同目录。
      if (repo.split('/').includes('..')) {
        const saved = statSync(resolve(repo), { throwIfNoEntry: false })
        if (saved?.dev !== dir.dev || saved.ino !== dir.ino) {
          return [
            { path, message: `${shown} 中的 .. 会改变仓库位置，请直接填写目标文件夹的完整路径` },
          ]
        }
      }
      return []
    }
    return [{ path, message: `${shown} 是一个文件，请填仓库所在的文件夹` }]
  } catch {
    return [{ path, message: `找不到文件夹 ${shown}。请检查有没有写错，或先把仓库放到这个位置` }]
  }
}

function check(input: WorkspaceInput): Result<Omit<CreatedWorkspace, 'file'>> {
  const id = input.id.trim()
  // 自由文字写进配置前先遮蔽疑似密钥，与角色的显示名相同。
  const name = redactSecrets(input.name.trim())
  const description = redactSecrets(input.description.trim())
  const kind = input.kind ?? 'product'
  const given = (input.repos ?? []).map((r) => r.trim()).filter((r) => r !== '')
  const problems: WorkspaceProblem[] = []
  if (!WORKSPACE_ID_RE.test(id) || id.length > WORKSPACE_ID_MAX) {
    problems.push({
      path: 'id',
      message: `请用 1–${WORKSPACE_ID_MAX} 个小写字母、数字或短横线（-），以字母或数字开头，例如 my-shop`,
    })
  } else if (Object.hasOwn(RESERVED, id)) {
    problems.push({ path: 'id', message: RESERVED[id] as string })
  }
  problems.push(...textProblem('name', name, '名称', WORKSPACE_NAME_MAX))
  problems.push(...textProblem('description', description, '一句话说明', WORKSPACE_DESCRIPTION_MAX))
  if (kind !== 'product' && kind !== 'function') {
    problems.push({ path: 'kind', message: WORKSPACE_KIND_PROBLEM })
  }
  if (given.length > WORKSPACE_REPOS_MAX) {
    problems.push({ path: 'repos', message: `仓库最多 ${WORKSPACE_REPOS_MAX} 个` })
  } else {
    problems.push(...given.flatMap((repo, i) => repoProblem(`repos.${i}`, repo)))
  }
  if (kind === 'product' && given.length === 0) {
    problems.push({
      path: 'repos',
      message:
        '产品至少要有一个仓库，请写上它在这台电脑上的完整路径；没有仓库的工作请把种类选成职能',
    })
  }
  if (problems.length > 0) {
    return fail(
      'failure',
      'invalid_workspace',
      `项目没有建：${problems.map((p) => `${LABELS[p.path.split('.')[0] as string]}：${p.message}`).join('；')}`,
      { problems },
    )
  }
  return ok({
    id,
    ref: `ws/${id}`,
    kind: kind as CreatedWorkspace['kind'],
    name,
    description,
    repos: [...new Set(given.map((r) => resolve(r)))],
  })
}

const LABELS: Readonly<Record<string, string>> = {
  id: '标识',
  name: '名称',
  description: '一句话说明',
  kind: '种类',
  repos: '仓库路径',
}

const render = (ws: Omit<CreatedWorkspace, 'file'>) =>
  HEADER +
  stringify({
    id: ws.id,
    kind: ws.kind,
    name: ws.name,
    description: ws.description,
    ...(ws.kind === 'product' || ws.repos.length > 0 ? { repos: ws.repos } : {}),
  })

const checkFailed = (id: string): Result<never> =>
  fail(
    'failure',
    'config_check_failed',
    `没能检查 config 仓库里项目 ${id} 的状态，没有改动任何文件。${UNRECORDED_CHECK}`,
  )

/** 同名已有。文件写坏了的说改哪个文件，换标识解决不了（建项目只有本人能做，可以说细）。 */
async function exists(home: string, id: string): Promise<Result<never>> {
  const ref = `ws/${id}`
  const loaded = await loadWorkspaces(home)
  const broken =
    brokenWorkspaceFile(home, ref) !== null &&
    loaded.ok &&
    !loaded.data.workspaces.some((w) => w.ref === ref)
  return fail(
    'failure',
    'workspace_exists',
    broken
      ? unusableWorkspaceText(home, [ref])
      : `项目 ${ref} 已经有了（${filePath(id)}），没有改动它；请换一个标识`,
  )
}

/** 只允许新建。文件从工作目录删掉但还没提交时，也要保留这次删除。 */
async function checkNewFile(home: string, id: string): Promise<Result<void>> {
  const paths = [repoPath(id), `${SUBDIR}/${id}.yml`]
  const root = await git(config(home), ['rev-parse', '--show-prefix'])
  if (root.code !== 0 || root.stdout.trim() !== '') return checkFailed(id)
  const staged = await git(config(home), ['diff', '--cached', '--quiet', '--', ...paths])
  if (staged.code === 1) {
    return fail(
      'failure',
      'workspace_file_staged',
      `这个项目文件有已暂存的改动，请先提交或取消暂存后再试（${filePath(id)}）`,
    )
  }
  if (staged.code !== 0) return checkFailed(id)
  const listed = await git(config(home), ['ls-tree', '--name-only', 'HEAD', '--', ...paths])
  if (listed.code !== 0) return checkFailed(id)
  return listed.stdout.trim() === '' ? ok(undefined) : exists(home, id)
}

/** 提交失败：只撤下自己写的那份；期间被别人改过就不碰，如实说明。 */
async function undo(home: string, id: string, abs: string, text: string): Promise<Result<never>> {
  const clean = await unstage(config(home), [repoPath(id)])
  let removed = false
  try {
    const current = readRegularFile(abs, WORKSPACE_FILE_MAX_BYTES)
    if (current.kind === 'text' && current.text === text) {
      unlinkSync(abs)
      removed = true
    }
  } catch {}
  return removed && clean
    ? unrecorded('undone', `项目 ${id} 没能记进 config 的历史，已撤回，没有建成`)
    : unrecorded(
        'partial',
        `项目 ${id} 没能记进 config 的历史，也没能完整撤回，它可能已经在用；请先看一眼 ${filePath(id)}`,
      )
}

/** 新建项目：不合法返回 `invalid_workspace`（逐项问题），同名已有返回 `workspace_exists`。 */
export async function createWorkspace(
  home: string,
  input: WorkspaceInput,
): Promise<Result<CreatedWorkspace>> {
  const checked = check(input)
  if (!checked.ok) return checked
  const ws = checked.data
  const { id } = ws
  return withWriteLock(home, async () => {
    const dir = inspectConfigSubdir(home, SUBDIR)
    if (dir.state === 'unsafe') {
      return fail(
        'failure',
        'workspace_write_failed',
        `项目目录不能用：${dir.reason}；请把 config/${SUBDIR} 改回普通文件夹`,
      )
    }
    // 手写的 .yml 也会被读成同一个项目。
    if (lstatSync(join(dir.path, `${id}.yml`), { throwIfNoEntry: false })) return exists(home, id)
    const available = await checkNewFile(home, id)
    if (!available.ok) return available
    const text = render(ws)
    const unreadable = workspaceTextProblem(`${id}.yaml`, text)
    if (unreadable !== null)
      return fail('failure', 'workspace_write_failed', `${unreadable}，没有建（${filePath(id)}）`)
    const abs = join(dir.path, `${id}.yaml`)
    const tmp = join(dir.path, `.${id}.yaml.raindown-${randomUUID()}.tmp`)
    try {
      await mkdir(dir.path, { recursive: true })
      // 先写完临时文件再用硬链接排他发布：不留半份文件，也不覆盖同名文件。
      await writeFile(tmp, text, { flag: 'wx' })
      linkSync(tmp, abs)
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code === 'EEXIST') return exists(home, id)
      return fail('failure', 'workspace_write_failed', `没能写入项目文件 ${filePath(id)}`)
    } finally {
      await unlink(tmp).catch(() => {})
    }
    const created = { ...ws, file: filePath(id) }
    const committed = await gitCommit(config(home), {
      paths: [repoPath(id)],
      author: raindownAuthor('user'),
      message: `workspace: 新建项目 ${id}`,
    })
    return committed.ok ? ok(created) : undo(home, id, abs, text)
  })
}

const BOM = '\uFEFF'
const HAND_EDIT = '请先在这个文件里把它改成一行一项的普通写法，再来保存'

/** 存成以后的样子；`recorded` 为 false 是设置已经生效，只是没能记进 `config/` 的历史。 */
export type SavedWorkspaceEntry = WorkspaceEntryRead & { recorded: boolean }

/**
 * 改项目的总入口（add-conversation D6），`next` 为 null 是取消。只动文件里 `entry` 那一段。
 * `seen` 是页面看到的版本，在写入锁里现读核对，对不上返回 `chat_changed`；`check` 紧挨着写入再核一次。
 *
 * 和别的配置不一样，文件换上去就算数，记不进历史也不退回：它决定的是此刻谁能派活，使用者点了暂停就要立刻作数。
 * 没记上的由下一次保存一起记进去。
 */
export const saveWorkspaceEntry = (
  home: string,
  ref: string,
  next: WorkspaceEntryNext | null,
  seen: string,
  check: () => Result<unknown> | Promise<Result<unknown>>,
): Promise<Result<SavedWorkspaceEntry>> =>
  saveWorkspacePart(home, ref, seen, check, {
    read: () => readWorkspaceEntrySync(home, ref),
    edit: (text) => editWorkspaceEntry(text, next),
    what: '总入口',
    did: next === null ? '取消' : '修改',
  })

/** 改几个岗位由谁担任，或几页做法的开关（add-playbook-flows F3）：一次写入，有一项不合格就都不写；规矩和改总入口一样。 */
export const saveWorkspaceItems = async (
  home: string,
  ref: string,
  edits: readonly WorkspaceItemEdit[],
  seen: string,
  check: () => Result<unknown> | Promise<Result<unknown>>,
): Promise<Result<WorkspaceItemsRead & { recorded: boolean }>> => {
  const [bad] = edits.flatMap(({ section, item, next }) =>
    next === null ? [] : workspaceItems({ [section]: { [item]: next } }).problems,
  )
  if (bad !== undefined) return fail('usage', 'invalid_arguments', `没有改：${bad.message}`)
  return saveWorkspacePart(home, ref, seen, check, {
    read: () => readWorkspaceItemsSync(home, ref),
    edit: (text) =>
      edits.reduce<string | null>(
        (now, edit) => (now === null ? null : editWorkspaceItem(now, edit)),
        text,
      ),
    what: edits
      .map(({ section, item }) => `${section === 'posts' ? '岗位' : '做法'} ${item} `)
      .join('和'),
    did: edits.every((e) => e.next === null) ? '去掉' : '修改',
  })
}

async function saveWorkspacePart<R extends { name: string; text: string; version: string }>(
  home: string,
  ref: string,
  seen: string,
  check: () => Result<unknown> | Promise<Result<unknown>>,
  o: {
    read: () => R | null
    edit: (text: string) => string | null
    what: string
    did: string
  },
): Promise<Result<R & { recorded: boolean }>> {
  const id = ref.replace(/^ws\//, '')
  const { read } = o
  const unusable = () => fail('failure', 'unknown_workspace', unusableWorkspaceText(home, [ref]))
  const changed = (message: string) => fail('failure', 'chat_changed', message)
  return withWriteLock(home, async () => {
    const first = read()
    if (first === null) return unusable()
    const path = `${SUBDIR}/${first.name}`
    const abs = join(config(home), path)
    const repo = (...args: string[]) => git(config(home), [...args, '--', path])
    const root = await git(config(home), ['rev-parse', '--show-prefix'])
    const usable = root.code === 0 && root.stdout.trim() === ''
    // 暂存的和现在的文件一样，是上次记到一半留下的，接着记；不一样的是别人的。
    if (
      usable &&
      (await repo('diff', '--cached', '--quiet')).code === 1 &&
      (await repo('diff', '--quiet')).code !== 0
    ) {
      return fail(
        'failure',
        'workspace_file_staged',
        `这个项目文件有已暂存的改动，请先提交或取消暂存后再试（config/${path}）`,
      )
    }
    /** 把现在的文件记进历史；本来就和历史里一样的也算记上了。 */
    const record = async (): Promise<boolean> => {
      if (!usable) return false
      const clean = async () => {
        const r = await repo('status', '--porcelain')
        return r.code === 0 && r.stdout.trim() === ''
      }
      if (await clean()) return true
      const committed = await gitCommit(config(home), {
        paths: [path],
        author: raindownAuthor('user'),
        message: `workspace: ${o.did}项目 ${id} 的${o.what}`.trimEnd(),
      })
      if (committed.ok) return true
      await unstage(config(home), [path])
      // 改回了历史里的样子：没有可提交的。
      return clean()
    }

    const now = read()
    if (now === null) return unusable()
    if (now.version !== seen)
      return changed(`${o.what}的设置刚才变了，这次没有改。下面是最新的，请看过再改`)
    const checked = await check()
    if (!checked.ok) return checked
    const edited = o.edit(now.text)
    if (edited === null) {
      return fail(
        'failure',
        'workspace_write_failed',
        `没能只改${o.what}这一项，没有保存。${HAND_EDIT}（config/${path}）`,
      )
    }
    if (edited !== now.text) {
      try {
        // 读的时候去掉了文件开头的标记，写回要带上。
        const raw = readFileSync(abs, 'utf8')
        const mark = raw.startsWith(BOM) ? BOM : ''
        const unreadable = workspaceTextProblem(now.name, mark + edited)
        if (unreadable !== null)
          return fail(
            'failure',
            'workspace_write_failed',
            `${unreadable}，没有保存（config/${path}）`,
          )
        // 紧挨着换之前再读一次：换成了链接、换了文件名、改了内容的，都不写。
        const still = () => {
          const last = read()
          return (
            last?.name === now.name &&
            last.text === now.text &&
            readFileSync(abs, 'utf8') === mark + now.text
          )
        }
        if (!replaceFile(abs, mark + edited, still))
          return changed('项目文件刚才又被改了，这次没有保存，请看过最新的再改')
      } catch {
        return fail(
          'failure',
          'workspace_write_failed',
          `没能写入项目文件，没有保存，请再试一次（config/${path}）`,
        )
      }
    }
    const recorded = await record()
    const after = read()
    return after?.text === edited
      ? ok({ ...after, recorded })
      : changed('已经保存过，可是项目文件刚才又被改了，请看过最新的')
  })
}
