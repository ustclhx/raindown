import { afterAll, expect, test } from 'bun:test'
import { createHash } from 'node:crypto'
import { copyFileSync, mkdtempSync, readdirSync, readFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { openDatabase } from '@raindown/core'

/**
 * 旧账本夹具是以前的版本真实写出来的依据，一个字节也不能变。用 `openDatabase` 打开就会改文件（换成新的日志模式），
 * 所以测试一律先复制到临时目录再开；直接开了原件的，提交时在这里失败。
 */

const FIXTURES = join(import.meta.dir, 'fixtures')
const DIGESTS: Readonly<Record<string, string>> = {
  'before-chat/ledger.db': '882f528da03db8f3159de9b2347fc0b907c415d789e79a788b629ea6c289769a',
  'before-playbook/ledger.db': 'd61bb3bb625599b5bd170cbd70dc26f157ff990411161523b7d6ebb2254b835f',
  'before-playbook-plain/ledger.db':
    'b311598484d1ba2fa01659f743200161c5473530052b0f47cb81b7b7b2978671',
  'claims-v1/ledger.db': '0131aedc1707098bc3b11691170d08d3c2a3224b2eb1b457f305e7af79e978b7',
  'claims-v2/ledger.db': 'e712843da4d93201a20067567292afe767d8c42a33c3ff8ff3e53406adfff218',
  'flows-v1/ledger.db': '019fdba6f51860a43b594dec54142a35e52e442037aa8febc824164c95f629c2',
  'ledger-v1/empty/ledger.db': '4af8b3ba04137419461bef60722b56f9a63b96da3f3c55771b63452679133afe',
  'ledger-v1/empty/ledger.db-shm':
    'fd4c9fda9cd3f9ae7c962b0ddf37232294d55580e1aa165aa06129b8549389eb',
  'ledger-v1/empty/ledger.db-wal':
    'e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855',
  'ledger-v1/with-tasks/ledger.db':
    '6977041ee6b3371448f262fff01e126d2f632997b72c4a2bd2e55206c4809685',
  'ledger-v1/with-tasks/ledger.db-shm':
    'fd4c9fda9cd3f9ae7c962b0ddf37232294d55580e1aa165aa06129b8549389eb',
  'ledger-v1/with-tasks/ledger.db-wal':
    'e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855',
  'role-named-wake/ledger-v2.db':
    '4e033b1c3eb9daf8d1ce0783906fee6dea7991710d55c632ae658b1c8542eb33',
  'suggestions-v1/ledger.db': '3fd0a0dca6ba8ad7b34d000e19c685f48c9d0be4cbd44836aa826a95e08129d0',
}
const HOW =
  '旧账本夹具变了。多半是测试直接打开了原件：改成先 copyFileSync 到临时目录再开，再用 git 把夹具还原。确实新加了夹具的，在 DIGESTS 里登记它的摘要'

const root = mkdtempSync(join(tmpdir(), 'raindown-fixture-ledgers-'))
afterAll(() => rmSync(root, { recursive: true, force: true }))

function changed(dir: string, digests: Readonly<Record<string, string>>): string[] {
  const now = Object.fromEntries(
    (readdirSync(dir, { recursive: true }) as string[])
      .filter((f) => /\.db(-wal|-shm|-journal)?$/.test(f))
      .map((f) => [
        f,
        createHash('sha256')
          .update(readFileSync(join(dir, f)))
          .digest('hex'),
      ]),
  )
  return [...new Set([...Object.keys(now), ...Object.keys(digests)])]
    .filter((f) => now[f] !== digests[f])
    .sort()
}

test('每一份旧账本夹具都和登记的摘要一样，旁边也没有打开过留下的文件', () => {
  const wrong = changed(FIXTURES, DIGESTS)
  if (wrong.length > 0) throw new Error(`${HOW}：${wrong.join('、')}`)
})

test('反向：直接打开一份就会被发现', async () => {
  copyFileSync(join(FIXTURES, 'claims-v2', 'ledger.db'), join(root, 'ledger.db'))
  const digests = { 'ledger.db': DIGESTS['claims-v2/ledger.db'] as string }
  expect(changed(root, digests)).toEqual([])
  ;(await openDatabase(join(root, 'ledger.db'))).close()
  expect(changed(root, digests)).toContain('ledger.db')
})
