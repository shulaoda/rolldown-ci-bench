// The many-chunk cases (r112chk), run with cwd = work/benchmarks; see extra-cases.mjs.
import path from 'node:path';

const bench = process.env.BENCH ?? 'many';
const sourcemap = bench === 'many-map' ? true : bench === 'many-inline' ? 'inline' : false;
export default {
  input: { entry: path.resolve('many', 'entry.js') },
  logLevel: 'silent',
  output: { dir: path.resolve('dist', 'many', bench), sourcemap, chunkFileNames: '[name]-[hash].js', cleanDir: true },
};
