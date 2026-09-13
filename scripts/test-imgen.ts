/**
 * Test the ImGen integration:
 *   npm run test:imgen                      # status only
 *   npm run test:imgen -- "a red fox"       # also generate one image → data/imgen-test.jpg
 */
import fs from 'fs';
import path from 'path';
import { initLogger } from '../src/utils/logger';

async function main() {
  initLogger({ logLevel: 'info', logFile: '' });
  const { config } = await import('../src/config/env');
  const { imgenClient } = await import('../src/services/imgen-client');
  const { formatStatusLine } = await import('../src/services/imgen-monitor');

  console.log(`ImGen: ${config.IMGEN_BASE_URL} (key ${config.IMGEN_API_KEY ? 'set' : 'MISSING'})`);
  const status = await imgenClient.getStatus(true);
  console.log(formatStatusLine(status));
  for (const m of status.models) console.log(`  ${m.installed ? '✅' : '⚠️ '} ${m.id} — ${m.name}`);

  const prompt = process.argv[2];
  if (!prompt) return;
  if (!status.online) throw new Error('Image server offline');

  const model = status.models.find((m) => m.installed);
  if (!model) throw new Error('No installed model');
  const job = await imgenClient.generate({ model: model.id, prompt, width: 1024, height: 1024, batch: 1 });
  console.log(`job ${job.id} queued`);

  for (;;) {
    await new Promise((r) => setTimeout(r, 1500));
    const j = await imgenClient.getJob(job.id);
    process.stdout.write(`\r${j.status} ${j.progress ? `${j.progress.percent}%` : ''}      `);
    if (j.status === 'done') {
      const buf = await imgenClient.fetchImage(j.id, 0, 'jpg');
      const out = path.join(config.DATA_DIR, 'imgen-test.jpg');
      fs.writeFileSync(out, buf);
      console.log(`\n✅ ${out} (${buf.length} bytes, ${j.durationMs} ms)`);
      return;
    }
    if (j.status === 'error' || j.status === 'cancelled') throw new Error(j.error ?? j.status);
  }
}

main().catch((err) => {
  console.error('\n❌', err.message);
  process.exit(1);
});
