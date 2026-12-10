// 原子写：写临时文件 → fsync → close → rename。目标平台 Windows。
// rename 只保证目录项原子；数据必须先 fsync 落盘，否则断电/硬重启后可能留下
// 「大小正确、内容全零」的文件（本机 2026-11-09 的 Ollama 升级就是这么坏的）。
// 临时文件名带 pid + 随机段：CLI 与 Native Host 会并发写同一个 vault.enc，
// 固定名字会让两个进程互相截断同一个临时文件。
// 失败时清理临时文件并上抛，目标文件保持原样。
import fs from 'node:fs';
import { randomBytes } from 'node:crypto';

function tmpPathFor(filePath) {
  return `${filePath}.${process.pid}.${randomBytes(6).toString('hex')}.tmp`;
}

export function writeFileAtomicSync(filePath, data, { fsImpl = fs, mode, beforeRename } = {}) {
  const tmp = tmpPathFor(filePath);
  const fd = fsImpl.openSync(tmp, 'w', mode);
  let closed = false;
  try {
    fsImpl.writeFileSync(fd, data);
    fsImpl.fsyncSync(fd);
    fsImpl.closeSync(fd);
    closed = true;
    // rename 之前对临时文件收紧 ACL：创建即生效，不留「已改名未收紧」的窗口
    if (beforeRename) beforeRename(tmp);
    fsImpl.renameSync(tmp, filePath);
  } catch (e) {
    // 失败必须清理临时文件（内容是完整密文/配置），且不得误删已改名的目标文件
    if (!closed) {
      try { fsImpl.closeSync(fd); } catch { /* 忽略清理失败 */ }
    }
    try { fsImpl.unlinkSync(tmp); } catch { /* 忽略清理失败 */ }
    throw e;
  }
}
