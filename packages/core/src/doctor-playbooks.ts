import { readdirSync } from 'node:fs'
import { join } from 'node:path'
import type { RuleProblem } from './automation/config.ts'
import type { AutomationRule } from './automation/schema.ts'
import {
  builtinDeliverable,
  isBuiltinDeliverable,
  writtenDeliverable,
} from './deliverables/builtin.ts'
import {
  checkDeliverableSpec,
  type DeliverablesDirState,
  inspectConfigSubdir,
  parseYaml,
  readRegularFile,
} from './deliverables/load.ts'
import {
  hideSecrets,
  NO_REGISTERED_SECRETS,
  type RegisteredSecrets,
} from './deliverables/secrets.ts'
import { deliverableVersion } from './deliverables/version.ts'
import type { DoctorCheck } from './doctor.ts'
import { runProblems } from './flows/ready.ts'
import type { GitOptions } from './git.ts'
import { raindownPaths } from './home.ts'
import { readAddedAt } from './kb/git-read.ts'
import { type KnowledgeSnapshot, knowledgeSnapshots, playbookOf } from './kb/knowledge.ts'
import { pageNeeds } from './kb/pinned.ts'
import { readPrincipalsNow } from './principals/load.ts'
import { switchedOn } from './schema/workspace.ts'
import { allWorkspaceItems, readWorkspaceEntrySync } from './workspace-entry.ts'

/**
 * 体检里和做法页有关的两样（add-playbook-flows F10、F6）：不再生效的旧设置照哪页改写，打开了自己开始却开不了的。
 * 都不算体检没通过：中枢照常能用，只是这几处不会动。
 */

const retired = (id: string, message: string, hint: string): DoctorCheck => ({
  id: `retired.${id}`,
  ok: false,
  severity: 'warning',
  message,
  hint,
})

const REMOVE = '改写好以后，旧文件你自己删'
const SAMPLE = (name: string) => `在知识库新建一页做法，照“${name}”那份样例写`

/** 这种规则问题是升级前的写法，不是写错：体检单列，同一角色的别的规则照常。 */
export const isRetiredRule = (p: RuleProblem): boolean =>
  p.code === 'always_retired' || p.code === 'deliverable_missing'

export function retiredRuleCheck(
  role: string,
  file: string,
  rules: readonly AutomationRule[],
  problems: readonly RuleProblem[],
): DoctorCheck[] {
  const named = (code: RuleProblem['code']) =>
    problems
      .filter((p) => p.code === code)
      .map((p) => rules[Number(p.path.split('.')[1])]?.id ?? p.path)
      .join('、')
  const [always, custom] = [named('always_retired'), named('deliverable_missing')]
  return [
    ...(always === ''
      ? []
      : [
          retired(
            `rule.${role}.always`,
            `角色 ${file} 里到点就开的规则没有在执行：${always}`,
            `${SAMPLE('每天检查')}，用 every 写几点开始，再到项目里打开“自己开始”；然后把这条规则从角色文件里删掉`,
          ),
        ]),
    ...(custom === ''
      ? []
      : [
          retired(
            `rule.${role}.deliverable`,
            `角色 ${file} 里的规则写着已经没有的交付约定，没有在执行：${custom}`,
            `${SAMPLE('单独做一件')}，再把规则里的 deliverable 换成 playbook，写那一页的名字`,
          ),
        ]),
  ]
}

const unread = (dir: DeliverablesDirState, id: string, sub: string): DoctorCheck[] =>
  dir.state === 'unsafe'
    ? [
        retired(
          id,
          `config/${sub}/ 不再使用，也没有看里面有什么：${dir.reason}`,
          '里面有你自己写的，要改写成做法页才会生效；没有就可以删掉',
        ),
      ]
    : []

/**
 * 体检用：`config/deliverables/` 里升级前改过的、自定义的，都不再生效；内容和随程序发的一样的不算。链接不读，也算一份。
 */
