// r107 mix cases: the bench's own rolldown config (run in the benchmarks checkout, BENCH set) plus one
// JS plugin whose transform hook runs for every module and returns null, so each module makes one fast
// JS round trip next to its (delayed) file read.
import path from 'node:path';
import { pathToFileURL } from 'node:url';

const file = process.env.BENCH === 'react-dashboard' ? 'rolldown-dashboard.config.mjs' : 'rolldown.config.mjs';
const base = (await import(pathToFileURL(path.resolve(file)).href)).default;
const plugin = { name: 'r107-mix', transform: () => null };
export default { ...base, plugins: [...(base.plugins ?? []), plugin] };
