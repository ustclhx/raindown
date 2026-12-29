/**
 * 按所选项显示。选项上写 `mark`，同一张表单里要跟着变的地方写类：
 * - `without-push:hidden`：没选中带这个记号的选项时收起；`with-push:hidden` 相反；
 * - 几个条件都成立才收起，叠着写：`with-external:without-task-create:hidden`；有一个成立就收起，并排写。
 *
 * 收起的不占键盘焦点，但照样提交，由路由按所选的那一项取舍。不认识 `:has()` 的浏览器里全部显示。
 * 加一个记号：这里加一行，再到 `theme.css` 末尾加它的两个写法。
 */
export const MARKS = [
  // 数据源怎么来：等推送、去探测、每天只推一次
  'push',
  'probe',
  'daily',
  // 决策的成效目标：写了目标、要填怎样算异常
  'measure',
  'threshold',
  // 角色的能力：能读外部内容、建任务、写外部调研
  'external',
  'task-create',
  'research',
  // 叫醒方式：选了会叫醒的任一种、访问网址、运行命令；带密钥
  'wake',
  'wake-url',
  'wake-command',
  'secret',
  // 规范怎么核：由程序核、由角色核
  'check-fields',
  'check-role',
  // 资源的种类：资料库
  'dataset',
  // 退回文件：只补缺的行（只看同一个 `data-file` 里选的）
  'lines',
  // 新对话选的项目：没有总入口、有但现在不能用
  'no-entry',
  'entry-off',
  // 总入口能派给谁：只派给选中的几个
  'some-bots',
] as const
export type Mark = (typeof MARKS)[number]

export interface Marked {
  /** 选中它时，表单里按所选项显示的字段跟着变，见 `marks.ts`。 */
  mark?: Mark | readonly Mark[] | undefined
}

export const markAttribute = (mark: Marked['mark']) =>
  mark === undefined ? {} : { 'data-mark': typeof mark === 'string' ? mark : mark.join(' ') }
