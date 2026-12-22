import { expect, test } from 'bun:test'
import { join, relative } from 'node:path'
import ts from 'typescript'

// 用签名声明定位知识读取，覆盖改名、命名空间、跨包转导出与函数别名。
// 本地库仍允许省略身份；各包生产调用必须显式选择，不能靠这个缺省。
test('知识读取显式传身份，换名字或转导出也要检查', () => {
  const root = join(import.meta.dir, '../..')
  const api = join(root, 'core/src/search/index-db.ts')
  const files = ts.sys.readDirectory(root, ['.ts', '.tsx'], ['**/node_modules/**'], ['*/src/**/*'])
  const fixture = join(root, 'hub/src/__reader_example.ts')
  const bridge = join(root, 'hub/src/__reader_bridge.ts')
  const samples = new Map([
    [bridge, "export { getEntry as read } from '@raindown/core'"],
    [
      fixture,
      `
 import {read as fetchEntry} from './__reader_bridge.ts'
 import * as kb from '@raindown/core'
 const get=kb.getEntry
 const wrapper=(id:string)=>fetchEntry('home',id)
 kb.queryIndex('home',[])
 get('home','id',undefined)
 fetchEntry(...args)
 get('home','id',{kind:'local'})
 `,
    ],
  ])
  const opts: ts.CompilerOptions = {
    target: ts.ScriptTarget.ESNext,
    module: ts.ModuleKind.ESNext,
    moduleResolution: ts.ModuleResolutionKind.Bundler,
    types: [],
    noLib: true,
    baseUrl: root,
    paths: { '@raindown/core': ['core/src/index.ts'] },
  }
  const host = ts.createCompilerHost(opts)
  const read = host.readFile,
    exists = host.fileExists
  host.readFile = (f) => samples.get(f) ?? read(f)
  host.fileExists = (f) => samples.has(f) || exists(f)
  const program = ts.createProgram([...files, ...samples.keys()], opts, host)
  const checker = program.getTypeChecker()
  const problems: string[] = []
  let calls = 0,
    examples = 0
  for (const name of [...files, fixture]) {
    const source = program.getSourceFile(name)
    if (!source) throw Error(name)
    const location = (n: ts.Node) => source.getLineAndCharacterOfPosition(n.getStart()).line + 1
    function visit(n: ts.Node) {
      if (ts.isCallExpression(n)) {
        const d = checker.getResolvedSignature(n)?.declaration
        if (
          d &&
          ts.isFunctionDeclaration(d) &&
          d.getSourceFile().fileName === api &&
          ['getEntry', 'queryIndex', 'searchIndex'].includes(d.name?.text ?? '')
        ) {
          if (name !== fixture) calls++
          const third = n.arguments[2]
          if (
            !third ||
            n.arguments.some(ts.isSpreadElement) ||
            third.getText() === 'undefined' ||
            third.kind === ts.SyntaxKind.NullKeyword
          ) {
            if (name === fixture) examples++
            else
              problems.push(
                `${relative(root, name)}:${location(n)} 请把当前 KbReader 直接写在第三个参数，派工和角色用认证所得的身份，本机其他调用用 LOCAL_READER`,
              )
          }
        }
      }
      ts.forEachChild(n, visit)
    }
    visit(source)
    if (
      !['core/src/write/api.ts', 'core/src/write/commit.ts'].includes(relative(root, name)) &&
      /['"][^'"]*owner-change-capability(?:\.ts)?['"]/.test(source.text)
    )
      problems.push(`${name} 资源换项目请走 transferResource`)
  }
  expect(examples).toBe(4)
  expect(calls).toBeGreaterThanOrEqual(6)
  expect(problems).toEqual([])
}, 30000)
