import { existsSync, readdirSync, readFileSync } from 'node:fs'
import { readdir, readFile } from 'node:fs/promises'
import { join, relative } from 'node:path'
import { parse, YAMLParseError } from 'yaml'
import { raindownPaths } from './home.ts'
import { fail, ok, type Result } from './result.ts'
import { defaultGithubConfig, type GithubConfig } from './schema/github.ts'
import { workspaceSchema } from './schema/workspace.ts'
import { formatZodIssues, type ValidationIssue } from './validation-issue.ts'

export type WorkspaceKind = 'product' | 'function' | 'global'

export interface Workspace {
  /** 不含 `ws/` 前缀的 id。 */
  id: string
  /** 完整标识 `ws/<id>`。 */
  ref: string
  kind: WorkspaceKind
  name: string
  description: string
  repos: string[]
  /** 定义文件（相对 raindown-home）；`ws/global` 为 null。 */
  file: string | null
  /** PR 订阅与直通设置（已补默认值；harness-neutral 8.2）。 */
  github: GithubConfig
}

export interface WorkspaceSet {
  /** 第一个总是隐式的 `ws/global`，其余按 id 排序。 */
  workspaces: Workspace[]
  /** 定义文件中的问题；有问题的文件不会出现在 workspaces 中。 */
  issues: ValidationIssue[]
}

export const GLOBAL_WORKSPACE: Workspace = {
  id: 'global',
  ref: 'ws/global',
  kind: 'global',
  name: 'Global',
  description: '隐式存在的全局 workspace，不需要定义文件',
  repos: [],
  file: null,
  github: defaultGithubConfig(),
}

/** 写到一个没有的项目时怎么办：先看有哪些，没有就新建（add-workspace-create）。 */
export const CREATE_WORKSPACE_HINT =
  '用 raindown ws list 看现在有哪些项目；要新建，用 raindown ws create 或打开网页的“项目”页'
export const missingWorkspaceText = (refs: string) =>
  `项目不存在：${refs}。${CREATE_WORKSPACE_HINT}`

/**
 * 读取 `config/workspaces/*.yaml`（resource-registry）。目录不存在时只返回 `ws/global`；
 * 单个文件的格式问题记入 issues，不会让整体失败。
 */
export async function loadWorkspaces(home: string): Promise<Result<WorkspaceSet>> {
  const dir = raindownPaths(home).workspaces
  if (!existsSync(dir)) return workspaceSetOf(home, dir, [], new Map())
  let names: string[]
  try {
    names = workspaceFileNames(await readdir(dir))
  } catch (err) {
    return fail('failure', 'read_failed', `无法读取 ${dir}：${(err as Error).message}`)
  }
  const texts = new Map<string, string | Error>()
  for (const name of names) {
    texts.set(name, await readFile(join(dir, name), 'utf8').catch((err: Error) => err))
  }
  return workspaceSetOf(home, dir, names, texts)
}

/**
 * 同步读取（add-observations-and-triage D10）：自动化判定要在写采样与写账本之间的同一段同步代码里
 * 现读角色文件，项目登记也只能同步读。结果与 `loadWorkspaces` 相同。
 */
export function loadWorkspacesSync(home: string): Result<WorkspaceSet> {
  const dir = raindownPaths(home).workspaces
  if (!existsSync(dir)) return workspaceSetOf(home, dir, [], new Map())
  let names: string[]
  try {
    names = workspaceFileNames(readdirSync(dir))
  } catch (err) {
    return fail('failure', 'read_failed', `无法读取 ${dir}：${(err as Error).message}`)
  }
  const texts = new Map<string, string | Error>()
  for (const name of names) {
    try {
      texts.set(name, readFileSync(join(dir, name), 'utf8'))
    } catch (err) {
      texts.set(name, err as Error)
    }
  }
  return workspaceSetOf(home, dir, names, texts)
}

/** 项目文件读不了或不是 YAML：只写位置和怎么改，不带解析器的英文原文。 */
function unreadableText(err: unknown): string {
  if (err instanceof YAMLParseError) {
    const at = err.linePos?.[0]
    return `不是合法的 YAML${at ? `（第 ${at.line} 行第 ${at.col} 列附近）` : ''}：请检查缩进、冒号后面的空格，以及成对的引号和括号`
  }
  return '文件读不了：请确认它是普通文件，并且你有读取权限'
}

const workspaceFileNames = (all: string[]) =>
  all.filter((n) => /\.ya?ml$/.test(n) && !n.startsWith('.')).sort()

/** 由读到的各文件内容组成项目登记（读法由调用方决定：异步或同步）。 */
function workspaceSetOf(
  home: string,
  dir: string,
  names: readonly string[],
  texts: ReadonlyMap<string, string | Error>,
): Result<WorkspaceSet> {
  const workspaces: Workspace[] = []
  const issues: ValidationIssue[] = []
  for (const name of names) {
    const file = relative(home, join(dir, name))
    const base = name.replace(/\.ya?ml$/, '')
    const issue = (code: string, message: string, field?: string): ValidationIssue =>
      field === undefined ? { file, code, message } : { file, field, code, message }
    let data: unknown
    try {
      const text = texts.get(name)
      if (text instanceof Error) throw text
      data = parse(text ?? '')
    } catch (err) {
      issues.push(issue('invalid_yaml', unreadableText(err)))
      continue
    }
    const parsed = workspaceSchema.safeParse(data)
    if (!parsed.success) {
      issues.push(...formatZodIssues(parsed.error.issues, data, { file }))
      continue
    }
    const ws = parsed.data
    if (ws.id !== base) {
      issues.push(
        issue(
          'workspace_id_mismatch',
          `id "${ws.id}" 与文件名 "${base}" 不一致，请改成一样的`,
          'id',
        ),
      )
      continue
    }
    if (ws.id === 'global') {
      issues.push(
        issue(
          'workspace_reserved',
          'ws/global 是 Raindown 自带的项目，不能另外定义；请换一个标识和文件名',
          'id',
        ),
      )
      continue
    }
    workspaces.push({
      id: ws.id,
      ref: `ws/${ws.id}`,
      kind: ws.kind,
      name: ws.name,
      description: ws.description,
      repos: ws.repos ?? [],
      file,
      github: ws.github,
    })
  }
  return ok({ workspaces: [GLOBAL_WORKSPACE, ...workspaces], issues })
}
