// 故意违规的夹具：经转导出调用 git()。
import { readGit } from './reexport-helper.ts'

export const status = () => readGit('.', ['status'])
