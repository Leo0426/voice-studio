// 导出只在浏览器中完成，使用 ZIP 的 STORE 方式，避免逐个弹出保存窗口。
const encoder = new TextEncoder();
const table = Uint32Array.from({ length: 256 }, (_, i) => {
  for (let n = 0; n < 8; n++) i = (i >>> 1) ^ ((i & 1) ? 0xedb88320 : 0);
  return i;
});

async function checksum(blob, signal) {
  let value = 0xffffffff;
  const stream = blob.stream().getReader();
  try {
    while (true) {
      signal?.throwIfAborted();
      const chunk = await stream.read();
      if (chunk.done) return (value ^ 0xffffffff) >>> 0;
      for (const byte of chunk.value) value = table[(value ^ byte) & 255] ^ (value >>> 8);
    }
  } finally { stream.releaseLock(); }
}

// 不允许文件名引入目录。计入大小写不敏感文件系统和不同 Unicode 规范化形式。
export function archiveName(value, index = 1) {
  const safe = value.normalize('NFC').replace(/[\p{Cc}\p{Cf}\\/:*?"<>|]/gu, '_').trim()
    .replace(/^\.+|[. ]+$/g, '');
  const short = Array.from(safe).slice(0, 55).join('') || '文件 ' + index;
  return /^(con|prn|aux|nul|com\d|lpt\d)(\.|$)/i.test(short) ? '_' + short : short;
}

export function uniqueNames() {
  const used = new Set();
  return (value, suffix = '') => {
    const name = archiveName(value, used.size + 1);
    let next = name + suffix, i = 1;
    while (used.has(next.toLowerCase())) next = name + ' (' + ++i + ')' + suffix;
    used.add(next.toLowerCase());
    return next;
  };
}

export async function createArchive(entries, signal) {
  const files = [], directory = [];
  let offset = 0, count = 0, directorySize = 0;
  const nextName = uniqueNames();
  const stamp = new Date();
  const date = ((stamp.getFullYear() - 1980) << 9) | ((stamp.getMonth() + 1) << 5) | stamp.getDate();
  const time = (stamp.getHours() << 11) | (stamp.getMinutes() << 5) | (stamp.getSeconds() >> 1);
  for await (const { name, data } of entries) {
    signal?.throwIfAborted();
    const suffix = /\.[A-Za-z0-9]{1,8}$/.exec(name)?.[0] || '';
    const filename = encoder.encode(nextName(name.slice(0, name.length - suffix.length), suffix));
    const blob = data instanceof Blob ? data : new Blob([data]);
    const end = offset + 30 + filename.length + blob.size;
    directorySize += 46 + filename.length;
    if (++count >= 65535 || end + directorySize + 22 >= 0xffffffff) throw new Error('导出超过普通 ZIP 的容量，请减少文件数或分批导出。');
    const local = new DataView(new ArrayBuffer(30));
    local.setUint32(0, 0x04034b50, true);
    local.setUint16(4, 20, true);
    local.setUint16(6, 0x800, true);
    local.setUint16(10, time, true);
    local.setUint16(12, date, true);
    local.setUint32(14, await checksum(blob, signal), true);
    local.setUint32(18, blob.size, true);
    local.setUint32(22, blob.size, true);
    local.setUint16(26, filename.length, true);
    const central = new DataView(new ArrayBuffer(46));
    central.setUint32(0, 0x02014b50, true);
    central.setUint16(4, 20, true);
    new Uint8Array(central.buffer).set(new Uint8Array(local.buffer, 4), 6);
    central.setUint32(42, offset, true);
    files.push(local, filename, blob);
    directory.push(central, filename);
    offset = end;
  }
  if (!count) throw new Error('没有可导出的文件。');
  const tail = new DataView(new ArrayBuffer(22));
  tail.setUint32(0, 0x06054b50, true);
  tail.setUint16(8, count, true);
  tail.setUint16(10, count, true);
  tail.setUint32(12, directorySize, true);
  tail.setUint32(16, offset, true);
  signal?.throwIfAborted();
  return new Blob([...files, ...directory, tail], { type: 'application/zip' });
}

export function downloadBlob(blob, name) {
  const link = document.createElement('a');
  link.download = name;
  link.href = URL.createObjectURL(blob);
  document.body.append(link);
  link.click();
  link.remove();
  setTimeout(() => URL.revokeObjectURL(link.href), 30000);
}
