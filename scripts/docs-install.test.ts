import { expect, test } from 'bun:test'
import { readFileSync } from 'node:fs'

test('安装说明的命令能原样粘贴：没有 # 说明，没有要自己替换的占位', () => {
  const text = readFileSync(new URL('../docs/install.md', import.meta.url), 'utf8')
  // 列表里的代码块有缩进，也要查到。
  const blocks = [...text.matchAll(/^ *```sh\n([\s\S]*?)^ *```/gm)].map((m) => m[1] ?? '')
  expect(blocks.length).toBeGreaterThan(10)
  for (const block of blocks) {
    expect(block, '默认交互式 zsh 不识别 # 注释，请把说明移到代码块外').not.toMatch(
      /(^|[ \t])#([ \t]|$)/m,
    )
    expect(
      block,
      '尖括号会被终端当成重定向，路径占位照抄会报错：请改成能直接运行的写法',
    ).not.toMatch(/<[^<>\n]+>|\/绝对路径|\/新位置/)
  }
})
