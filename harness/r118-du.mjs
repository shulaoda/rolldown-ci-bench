// Disk use of a cargo target dir: bytes by file kind, and for each package under
// `<profile>/build/<pkg>/<hash>` the number of hash dirs and their bytes.
// Usage: node r118-du.mjs <target dir> <workspace members, comma separated> <out.json>
import fs from 'node:fs';
import path from 'node:path';

const [root, membersArg = '', out] = process.argv.slice(2);
const members = new Set(membersArg.split(',').filter(Boolean));
const byKind = {};
const pkgs = {};
let total = 0;
let files = 0;

function kind(name) {
  const ext = path.extname(name).toLowerCase();
  return ['.pdb', '.exe', '.rlib', '.rmeta', '.dll', '.lib', '.o', '.obj', '.d'].includes(ext) ? ext : 'other';
}

function walk(dir, onFile) {
  let entries;
  try {
    entries = fs.readdirSync(dir, { withFileTypes: true });
  } catch {
    return;
  }
  for (const e of entries) {
    const p = path.join(dir, e.name);
    if (e.isDirectory()) walk(p, onFile);
    else if (e.isFile()) {
      let size = 0;
      try {
        size = fs.statSync(p).size;
      } catch {}
      onFile(p, e.name, size);
    }
  }
}

walk(root, (p, name, size) => {
  total += size;
  files++;
  const k = kind(name);
  byKind[k] = (byKind[k] || 0) + size;
  const rel = path.relative(root, p).split(path.sep);
  // debug/build/<pkg>/<hash>/...
  const bi = rel.indexOf('build');
  if (bi >= 0 && rel.length > bi + 3) {
    const pkg = rel[bi + 1];
    const hash = rel[bi + 2];
    const entry = (pkgs[pkg] ||= { bytes: 0, hashes: new Set() });
    entry.bytes += size;
    entry.hashes.add(hash);
  }
});

let wsBytes = 0;
let depBytes = 0;
const ws = [];
for (const [pkg, e] of Object.entries(pkgs)) {
  const isWs = members.has(pkg);
  if (isWs) wsBytes += e.bytes;
  else depBytes += e.bytes;
  if (isWs) ws.push({ pkg, bytes: e.bytes, hashes: e.hashes.size });
}
ws.sort((a, b) => b.bytes - a.bytes);
const gib = (n) => (n / 2 ** 30).toFixed(2);
const result = {
  total,
  files,
  byKind,
  workspaceBytes: wsBytes,
  depBytes,
  workspaceTop: ws.slice(0, 12),
  workspaceMaxHashes: Math.max(0, ...ws.map((w) => w.hashes)),
};
if (out) fs.writeFileSync(out, JSON.stringify(result, null, 2));
const kinds = Object.entries(byKind)
  .sort((a, b) => b[1] - a[1])
  .map(([k, v]) => `${k} ${gib(v)}`)
  .join(', ');
console.log(
  `target ${gib(total)} GiB in ${files} files; workspace crates ${gib(wsBytes)} GiB (max ${result.workspaceMaxHashes} hash dirs per crate), deps ${gib(depBytes)} GiB; by kind: ${kinds}`,
);
console.log(
  'top workspace crates: ' + ws.slice(0, 6).map((w) => `${w.pkg} ${gib(w.bytes)} GiB x${w.hashes}`).join(', '),
);
