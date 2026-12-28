import { createHash, randomUUID } from 'node:crypto'
import {
  existsSync,
  linkSync,
  lstatSync,
  readdirSync,
  readFileSync,
  renameSync,
  unlinkSync,
} from 'node:fs'
import { mkdir, unlink, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import {
  brokenWorkspaceFile,
  FLOW_UNREADABLE,
  type FlowDefinition,
  type FlowProblem,
  fail,
  flowKey,
  git,
  gitCommit,
  inspectConfigSubdir,
  loadWorkspacesSync,
  ok,
  parseFlow,
  parseYaml,
  type Result,
  raindownAuthor,
  raindownPaths,
  readRegularFile,
  UNRECORDED_CHECK,
  unrecorded,
  unstage,
  withWriteLock,
} from '@raindown/core'
import { stringify } from 'yaml'

/**
 * 工作流的定义文件（add-flows D1、4.1）：`config/flows/<项目标识>/<工作流标识>.yaml`。
 *
 * 每次都现读，不缓存。版本是文件原文 SHA-256 的前 16 位；存、删都带看到的那一版，在写锁里读一次再比，写之前
 * 再比一次：对不上就什么都不写。写法照项目文件和角色文件：只在 `config/` 仓库提交这一个路径，记不进历史就撤回。
 */

const SUBDIR = 'flows'
/** 读和写同一个限额，按写出来的字节数算。 */
const FILE_MAX_BYTES = 64 * 1024
const HEADER = '# 工作流：几个 bot 怎么一起做一件事。改这个文件只影响之后开跑的。\n'

const textOf = (def: FlowDefinition): string => HEADER + stringify(def)

/** 存下来会超过多大；放得下是 null。先核再存，不然存进去的自己读不回来。 */
export function tooLarge(def: FlowDefinition): FlowProblem | null {
  const bytes = Buffer.byteLength(textOf(def))
  if (bytes <= FILE_MAX_BYTES) return null
  const message = `整份写下来有 ${Math.ceil(bytes / 1024)} KiB，最多 ${FILE_MAX_BYTES / 1024} KiB，把要做什么、可选值写短一些`
  return { at: '', code: 'too_long', message }
}

export interface FlowFile {
  id: string
  version: string
  /** 写坏了的是 null，`problems` 里写着哪里坏。 */
  definition: FlowDefinition | null
  problems: FlowProblem[]
}

export interface FlowFiles {
  /** 这个项目的全部工作流，按标识排。没有这个项目返回 `unknown_workspace`。 */
  list(workspace: string): Result<FlowFile[]>
  /** 没有这个文件是 null。 */
  read(workspace: string, id: string): Result<FlowFile | null>
  /** `seen` 是看到的版本，新建是 null。`def` 已经核过没有问题、放得下。 */
  save(workspace: string, def: FlowDefinition, seen: string | null): Promise<Result<FlowFile>>
  remove(workspace: string, id: string, seen: string): Promise<Result<null>>
}

export const flowFilePath = (workspace: string, id: string): string =>
  `config/${SUBDIR}/${workspace.slice('ws/'.length)}/${id}.yaml`

export const FLOW_CHANGED = '这个工作流已经在别处改过，请看过现在的样子再点'
export const FLOW_GONE = '这个工作流已经删了'
const changed = (gone = false) => fail('failure', 'flow_changed', gone ? FLOW_GONE : FLOW_CHANGED)

const versionOf = (bytes: string | Uint8Array): string =>
  createHash('sha256').update(bytes).digest('hex').slice(0, 16)

const broken = (id: string, version: string, message: string): FlowFile => ({
  id,
  version,
  definition: null,
  problems: [{ at: '', code: 'format', message }],
})

function readFlow(abs: string, id: string): FlowFile | null {
  const file = readRegularFile(abs, FILE_MAX_BYTES)
  if (file.kind === 'absent') return null
  // 读不成文字的也要有版本：删它时同样核看到的是哪一份。
  if (file.kind !== 'text')
    return broken(
      id,
      versionOf(readFileSync(abs)),
      file.kind === 'too_large'
        ? `这个文件超过了 ${FILE_MAX_BYTES / 1024} KiB，读不出来`
        : '这个文件不是文字，读不出来',
    )
  const version = versionOf(file.text)
  const yaml = parseYaml(file.text, '工作流')
  if (!yaml.ok) return broken(id, version, yaml.problems[0]?.message ?? '这个文件的格式不对')
  const parsed = parseFlow(yaml.value)
  if (!parsed.ok) return { id, version, definition: null, problems: parsed.problems }
  if (parsed.definition.id !== id)
    return broken(id, version, `文件里的 id 写的是 ${parsed.definition.id}，要和文件名一样`)
  return { id, version, definition: parsed.definition, problems: [] }
}

export const LATER = `${FLOW_UNREADABLE}，过一会儿再试`

/** 没有这个项目；项目的设置这一刻读不出来的，不说没有。 */
export function noProject(home: string, workspace: string): Result<never> | null {
  const loaded = existsSync(raindownPaths(home).workspaces) ? loadWorkspacesSync(home) : null
  if (loaded?.ok && loaded.data.workspaces.some((w) => w.ref === workspace)) return null
  return !loaded?.ok || brokenWorkspaceFile(home, workspace) !== null
    ? fail('failure', 'flow_not_allowed', LATER)
    : fail('failure', 'unknown_workspace', `没有项目 ${workspace}`)
}

export function createFlowFiles(home: string): FlowFiles {
  const config = raindownPaths(home).config

  /** 这个项目放工作流的文件夹；还没有就是 null。链接、不是文件夹的不读也不写。 */
  function dirOf(workspace: string): Result<string | null> {
    const none = noProject(home, workspace)
    if (none !== null) return none
    for (const sub of [SUBDIR, join(SUBDIR, workspace.slice('ws/'.length))]) {
      const dir = inspectConfigSubdir(home, sub)
      if (dir.state === 'unsafe')
        return fail('failure', 'config_check_failed', `放工作流的文件夹不能用：${dir.reason}`)
      if (dir.state === 'missing') return ok(null)
    }
    return ok(join(config, SUBDIR, workspace.slice('ws/'.length)))
  }

  const read: FlowFiles['read'] = (workspace, id) => {
    const dir = dirOf(workspace)
    if (!dir.ok) return dir
    if (dir.data === null || !flowKey.safeParse(id).success) return ok(null)
    return ok(readFlow(join(dir.data, `${id}.yaml`), id))
  }

  /** 这个文件有已暂存的改动时停下，免得撤回时把它盖掉。 */
  async function staged(repoPath: string): Promise<Result<null>> {
    const failed = () =>
      fail(
        'failure',
        'config_check_failed',
        `没能检查 config 仓库里 ${repoPath} 的状态，没有改动任何文件。${UNRECORDED_CHECK}`,
      )
    const root = await git(config, ['rev-parse', '--show-prefix'])
    if (root.code !== 0 || root.stdout.trim() !== '') return failed()
    const diff = await git(config, ['diff', '--cached', '--quiet', '--', repoPath])
    if (diff.code === 1)
      return fail(
        'failure',
        'config_check_failed',
        `这个文件有已暂存的改动，请先提交或取消暂存后再试（config/${repoPath}）`,
      )
    return diff.code === 0 ? ok(null) : failed()
  }

  /** 把这个文件换成 `text`（null 是删掉），记进历史；记不进去就换回原来的。 */
  async function replace(
    workspace: string,
    id: string,
    seen: string | null,
    text: string | null,
  ): Promise<Result<null>> {
    return withWriteLock(home, async () => {
      const dir = dirOf(workspace)
      if (!dir.ok) return dir
      const path = join(config, SUBDIR, workspace.slice('ws/'.length))
      const abs = join(path, `${id}.yaml`)
      const repoPath = flowFilePath(workspace, id).slice('config/'.length)
      const now = () => (flowKey.safeParse(id).success ? readFlow(abs, id) : null)
      const current = now()
      if ((current?.version ?? null) !== seen) return changed(current === null)
      // 不是普通文件的（链接、文件夹）读不出来，也不去动它。
      if (current === null && lstatSync(abs, { throwIfNoEntry: false }) !== undefined)
        return fail('failure', 'config_check_failed', `${flowFilePath(workspace, id)} 不是普通文件`)
      const free = await staged(repoPath)
      if (!free.ok) return free
      const tracked = await git(config, ['ls-files', '--error-unmatch', '--', repoPath])
      const before = current === null ? null : readFileSync(abs)
      const tmp = join(path, `.${id}.yaml.raindown-${randomUUID()}.tmp`)
      /** 先写完临时文件再换上去：不留半份。`still` 在换之前最后问一次，问完到换没有等待。 */
      const put = async (content: string | Uint8Array, fresh: boolean, still = () => true) => {
        await writeFile(tmp, content, { flag: 'wx' })
        try {
          if (!still()) return false
          if (fresh) linkSync(tmp, abs)
          else renameSync(tmp, abs)
          return true
        } finally {
          await unlink(tmp).catch(() => {})
        }
      }
      // 等仓库检查的时候文件可能又被手改了。
      const still = () => (now()?.version ?? null) === seen
      try {
        await mkdir(path, { recursive: true })
        if (text !== null) {
          if (!(await put(text, seen === null, still))) return changed(now() === null)
        } else {
          if (!still()) return changed(now() === null)
          unlinkSync(abs)
        }
      } catch (err) {
        if ((err as NodeJS.ErrnoException).code === 'EEXIST') return changed()
        return unrecorded('undone', `没能写 ${flowFilePath(workspace, id)}，什么都没变`)
      }
      // 手写进来、从没记过的文件，删掉以后没有要记的。
      if (text === null && tracked.code !== 0) return ok(null)
      const done = await gitCommit(config, {
        paths: [repoPath],
        author: raindownAuthor('user'),
        message: `flow: ${text === null ? '删除' : seen === null ? '新建' : '修改'}工作流 ${workspace} ${id}`,
      })
      // 内容和历史里的一样（手改过又改回去），没有可记的，也算成了。
      if (done.ok || (await git(config, ['diff', '--quiet', 'HEAD', '--', repoPath])).code === 0)
        return ok(null)
      const clean = await unstage(config, [repoPath])
      let undone = false
      try {
        if (before === null) unlinkSync(abs)
        else await put(before, text === null)
        undone = true
      } catch {}
      return undone && clean
        ? unrecorded('undone', '这次改动没能记进 config 的历史，已经撤回，什么都没变')
        : unrecorded(
            'partial',
            `这次改动没能记进 config 的历史，也没能完整撤回，请先看一眼 ${flowFilePath(workspace, id)}`,
          )
    })
  }

  return {
    read,
    list(workspace) {
      const dir = dirOf(workspace)
      if (!dir.ok) return dir
      const { data: path } = dir
      if (path === null) return ok([])
      return ok(
        readdirSync(path)
          .filter((name) => name.endsWith('.yaml'))
          .map((name) => name.slice(0, -'.yaml'.length))
          .filter((id) => flowKey.safeParse(id).success)
          .sort()
          .flatMap((id) => readFlow(join(path, `${id}.yaml`), id) ?? []),
      )
    },
    async save(workspace, def, seen) {
      const written = await replace(workspace, def.id, seen, textOf(def))
      if (!written.ok) return written
      const file = read(workspace, def.id)
      if (!file.ok) return file
      return file.data === null ? changed(true) : ok(file.data)
    },
    remove: (workspace, id, seen) => replace(workspace, id, seen, null),
  }
}
