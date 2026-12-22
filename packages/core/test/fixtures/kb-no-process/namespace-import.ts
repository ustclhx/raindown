// 故意违规的夹具：命名空间导入后调用。
import * as g from '../../../src/git.ts'

export const head = () => g.headState('.')
