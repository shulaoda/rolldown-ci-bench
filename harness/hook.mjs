// Loaded with `node --import` in every measured run.
// - Every `rolldown` import (also the one inside Vite) resolves to the build under test in PKG.
// - At exit the run fails with code 97 unless it loaded a rolldown binding and every one it
//   loaded is inside PKG, so a run can never measure another build by mistake.
import fs from 'node:fs';
import { registerHooks } from 'node:module';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { isMainThread } from 'node:worker_threads';

const pkg = process.env.PKG;
if (pkg && isMainThread) {
  const parentURL = pathToFileURL(path.join(pkg, 'dist', 'self.mjs')).href;
  registerHooks({
    resolve(specifier, context, next) {
      const ours = specifier === 'rolldown' || specifier.startsWith('rolldown/');
      return next(specifier, ours ? { ...context, parentURL } : context);
    },
  });

  const loaded = [];
  const dlopen = process.dlopen;
  process.dlopen = function (module, filename, ...rest) {
    if (/rolldown[-_]binding/.test(path.basename(filename))) loaded.push(filename);
    return dlopen.call(this, module, filename, ...rest);
  };

  const caseless = process.platform === 'win32' || process.platform === 'darwin';
  const norm = (file) => {
    const real = fs.realpathSync(file.replace(/^\\\\\?\\/, ''));
    return caseless ? real.toLowerCase() : real;
  };
  process.on('exit', () => {
    const root = norm(pkg) + path.sep;
    const bad = loaded.length === 0 || loaded.some((file) => !norm(file).startsWith(root));
    if (bad) {
      process.stderr.write(`[hook] loaded bindings ${JSON.stringify(loaded)}, expected one inside ${pkg}\n`);
      process.exitCode = 97;
    }
  });
}
