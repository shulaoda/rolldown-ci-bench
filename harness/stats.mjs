export function median(values) {
  const s = [...values].sort((a, b) => a - b);
  const mid = s.length >> 1;
  return s.length % 2 ? s[mid] : (s[mid - 1] + s[mid]) / 2;
}

function mulberry32(seed) {
  return () => {
    seed = (seed + 0x6d2b79f5) | 0;
    let t = Math.imul(seed ^ (seed >>> 15), 1 | seed);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

// 95% bootstrap interval of median(ratios) - 1, resampling rounds, with a fixed seed so reports repeat.
function bootstrapCi(ratios, iterations = 4000) {
  const random = mulberry32(1);
  const out = [];
  for (let i = 0; i < iterations; i++) out.push(median(ratios.map(() => ratios[Math.floor(random() * ratios.length)])) - 1);
  out.sort((x, y) => x - y);
  return [out[Math.floor(iterations * 0.025)], out[Math.ceil(iterations * 0.975) - 1]];
}

// Exact two-sided Wilcoxon signed-rank p of the differences d (zeros dropped, ties get mid ranks):
// the chance that random signs give a rank sum at least as far from the middle.
export function wilcoxonP(d) {
  const x = d.filter((v) => v !== 0);
  const n = x.length;
  if (n === 0) return 1;
  const order = x.map((_, i) => i).sort((i, j) => Math.abs(x[i]) - Math.abs(x[j]));
  const rank2 = new Array(n); // twice the mid rank, so it is an integer
  for (let i = 0; i < n; ) {
    let j = i;
    while (j + 1 < n && Math.abs(x[order[j + 1]]) === Math.abs(x[order[i]])) j++;
    for (let k = i; k <= j; k++) rank2[order[k]] = i + j + 2;
    i = j + 1;
  }
  const total = rank2.reduce((s, r) => s + r, 0);
  const dist = new Float64Array(total + 1); // chance of each sum of the positive ranks
  dist[0] = 1;
  for (const r of rank2) {
    for (let s = total; s >= r; s--) dist[s] = (dist[s] + dist[s - r]) / 2;
    for (let s = r - 1; s >= 0; s--) dist[s] /= 2;
  }
  const dev = Math.abs(x.reduce((s, v, i) => s + (v > 0 ? rank2[i] : 0), 0) - total / 2);
  let p = 0;
  for (let s = 0; s <= total; s++) if (Math.abs(s - total / 2) >= dev - 1e-9) p += dist[s];
  return Math.min(1, p);
}

// One ratio per round (variant / baseline): change = median ratio minus 1, its 95% bootstrap
// interval over rounds, and the Wilcoxon signed-rank p of the log ratios.
export function compareRatios(ratios) {
  if (ratios.length < 2) return null;
  const [lo, hi] = bootstrapCi(ratios);
  return { n: ratios.length, change: median(ratios) - 1, lo, hi, p: wilcoxonP(ratios.map(Math.log)) };
}

// Benjamini-Hochberg adjusted p values (q values), in input order. q <= 0.05 keeps the expected
// share of false finds among the starred tests at 5% or less.
export function bhAdjust(ps) {
  const order = ps.map((_, i) => i).sort((i, j) => ps[i] - ps[j]);
  const q = new Array(ps.length);
  let min = 1;
  for (let k = order.length - 1; k >= 0; k--) {
    min = Math.min(min, (ps[order[k]] * ps.length) / (k + 1));
    q[order[k]] = min;
  }
  return q;
}
