# 搬入的组件

`src/components` 里每个文件一行，检查在 `test/checks.test.ts`。

来源：[shadcn/ui](https://github.com/shadcn-ui/ui)，MIT 许可（全文在最后），提交 `3f0c4acdb926c227e3d39f500802815f8de261c3`（2026-12-24），目录 `apps/v4/registry/bases/base/ui/`，外观参考 `apps/v4/registry/styles/style-nova.css`。手工移植，不运行它的命令行工具。

所有文件都改了这些：外观换成 `src/styles/theme.css` 的取值，不用任意值；去掉进出场动画和用不到的变体；按“一个组件一次写完”合并零碎的子组件，属性写明类型和用途；触屏不小于 44 像素。

| 文件 | 来源 | 另外改了什么 |
|---|---|---|
| `alert-dialog.tsx` | `alert-dialog.tsx` | 合成一个组件，里面就是要提交的表单，可带一段要填的话；用 Base UI 的 Viewport 居中，内容长时能滚动；另有一份原地展开的，服务端先出它 |
| `alert.tsx` | `alert.tsx` | 四种：说明、等你、做成了、出错；自带图标；只有出错时让读屏马上念 |
| `badge.tsx` | `badge.tsx` | 颜色只表示状态；加了数量；不能点 |
| `button.tsx` | `button.tsx` | 四种外观、两档高度、纯图标必须写名字；默认提交表单；加了样子是按钮的链接 |
| `card.tsx` | `card.tsx` | 标题行合成一个组件，标题级别可选 |
| `checkbox.tsx` | 自己写的 | 原生元素，不用脚本 |
| `disclosure.tsx` | 自己写的 | 原生 `details`，不用脚本 |
| `field.tsx` | `field.tsx` | 标签、说明、错误、字数上限合成一个组件，自动和控件连上 |
| `input.tsx` | `input.tsx` | 从 `Field` 取 id、说明和出错；触屏上字号 16 |
| `label.tsx` | `label.tsx` | 必须写对应的控件 |
| `provider.tsx` | 自己写的 | 让 Base UI 不输出行内样式表 |
| `radio-group.tsx` | 自己写的 | 原生元素，不用脚本 |
| `segmented.tsx` | 自己写的 | 一组链接，不用脚本 |
| `select.tsx` | `select.tsx` | 服务端先出原生下拉，始终由它提交和校验；Base UI 的只管显示和选择，选项从原生的读；加了 `dependsOn`，选项跟着同表单里另一个下拉变；浮层在按钮下方，不对齐到选中项 |
| `table.tsx` | `table.tsx` | 外框能用键盘滚动，必须写这张表是什么；数字列靠右 |
| `textarea.tsx` | `textarea.tsx` | 从 `Field` 取 id、说明、出错和字数上限 |

## 许可

> MIT License
>
> Copyright (c) 2023 shadcn
>
> Permission is hereby granted, free of charge, to any person obtaining a copy
> of this software and associated documentation files (the "Software"), to deal
> in the Software without restriction, including without limitation the rights
> to use, copy, modify, merge, publish, distribute, sublicense, and/or sell
> copies of the Software, and to permit persons to whom the Software is
> furnished to do so, subject to the following conditions:
>
> The above copyright notice and this permission notice shall be included in all
> copies or substantial portions of the Software.
>
> THE SOFTWARE IS PROVIDED "AS IS", WITHOUT WARRANTY OF ANY KIND, EXPRESS OR
> IMPLIED, INCLUDING BUT NOT LIMITED TO THE WARRANTIES OF MERCHANTABILITY,
> FITNESS FOR A PARTICULAR PURPOSE AND NONINFRINGEMENT. IN NO EVENT SHALL THE
> AUTHORS OR COPYRIGHT HOLDERS BE LIABLE FOR ANY CLAIM, DAMAGES OR OTHER
> LIABILITY, WHETHER IN AN ACTION OF CONTRACT, TORT OR OTHERWISE, ARISING FROM,
> OUT OF OR IN CONNECTION WITH THE SOFTWARE OR THE USE OR OTHER DEALINGS IN THE
> SOFTWARE.
