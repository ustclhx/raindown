// 故意违规的夹具：动态导入 child_process。
// biome-ignore lint/style/useNodejsImportProtocol: 故意用不带 node: 的模块名，检查也要抓到
export const run = async () => (await import('child_process')).spawnSync('ls')
