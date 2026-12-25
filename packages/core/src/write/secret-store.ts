import { randomUUID } from 'node:crypto'
import { readFile, rename, rm, unlink, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { gitCommit, raindownAuthor } from '../git.ts'
import { raindownPaths } from '../home.ts'
import { fail, ok, type Result } from '../result.ts'
import { unrecorded, unstage } from '../unrecorded.ts'
import { scanForSecrets } from './secrets.ts'

export async function readSecretFile(path: string): Promise<string | null> {
  try {
    return await readFile(path, 'utf8')
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === 'ENOENT') return null
    throw err
  }
}

/** 调用方持有 withWriteLock；这里只接收密文和公开配置，明文绝不落盘。 */
export async function commitSecretFiles(
  home: string,
  files: Map<string, string>,
): Promise<Result<void>> {
  if (files.size === 0) return ok(undefined)
  const dir = raindownPaths(home).config
  for (const content of files.values()) {
    const scanned = await scanForSecrets(content, { configPath: join(dir, '.gitleaks.toml') })
    if (!scanned.ok) return scanned
    if (scanned.data.findings.length)
      return fail('failure', 'secret_detected', '配置中检测到疑似明文密钥，已拒绝写入')
  }
  const originals = new Map<string, string | null>()
  try {
    for (const [path, content] of files) {
      const abs = join(dir, path)
      originals.set(path, await readSecretFile(abs))
      const tmp = `${abs}.raindown-${randomUUID()}.tmp`
      try {
        await writeFile(tmp, content, { flag: 'wx' })
        await rename(tmp, abs)
      } finally {
        await unlink(tmp).catch(() => {})
      }
    }
    const committed = await gitCommit(dir, {
      paths: [...files.keys()],
      author: raindownAuthor('user'),
      message: 'secrets: 更新加密密钥配置',
    })
    if (committed.ok) return ok(undefined)
  } catch {
    /* 错误不引用子进程输出，防止明文经诊断泄漏。 */
  }
  let restored = true
  for (const [path, before] of originals) {
    const abs = join(dir, path)
    try {
      if (before === null) await rm(abs, { force: true })
      else await writeFile(abs, before)
    } catch {
      restored = false
    }
  }
  const clean = await unstage(dir, [...files.keys()])
  return restored && clean
    ? unrecorded(
        'undone',
        '密钥没能记进 config 的历史，改动已撤回，和原来一样',
        'secrets_commit_failed',
      )
    : unrecorded(
        'partial',
        `密钥没能记进 config 的历史，也没能完整撤回；请先看一眼 ${[...files.keys()].map((f) => `config/${f}`).join('、')} 对不对`,
        'secrets_commit_failed',
      )
}
