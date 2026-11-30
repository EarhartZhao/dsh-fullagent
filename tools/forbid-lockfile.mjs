import { run, arg, isDir, join, isFile, pass, unknown } from './lib/check.mjs'

// 已注册但默认未挂到任何节点：lockfile 变更不一定有害（正常加依赖也会改），
// 必须配审批通道才有意义。没有 approval 标记时返回 2，不假装通过。
run((argv) => {
  const dir = arg(argv, 0, '{dir}')
  if (!isDir(dir)) return unknown(`目录不存在: ${dir}`)
  if (isFile(join(dir, '.dsh', 'lockfile-approved'))) return pass('lockfile 改动已获批准')
  return unknown('lockfile 有改动但未接审批通道，无法判定是否获准')
})
