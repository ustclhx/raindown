// 故意违规的夹具：经整体转导出调用 gitCommit。
import { gitCommit, raindownAuthor } from './star-reexport.ts'

export const save = () => gitCommit('.', { message: 'x', author: raindownAuthor('x') })
