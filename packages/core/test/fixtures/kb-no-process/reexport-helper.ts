// 故意违规的夹具：把 git() 换个名字转导出，供 reexport-user.ts 使用。
export { git as readGit } from '../../../src/git.ts'
