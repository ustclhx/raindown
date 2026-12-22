import { lstat, readFile } from 'node:fs/promises'
import { join } from 'node:path'
import { listResearchFiles, pathReadable } from '../entries.ts'
import { classifyBrainPath } from './paths.ts'
import { FILE_MAX_BYTES, validateKbFile } from './schema.ts'

/** 检索与写锁内计数使用相同的合法文件集合，只在获准的项目目录里枚举。 */
export async function* researchFiles(brain: string, scope: readonly string[] | null) {
  for (const f of await listResearchFiles(brain, scope)) {
    if (f.type !== 'file' || classifyBrainPath(f.path).kind !== 'research') continue
    try {
      if (!(await pathReadable(brain, f.path))) continue
      const abs = join(brain, f.path)
      if ((await lstat(abs)).size > FILE_MAX_BYTES.research) continue
      const bytes = await readFile(abs)
      const checked = validateKbFile(f.path, bytes)
      if (checked.ok && checked.data.tier === 'research') yield { file: checked.data, bytes }
    } catch (err) {
      const code = (err as NodeJS.ErrnoException).code
      if (code !== 'ENOENT' && code !== 'EACCES' && code !== 'EPERM' && code !== 'ENOTDIR')
        throw err
    }
  }
}
