// Packs the GPS page's findings into a link fragment the Claude page can read.
// Claude pages receive only a plain "#name" (letters, digits, hyphens), so the
// JSON is deflated and written in lowercase base32: "w1" + data (or "w0" + data uncompressed).
const A = 'abcdefghijklmnopqrstuvwxyz234567';

function b32(bytes) {
  let out = '', bits = 0, val = 0;
  for (const b of bytes) {
    val = (val << 8) | b; bits += 8;
    while (bits >= 5) { out += A[(val >>> (bits - 5)) & 31]; bits -= 5; }
  }
  if (bits) out += A[(val << (5 - bits)) & 31];
  return out;
}
function unb32(s) {
  const out = []; let bits = 0, val = 0;
  for (const c of s) {
    const i = A.indexOf(c); if (i < 0) throw new Error('bad code');
    val = ((val << 5) | i) & 0xffff; bits += 5;
    if (bits >= 8) { out.push((val >>> (bits - 8)) & 255); bits -= 8; }
  }
  return new Uint8Array(out);
}
const pipe = async (bytes, stream) => new Uint8Array(await new Response(new Blob([bytes]).stream().pipeThrough(stream)).arrayBuffer());

export async function encode(obj) {
  const raw = new TextEncoder().encode(JSON.stringify(obj));
  if (typeof CompressionStream === 'function') return 'w1' + b32(await pipe(raw, new CompressionStream('deflate-raw')));
  return 'w0' + b32(raw);
}
export async function decode(code) {
  const m = /^w([01])([a-z2-7]+)$/.exec(code || '');
  if (!m) return null;
  let bytes = unb32(m[2]);
  if (m[1] === '1') bytes = await pipe(bytes, new DecompressionStream('deflate-raw'));
  return JSON.parse(new TextDecoder().decode(bytes));
}
