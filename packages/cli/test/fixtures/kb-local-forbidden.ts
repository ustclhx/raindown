import { readFileSync } from 'node:fs'
import { plugin } from 'bun'

/**
 * 角色会话测试的预加载替身（add-role-claims 8.4）：把会话进程里打开本地知识库的函数换成"一调用就失败"，
 * 并在 `KB_LOCAL_MARK` 指向的文件里记一笔。只在测试启动的子进程里用 `bun --preload` 加载。
 */
const FUNCTIONS = ['syncIndex', 'searchIndex', 'queryIndex', 'getEntry'] as const

plugin({
  name: 'kb-local-forbidden',
  setup(build) {
    build.onLoad({ filter: /[\\/]search[\\/]index-db\.ts$/ }, (args) => {
      let source = readFileSync(args.path, 'utf8')
      for (const name of FUNCTIONS) {
        const exported = `export async function ${name}(`
        if (!source.includes(exported)) throw new Error(`替身找不到要替换的函数 ${name}`)
        source = source.replace(exported, `async function real_${name}(`)
      }
      const stubs = FUNCTIONS.map(
        (name) =>
          `export async function ${name}(): Promise<never> {\n` +
          `  appendFileSync(process.env.KB_LOCAL_MARK ?? '/dev/null', '${name}\\n')\n` +
          `  throw new Error('角色会话不应打开本地知识库：${name}')\n}\n` +
          `void real_${name}\n`,
      )
      return {
        contents: `import { appendFileSync } from 'node:fs'\n${source}\n${stubs.join('')}`,
        loader: 'ts',
      }
    })
  },
})
