import { execFileSync } from 'node:child_process'
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import {
  initRaindownHome,
  type PrincipalKind,
  ROLE_TOKEN_PREFIX,
  raindownPaths,
  roleActor,
} from '@raindown/core'
import { stringify } from 'yaml'
import { credentialFilePath, credentialsDir, hubTokensPath, sha256Hex } from '../src/index.ts'

/**
 * 角色测试的夹具（add-role-claims 第 2 节）：签发入口在 9B，这里直接往登记表写角色记录、
 * 往凭据目录写凭据文件。只给测试用，不做成命令。
 */

/** 第 n 份角色凭据的明文：`fhr_` 加 43 个字符（运行时拼出，不写成整段字面量）。 */
export const roleSecret = (n: number) =>
  `${ROLE_TOKEN_PREFIX}${String.fromCharCode(97 + (n % 26)).repeat(42)}${n % 10}`
/** 第 n 份凭据的编号：`tok_` 加 12 位十六进制。 */
export const credId = (n: number) => `tok_${n.toString(16).padStart(12, '0')}`

/**
 * 普通本机绑定令牌（身份不是 node:…）的历史记录夹具：现行签发已不能生成（add-bot-access D5），
 * 需要它的测试直接往登记表写这条记录。明文运行时拼出，编号与角色凭据的 `credId` 错开。
 */
export const boundSecret = (n: number) =>
  `fht_${String.fromCharCode(97 + (n % 26)).repeat(42)}${n % 10}`
export const boundId = (n: number) => `tok_b0b0${n.toString(16).padStart(8, '0')}`
export function boundRecord(n: number, actor: string): Record<string, unknown> {
  return {
    id: boundId(n),
    actor,
    sha256: sha256Hex(boundSecret(n)),
    issued_at: '2026-12-01T00:00:00.000Z',
    last_used_at: null,
    revoked_at: null,
  }
}

export interface RoleRecordOptions {
  revoked?: boolean
  note?: string
  /** 签发时角色能读外部内容（add-observations-and-triage D11：首次签发起固定）。 */
  reads_external?: boolean
  /** 填请求头接入签的。 */
  trial_first?: boolean
}

/** 登记表里的一条角色凭据记录。 */
export function roleRecord(
  n: number,
  roleId: string,
  kind: PrincipalKind,
  o: RoleRecordOptions = {},
): Record<string, unknown> {
  return {
    id: credId(n),
    actor: roleActor(roleId),
    sha256: sha256Hex(roleSecret(n)),
    issued_at: '2026-12-01T00:00:00.000Z',
    ...(o.note === undefined ? {} : { note: o.note }),
    last_used_at: null,
    revoked_at: o.revoked ? '2026-12-02T00:00:00.000Z' : null,
    role: {
      id: roleId,
      kind,
      delegate: kind === 'human',
      ...(o.reads_external ? { reads_external: true } : {}),
    },
    ...(o.trial_first ? { trial_first: true } : {}),
  }
}

/** 整体写登记表。 */
export function writeRegistry(home: string, records: readonly Record<string, unknown>[]) {
  mkdirSync(raindownPaths(home).state, { recursive: true })
  writeFileSync(hubTokensPath(home), JSON.stringify({ version: 1, tokens: records }, null, 2))
}

/** 写一份凭据文件（目录 0700、文件 0600），返回路径。 */
export function writeCredentialFile(home: string, n: number): string {
  mkdirSync(credentialsDir(home), { recursive: true, mode: 0o700 })
  const path = credentialFilePath(home, credId(n))
  writeFileSync(path, `${roleSecret(n)}\n`, { mode: 0o600 })
  return path
}

/** 一份合法的角色文件内容。 */
export const principalYaml = (over: Record<string, unknown> = {}) =>
  stringify({
    name: '写作助手',
    kind: 'human',
    owner: 'user',
    workspaces: ['ws/demo'],
    can: [],
    ...over,
  })

export const principalPath = (home: string, id: string) =>
  join(raindownPaths(home).config, 'principals', `${id}.yaml`)

export function writePrincipal(home: string, id: string, over: Record<string, unknown> = {}) {
  mkdirSync(join(raindownPaths(home).config, 'principals'), { recursive: true })
  writeFileSync(principalPath(home, id), principalYaml(over))
}

/** 建临时数据目录：初始化、两个项目（ws/demo、ws/demo-other），预置今天的备份免得启动时补做。 */
export async function roleHome(roots: string[], prefix = 'raindown-roles-'): Promise<string> {
  const root = mkdtempSync(join(tmpdir(), prefix))
  roots.push(root)
  const home = join(root, 'home')
  const init = await initRaindownHome(home)
  if (!init.ok) throw new Error(init.error.message)
  mkdirSync(join(home, 'config', 'workspaces'), { recursive: true })
  for (const id of ['demo', 'demo-other']) {
    writeFileSync(
      join(home, 'config', 'workspaces', `${id}.yaml`),
      stringify({ id, kind: 'product', name: id, description: '测试', repos: [] }),
    )
  }
  const backups = raindownPaths(home).backups
  mkdirSync(backups, { recursive: true })
  for (const offset of [0, 1]) {
    const d = new Date(Date.now() + offset * 86_400_000)
    const p2 = (x: number) => String(x).padStart(2, '0')
    writeFileSync(
      join(
        backups,
        `raindown-${d.getFullYear()}${p2(d.getMonth() + 1)}${p2(d.getDate())}-000000.db`,
      ),
      '',
    )
  }
  return home
}

export const cleanRoots = (roots: string[]) => {
  for (const r of roots.splice(0)) rmSync(r, { recursive: true, force: true })
}

/** 把夹具写进的角色文件提交到 config 仓库（像经命令建的一样）。 */
export function commitPrincipals(home: string) {
  const config = raindownPaths(home).config
  execFileSync('git', ['-C', config, 'add', '--', 'principals'])
  execFileSync('git', [
    '-C',
    config,
    '-c',
    'user.name=fixture',
    '-c',
    'user.email=fixture@example.invalid',
    'commit',
    '-q',
    '-m',
    'fixture: 角色文件',
    '--',
    'principals',
  ])
}
