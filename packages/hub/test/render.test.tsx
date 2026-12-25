import { expect, test } from 'bun:test'
import { page, textareaValue } from '../src/ui/render.ts'

test('整页：带 doctype，动态文字转义，不带 React 的标记', () => {
  const name = `<img src=x onerror="a('b')"> & 甲`
  expect(
    page(
      <p title={name}>
        名字：{name}（{3} 个）
      </p>,
    ),
  ).toBe(
    '<!doctype html><p title="&lt;img src=x onerror=&quot;a(&#x27;b&#x27;)&quot;&gt; &amp; 甲">' +
      '名字：&lt;img src=x onerror=&quot;a(&#x27;b&#x27;)&quot;&gt; &amp; 甲（3 个）</p>',
  )
})

test('多行输入框回填：浏览器会吃掉第一个换行，开头的空行要多补一个', () => {
  const shown = (text: string) =>
    /<textarea>([\s\S]*)<\/textarea>/.exec(
      page(<textarea defaultValue={textareaValue(text)} />),
    )?.[1]
  expect(shown('甲\r\n乙')).toBe('甲\r\n乙')
  // 表单交回来的换行是 \r\n。
  for (const text of ['\n甲', '\r\n甲', '\r甲']) expect(shown(text)).toBe('\n\n甲')
})
