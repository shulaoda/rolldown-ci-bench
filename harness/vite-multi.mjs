// vite-multi.mjs <n>: n back-to-back Vite builds in one process, prints the time of each.
import path from 'node:path';
import { pathToFileURL } from 'node:url';

const { build } = await import(pathToFileURL(path.resolve('node_modules/vite/dist/node/index.js')).href);
const times = [];
for (let i = 0; i < Number(process.argv[2]); i++) {
  const start = performance.now();
  await build({ logLevel: 'silent' });
  times.push(performance.now() - start);
}
console.log(`TIMES ${times.map((t) => t.toFixed(0)).join(' ')}`);
