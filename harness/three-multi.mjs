// three-multi.mjs <copies> <builds>: back-to-back API builds of N copies of three.js in one process
// (run in work/three-multi), prints the time of each.
import fs from 'node:fs';
import path from 'node:path';

import { rolldown } from 'rolldown';

const [copies, builds] = process.argv.slice(2).map(Number);
const entry = path.resolve(`entry${copies}.js`);
fs.writeFileSync(entry, Array.from({ length: copies }, (_, i) => `import * as t${i} from './copy${i + 1}/Three.js'; export { t${i} }`).join('\n'));
const times = [];
for (let i = 0; i < builds; i++) {
  const start = performance.now();
  const bundle = await rolldown({ input: entry, logLevel: 'silent' });
  await bundle.generate();
  await bundle.close();
  times.push(performance.now() - start);
}
console.log(`TIMES ${times.map((t) => t.toFixed(0)).join(' ')}`);
