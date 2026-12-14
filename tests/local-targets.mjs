// 本地诊断目标配置加载：真实地址与测试账号只放在 tests/local/targets.local.json，
// 该文件已 gitignore；模板入库当说明。诊断脚本不应把内网地址写进源码。
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const LOCAL = path.join(__dirname, 'local', 'targets.local.json');
const EXAMPLE = path.join(__dirname, 'local', 'targets.example.json');

export function loadTargets() {
  if (!fs.existsSync(LOCAL)) {
    throw new Error(
      '缺少本地诊断目标配置：' + LOCAL + '\n' +
      '  复制模板后填入真实地址：copy "' + EXAMPLE + '" "' + LOCAL + '"\n' +
      '  该文件已在 .gitignore 中，不要提交。'
    );
  }
  let raw;
  try {
    raw = JSON.parse(fs.readFileSync(LOCAL, 'utf8'));
  } catch (e) {
    // 手工编辑的 JSON 常见尾逗号/注释：报错必须带文件路径，否则无法定位
    throw new Error('本地诊断目标配置解析失败（' + LOCAL + '）：' + e.message + '\n  提示：JSON 不允许注释与尾逗号');
  }
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
    throw new Error('本地诊断目标配置顶层必须是对象（' + LOCAL + '）');
  }
  const need = { multisite: ['oa', 'infor', 's6200', 's630'], stress: ['target', 'username', 'password'] };
  for (const [sec, keys] of Object.entries(need)) {
    const block = raw[sec];
    if (!block || typeof block !== 'object' || Array.isArray(block)) throw new Error('缺少配置段: ' + sec + '（' + LOCAL + '）');
    for (const k of keys) {
      if (typeof block[k] !== 'string' || !block[k]) throw new Error('缺少配置项: ' + sec + '.' + k + '（' + LOCAL + '）');
    }
  }
  if (typeof raw.oa8 !== 'string' || !raw.oa8) throw new Error('缺少配置项: oa8（' + LOCAL + '）');
  return raw;
}
