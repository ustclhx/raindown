import { writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { execCommand, fail, ok, raindownPaths, type SecretsOptions } from '@raindown/core'

/**
 * 只在内存里的密钥库：写入走真的 `withWakeSecrets`，只把 sops 换成读写这个 Map，不碰本机的私钥。
 */
export function memoryVault(values = new Map<string, string>()) {
  type Tree = { [key: string]: string | Tree }
  let writes = 0
  const store: SecretsOptions = {
    ageKeyFile: '/nonexistent/age-key',
    sopsBin: 'memory-sops',
    async exec(bin, args, options = {}) {
      if (bin !== 'memory-sops') return execCommand(bin, args, options)
      if (args.includes('encrypt')) {
        values.clear()
        const visit = (node: Tree, prefix: string) => {
          for (const [k, v] of Object.entries(node))
            if (typeof v === 'string') values.set(prefix + k, v)
            else visit(v, `${prefix}${k}/`)
        }
        visit(JSON.parse(options.input as string) as Tree, '')
        return { code: 0, stdout: `sops:\n  writes: ${++writes}\n`, stderr: '' }
      }
      const root: Tree = {}
      for (const [path, value] of values) {
        const parts = path.split('/')
        const leaf = parts.pop() as string
        let node = root
        for (const part of parts) {
          node[part] ??= {}
          node = node[part] as Tree
        }
        node[leaf] = value
      }
      return { code: 0, stdout: JSON.stringify(root), stderr: '' }
    },
  }
  let broken = false
  return {
    values,
    store,
    /** 中枢解不开密钥库：存照样能存，重新加载读不到。 */
    breakLoad() {
      broken = true
    },
    /** 建一个空的库文件：有它才算建立过。 */
    install(home: string) {
      writeFileSync(join(raindownPaths(home).config, 'secrets.sops.yaml'), 'sops: {}\n')
    },
    /** 给真的中枢用：重新加载读的也是这里。 */
    hub: {
      watch: false,
      load: async () => (broken ? fail('failure', 'sops_failed', '解不开') : ok(new Map(values))),
      store,
    },
  }
}
export type MemoryVault = ReturnType<typeof memoryVault>
