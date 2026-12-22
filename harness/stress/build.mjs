// build.mjs <pkg url> <entry> <delayMs>: builds in a loop and calls process.exit(0) after the delay
const [pkg, entry, delay] = process.argv.slice(2);
const { rolldown } = await import(pkg);
setTimeout(() => process.exit(0), Number(delay));
const bundle = await rolldown({ input: entry, logLevel: 'silent' });
for (;;) await bundle.generate();
