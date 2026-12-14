// 批B 守卫：配置值必须全链路校验（#25/#33）。
// env 与 server.json 的值要和 iv config set 走同一套类型/枚举/范围校验，
// 非法值回退默认并给出提示，不得静默放行（NaN 会关掉自动上锁、负数会打坏日志轮转）。
// config.js 在 import 时读 env，故用子进程注入环境。
import assert from 'node:assert';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath, pathToFileURL } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(__dirname, '..');

let pass = 0;
const ok = (n) => { console.log('  ✓', n); pass++; };

// 子进程一律隔离真实 config/server.json（除非用例显式指定），避免读到部署配置
const ABSENT_CFG = path.join(os.tmpdir(), `pv-cfgval-absent-${process.pid}.json`);
function runChild(env, body) {
  return spawnSync(process.execPath, ['--input-type=module', '-e', body], {
    encoding: 'utf8',
    timeout: 60000,
    env: { ...process.env, IV_CONFIG_PATH: ABSENT_CFG, ...env },
  });
}
const CONFIG_HREF = pathToFileURL(path.join(ROOT, 'src', 'config.js')).href;
const STORE_HREF = pathToFileURL(path.join(ROOT, 'src', 'config-store.js')).href;

// ── #33 config.js：parseInt 吞 7abc/15.9/负数，LOG_LEVEL 未校验 ──
{
  const r = runChild({
    IV_LOG_MAX_FILES: '-5',
    IV_CLIPBOARD_CLEAR_MS: '7abc',
    IV_LOG_LEVEL: 'verbose',
  }, `
    const C = await import(${JSON.stringify(CONFIG_HREF)});
    console.log(JSON.stringify({
      maxFiles: C.LOG_MAX_FILES, clearMs: C.CLIPBOARD_CLEAR_MS, level: C.LOG_LEVEL,
    }));
  `);
  assert.strictEqual(r.status, 0, r.stderr);
  const v = JSON.parse(r.stdout.trim().split('\n').pop());
  assert.strictEqual(v.maxFiles, 30, '负数 logMaxFiles 应回退默认 30');
  assert.strictEqual(v.clearMs, 15000, '7abc 应回退默认 15000');
  assert.strictEqual(v.level, 'info', '未知 logLevel 应回退 info');
  assert.ok(/IV_LOG_MAX_FILES/.test(r.stderr), '回退必须给出 stderr 提示');
  ok('config.js 非法 env 回退默认并提示');
}
{
  const r = runChild({ IV_CLIPBOARD_CLEAR_MS: '15.9' }, `
    const C = await import(${JSON.stringify(CONFIG_HREF)});
    console.log(JSON.stringify({ clearMs: C.CLIPBOARD_CLEAR_MS }));
  `);
  assert.strictEqual(r.status, 0, r.stderr);
  assert.strictEqual(JSON.parse(r.stdout.trim()).clearMs, 15000, '小数不得被 parseInt 截断接受');
  ok('config.js 小数 env 拒绝');
}

// ── #25 config-store：env 整数绕过 min/max ──
{
  const r = runChild({ IV_AUTO_LOCK_MINUTES: '9999' }, `
    const S = await import(${JSON.stringify(STORE_HREF)});
    const row = S.listConfig().find((x) => x.key === 'autoLockMinutes');
    console.log(JSON.stringify(row));
  `);
  assert.strictEqual(r.status, 0, r.stderr);
  const row = JSON.parse(r.stdout.trim().split('\n').pop());
  assert.strictEqual(row.value, 5, '超出 max=240 的 env 值必须回退（默认 5）');
  assert.ok(row.note && /非法|忽略/.test(row.note), '回退必须带提示 note');
  ok('config-store env 越界回退并提示');
}

// ── #25 config-store：server.json 文件值从未校验（NaN 静默禁用自动上锁）──
{
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'pv-cfgval-'));
  const cfgPath = path.join(dir, 'server.json');
  fs.writeFileSync(cfgPath, JSON.stringify({
    autoLockMinutes: 'abc',
    logLevel: 'bogus',
    logMaxFiles: -3,
  }));
  const r = runChild({ IV_CONFIG_PATH: cfgPath }, `
    const S = await import(${JSON.stringify(STORE_HREF)});
    console.log(JSON.stringify(S.listConfig()));
  `);
  assert.strictEqual(r.status, 0, r.stderr);
  const rows = JSON.parse(r.stdout.trim().split('\n').pop());
  const by = Object.fromEntries(rows.map((x) => [x.key, x]));
  assert.strictEqual(by.autoLockMinutes.value, 5, '文件值 abc 不得变成 NaN');
  assert.strictEqual(by.logLevel.value, 'info', '文件未知 logLevel 应回退 info');
  assert.strictEqual(by.logMaxFiles.value, 30, '文件负数 logMaxFiles 应回退 30');
  for (const k of ['autoLockMinutes', 'logLevel', 'logMaxFiles']) {
    assert.ok(by[k].note && /非法|忽略/.test(by[k].note), `${k} 回退必须带提示 note`);
  }
  ok('config-store 文件非法值回退并提示');
}

console.log(`\n配置校验测试 ${pass} 项通过 ✅`);