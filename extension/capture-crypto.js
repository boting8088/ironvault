// 待存凭据的会话密钥加解密——background.js 与 popup.js 共用的唯一实现。
// AES-GCM 256；会话密钥以 raw base64 存 chrome.storage.session（读写在调用方），
// 密文形如 { iv, ct }，均为 base64 字符串。纯 WebCrypto，不依赖 chrome API。

function bytesToB64(bytes) {
  return btoa(String.fromCharCode(...bytes));
}

function b64ToBytes(b64) {
  return Uint8Array.from(atob(b64), (c) => c.charCodeAt(0));
}

async function importKey(keyRaw, usage) {
  return crypto.subtle.importKey('raw', b64ToBytes(keyRaw), { name: 'AES-GCM' }, false, [usage]);
}

// 生成新会话密钥，返回 raw base64
export async function genSessionKeyRaw() {
  const key = await crypto.subtle.generateKey({ name: 'AES-GCM', length: 256 }, true, ['encrypt', 'decrypt']);
  return bytesToB64(new Uint8Array(await crypto.subtle.exportKey('raw', key)));
}

export async function encryptWithKeyRaw(plain, keyRaw) {
  const key = await importKey(keyRaw, 'encrypt');
  const iv = crypto.getRandomValues(new Uint8Array(12));
  const data = new TextEncoder().encode(plain);
  const ct = new Uint8Array(await crypto.subtle.encrypt({ name: 'AES-GCM', iv }, key, data));
  return { iv: bytesToB64(iv), ct: bytesToB64(ct) };
}

export async function decryptWithKeyRaw(enc, keyRaw) {
  if (!enc || !enc.iv || !enc.ct) throw new Error('无效密文');
  if (!keyRaw) throw new Error('会话密钥不存在');
  const key = await importKey(keyRaw, 'decrypt');
  const plain = await crypto.subtle.decrypt(
    { name: 'AES-GCM', iv: b64ToBytes(enc.iv) },
    key,
    b64ToBytes(enc.ct)
  );
  return new TextDecoder().decode(plain);
}