export function leftoverDeliverables(home: string): { dir: DeliverablesDirState; files: string[] } {
  const dir = inspectConfigSubdir(home, 'deliverables')
  if (dir.state !== 'ok') return { dir, files: [] }
  const files = readdirSync(dir.path)
    .filter((file) => file.endsWith('.yaml') && !file.startsWith('.'))
    .sort()
  return { dir, files: files.filter((file) => !sameAsBuiltin(join(dir.path, file), file)) }
}

/** 2026-12-23 随程序写进数据目录的 `review`：后来只改了两处措辞，没动过它的人不该被说"改过"。 */
const SHIPPED_REVIEW = '36a8e436c4dfd9c0'

function sameAsBuiltin(path: string, file: string): boolean {
  const name = file.slice(0, -'.yaml'.length)
  if (!isBuiltinDeliverable(name)) return false
  const read = readRegularFile(path)
  const yaml = read.kind === 'text' ? parseYaml(read.text) : null
  if (!yaml?.ok) return false
  const checked = checkDeliverableSpec(yaml.value, { registeredSecrets: NO_REGISTERED_SECRETS })
  if (!checked.ok) return false
  const version = deliverableVersion(checked.spec)
  return (
    version === builtinDeliverable(name).version ||
    (name === 'review' && version === SHIPPED_REVIEW)
  )
}

/** 旧的工作流一个项目一个文件夹：哪个文件夹里还有哪几个文件；文件夹是链接的不看里面，`files` 为空。 */
function leftoverFlows(dir: DeliverablesDirState): { folder: string; files: string[] }[] {
  if (dir.state !== 'ok') return []
  return readdirSync(dir.path, { withFileTypes: true })
    .flatMap((project) => {
      if (project.isSymbolicLink()) return [{ folder: project.name, files: [] }]
      if (!project.isDirectory()) return []
      const files = readdirSync(join(dir.path, project.name))
        .filter((f) => f.endsWith('.yaml') && !f.startsWith('.'))
        .sort()
      return files.length === 0 ? [] : [{ folder: project.name, files }]
    })
    .sort((a, b) => (a.folder < b.folder ? -1 : 1))
}

/** 旧的工作流文件、改过的和自定义的交付约定、总入口写着的旧约定名。 */
export function retiredChecks(home: string, registered: RegisteredSecrets): DoctorCheck[] {
  const list = (files: readonly string[]) => files.map((f) => hideSecrets(f, registered)).join('、')
  const checks: DoctorCheck[] = []
  const workspaces = allWorkspaceItems(home)

  const flows = inspectConfigSubdir(home, 'flows')
  checks.push(...unread(flows, 'flows', 'flows'))
  const howFlows = `${SAMPLE('分头写再合稿')}，再到项目的岗位里填上由谁担任；${REMOVE}`
  const projects = new Set(workspaces.map(({ ref }) => ref))
  const stray: string[] = []
  for (const { folder, files } of leftoverFlows(flows)) {
    const workspace = `ws/${folder}`
    if (!projects.has(workspace)) {
      stray.push(...(files.length === 0 ? [folder] : files.map((f) => `${folder}/${f}`)))
      continue
    }
    const where = `config/flows/${hideSecrets(folder, registered)}`
    const what =
      files.length === 0
        ? `${where} 是个链接，没有看里面有什么；里面的旧工作流都没有生效`
        : `${where}/ 里的旧工作流没有生效：${list(files)}`
    checks.push({
      ...retired(`flows.${workspace}`, what, howFlows),
      workspace,
    })
  }
  if (stray.length > 0)
    checks.push(
      retired(
        'flows',
        `config/flows/ 里的旧工作流没有生效，也对不上现在的任何项目：${list(stray)}`,
        howFlows,
      ),
    )

  const { dir, files } = leftoverDeliverables(home)
  checks.push(...unread(dir, 'deliverables', 'deliverables'))
  if (files.length > 0)
    checks.push(
      retired(
        'deliverables',
        `config/deliverables/ 里你改过的、自己写的交付约定没有生效：${list(files)}`,
        `现在用的是自带的约定，原来写了要你确认的也不再等你点头。还要用的，${SAMPLE('单独做一件')}，要你确认的写进去，再到新建任务、总入口或角色的规则里选那一页；${REMOVE}`,
      ),
    )

  for (const { ref } of workspaces) {
    const entry = readWorkspaceEntrySync(home, ref)?.entry
    if (entry?.deliverable === undefined) continue
    const file = `config/workspaces/${ref.slice('ws/'.length)}.yaml`
    if (entry.playbook !== undefined)
      checks.push(
        retired(
          `entry.${ref}`,
          `项目 ${ref} 的总入口同时写了 deliverable 和 playbook，不知道按哪个派活`,
          `在 ${file} 的 entry 里只留 playbook`,
        ),
      )
    else if (!writtenDeliverable(entry.deliverable, 'general').ok)
      checks.push(
        retired(
          `entry.${ref}`,
          `项目 ${ref} 的总入口写着已经没有的交付约定 ${hideSecrets(entry.deliverable, registered)}，现在派不了活`,
          `${SAMPLE('单独做一件')}，再到项目的总入口设置里选那一页`,
        ),
      )
  }
  return checks
}

