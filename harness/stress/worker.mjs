import { createHash } from 'node:crypto';
import { parentPort, workerData } from 'node:worker_threads';
const { rolldown } = await import(workerData.pkg);
for (let i = 0; i < 3; i++) {
  const bundle = await rolldown({ input: workerData.entry, logLevel: 'silent' });
  const { output } = await bundle.generate();
  parentPort.postMessage(createHash('sha256').update(output[0].code).digest('hex'));
  await bundle.close();
}
