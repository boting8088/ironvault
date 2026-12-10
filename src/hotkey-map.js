// 全局热键映射：config/hotkeys.txt（AHK 组合<TAB>条目 ID）。
// 明文映射只存 ID，不存标题/密码；AHK 启动时读取，iv 修改后重启本库 AHK 实例。
import fs from 'node:fs';
import path from 'node:path';
import { HOTKEY_MAP_PATH } from './config.js';
import { writeFileAtomicSync } from './atomic-write.js';
import { enforceFileAcl } from './win-acl.js';
import { formatAhkHotkey } from './hotkeys.js';

const MOD_ORDER = ['^', '!', '+', '#'];
const MOD_NAMES = { ctrl: '^', control: '^', alt: '!', shift: '+', win: '#', windows: '#' };
const KEY_NAMES = /^(F\d{1,2}|Numpad\w+|LButton|RButton|MButton|XButton1|XButton2|WheelUp|WheelDown|WheelLeft|WheelRight)$/i;

function badCombo(msg) {
  const e = new Error(msg);
  e.code = 'BAD_HOTKEY';
  return e;
}

function normalizeKey(key) {
  const k = String(key || '').trim();
  if (!k) throw badCombo('热键组合缺少按键');
  if (/^\{.*\}$/.test(k)) return k;
  if (/^[a-z0-9]$/i.test(k)) return k.toLowerCase();
  if (KEY_NAMES.test(k)) return k;
  return '{' + k + '}';
}

function canonicalMods(mods) {
  const seen = new Set();
  const parts = [];
  for (const m of mods) {
    if (seen.has(m.sym)) throw badCombo('热键修饰键重复: ' + m.sym);
    seen.add(m.sym);
  }
  for (const sym of MOD_ORDER) {
    const m = mods.find((x) => x.sym === sym);
    if (m) parts.push((m.side || '') + sym);
  }
  return parts.join('');
}

// 接受 `Ctrl+Alt+G` 与 `^!g`，统一为 AHK 写法；至少一个修饰键。
export function normalizeCombo(input) {
  const raw = String(input || '').trim();
  if (!raw) throw badCombo('热键组合不能为空');
  if (/[\^!#]/.test(raw) || /^[+<>]/.test(raw)) {
    const m = raw.match(/^((?:[<>]?[\^!+#])+)(.+)$/);
    if (!m) throw badCombo('无法解析 AHK 热键组合: ' + raw);
    const mods = [];
    const re = /([<>]?)([\^!+#])/g;
    let mm;
    while ((mm = re.exec(m[1]))) mods.push({ side: mm[1], sym: mm[2] });
    if (!mods.length) throw badCombo('热键组合至少需要一个修饰键');
    const key = normalizeKey(m[2]);
    if (/\s/.test(key)) throw badCombo('热键按键不能含空白');
    return canonicalMods(mods) + key;
  }
  const tokens = raw.split('+').map((s) => s.trim()).filter(Boolean);
  if (tokens.length < 2) throw badCombo('热键组合至少需要一个修饰键');
  const keyToken = tokens[tokens.length - 1];
  const mods = [];
  for (const t of tokens.slice(0, -1)) {
    const sym = MOD_NAMES[t.toLowerCase()];
    if (!sym) throw badCombo('未知修饰键: ' + t);
    mods.push({ side: '', sym });
  }
  return canonicalMods(mods) + normalizeKey(keyToken);
}

export function comboHuman(combo) {
  return formatAhkHotkey(combo);
}

export function readMap() {
  if (!fs.existsSync(HOTKEY_MAP_PATH)) return [];
  const text = fs.readFileSync(HOTKEY_MAP_PATH, 'utf8').replace(/^\uFEFF/, '');
  const rows = [];
  for (const line of text.split(/\r?\n/)) {
    const t = line.trim();
    if (!t || t.startsWith('#') || t.startsWith(';')) continue;
    const parts = t.split('\t');
    if (parts.length < 2) continue;
    try {
      const combo = normalizeCombo(parts[0]);
      const entryId = parts[1].trim();
      if (entryId) rows.push({ combo, entryId });
    } catch {
      // 损坏行跳过，避免整个映射不可读；prune/list 会暴露剩余有效行。
    }
  }
  return rows;
}

export function writeMap(rows) {
  const seen = new Set();
  const lines = ['# IronVault hotkey map: AHK combo<TAB>entry ID'];
  for (const r of rows) {
    const combo = normalizeCombo(r.combo);
    const entryId = String(r.entryId || '').trim();
    if (!entryId) throw badCombo('映射缺少条目 ID');
    if (seen.has(combo)) throw badCombo('映射组合重复: ' + combo);
    seen.add(combo);
    lines.push(combo + '\t' + entryId);
  }
  fs.mkdirSync(path.dirname(HOTKEY_MAP_PATH), { recursive: true });
  writeFileAtomicSync(HOTKEY_MAP_PATH, lines.join('\n') + '\n', 'utf8');
  enforceFileAcl(HOTKEY_MAP_PATH);
}

export function assignDefaultCombo(title, occupied) {
  const used = occupied instanceof Set ? occupied : new Set(occupied || []);
  const m = String(title || '').match(/[A-Za-z0-9]/);
  if (m) {
    const c = '^!' + m[0].toLowerCase();
    if (!used.has(c)) return c;
  }
  for (const ch of '1234567890abcdefghijklmnopqrstuvwxyz') {
    const c = '^!' + ch;
    if (!used.has(c)) return c;
  }
  return null;
}

export function upsert(entryId, combo) {
  const c = normalizeCombo(combo);
  const rows = readMap();
  const conflict = rows.find((r) => r.combo === c && r.entryId !== entryId);
  if (conflict) {
    const e = new Error('热键组合已被其他条目占用: ' + c);
    e.code = 'HOTKEY_CONFLICT';
    throw e;
  }
  const next = rows.filter((r) => r.entryId !== entryId);
  next.push({ combo: c, entryId });
  writeMap(next);
  return next;
}

export function removeByEntry(entryId) {
  const rows = readMap();
  const removed = rows.filter((r) => r.entryId === entryId);
  if (removed.length) writeMap(rows.filter((r) => r.entryId !== entryId));
  return removed;
}

export function removeByCombo(combo) {
  const c = normalizeCombo(combo);
  const rows = readMap();
  const removed = rows.filter((r) => r.combo === c);
  if (removed.length) writeMap(rows.filter((r) => r.combo !== c));
  return removed;
}

export function prune(validIds) {
  const valid = validIds instanceof Set ? validIds : new Set(validIds || []);
  const rows = readMap();
  const removed = rows.filter((r) => !valid.has(r.entryId));
  if (removed.length) writeMap(rows.filter((r) => valid.has(r.entryId)));
  return removed;
}