/** 打开了自己开始、但到点开不了的：每个项目每一页一条，写明原因。 */
export async function autoStartChecks(home: string, git: GitOptions = {}): Promise<DoctorCheck[]> {
  const items = allWorkspaceItems(home)
  const checks = items.flatMap(({ ref, problems }) =>
    problems
      .filter((p) => p.section === 'playbooks')
      .map(
        (p): DoctorCheck => ({
          id: `playbooks.${ref}.${p.item ?? ''}`,
          ok: false,
          severity: 'warning',
          message: `项目 ${ref} 的做法开关${p.item === null ? '' : ` ${p.item}`} 写坏了，当作没打开：${p.message}`,
          hint: `改好 config/workspaces/${ref.slice('ws/'.length)}.yaml 里的 playbooks，或在项目里重新打开`,
        }),
      ),
  )
  const auto = items.flatMap((ws) =>
    Object.entries(ws.playbooks).flatMap(([page, { auto: at }]) =>
      at === undefined ? [] : [{ ws, page, at }],
    ),
  )
  if (auto.length === 0) return checks
  const snap = await knowledgeSnapshots(raindownPaths(home).brain, git).take()
  const roles = readPrincipalsNow(home).principals
  for (const { ws, page, at } of auto) {
    const why = await whyNotStarting(home, snap, ws, page, at, roles, git)
    if (why !== null)
      checks.push({
        id: `auto.${ws.ref}.${page}`,
        ok: false,
        severity: 'warning',
        message: `项目 ${ws.ref} 的做法 ${page} ${why.at === 'page' ? '没登记上，不会自己开始' : '到点也开不了'}：${why.message}`,
        hint: '改好以后约半分钟生效，不用重启；不想让它自己开始，就在项目里关掉',
      })
  }
  return checks
}

async function whyNotStarting(
  home: string,
  snap: KnowledgeSnapshot,
  ws: ReturnType<typeof allWorkspaceItems>[number],
  page: string,
  at: string,
  roles: ReturnType<typeof readPrincipalsNow>['principals'],
  git: GitOptions,
): Promise<{ at: 'page' | 'people'; message: string } | null> {
  const unusable = (message: string) => ({ at: 'page' as const, message })
  if (snap.state === 'unavailable') return unusable('现在读不到知识库')
  const found = playbookOf(snap, page, ws.ref)
  if (!found.ok) return unusable(found.error.message)
  if (found.data.opens === 'task' || found.data.graph.every === null)
    return unusable('这一页没写什么时候开始（every）')
  const added = await readAddedAt(
    raindownPaths(home).brain,
    snap.commit as string,
    `skills/${page}/SKILL.md`,
    git,
  )
  if (!added.ok) return unusable('现在读不到知识库')
  if (!switchedOn(at, added.data))
    return unusable('打开以后这一页删掉重建过，原来的打开不作数，请看过再打开一次')
  const { playbook, reads } = found.data
  const said = runProblems(snap, found.data, ws, roles, pageNeeds(home, [playbook, ...reads]))
  return said.length === 0 ? null : { at: 'people', message: said.join('；') }
}
