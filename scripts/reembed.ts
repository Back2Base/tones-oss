/**
 * Re-embeds every stored chunk into a Vectorize index, for switching
 * MODEL_EMBED. Runs scripts/reembed-worker.ts under `wrangler dev` with remote
 * D1, Vectorize and AI bindings taken from workers/ingest/wrangler.jsonc.
 *
 *   pnpm reembed [index-name]
 *
 * The index defaults to ingest's configured one and must already exist with
 * the register and sampleId metadata indexes. Upserts are idempotent, so
 * rerunning after a cutover picks up chunks added in between.
 */
import { parse } from 'jsonc-parser';
import { spawn } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';

const root = resolve(import.meta.dirname, '..');
const ingest = parse(
  readFileSync(join(root, 'workers/ingest/wrangler.jsonc'), 'utf8'),
);
const index = process.argv[2] ?? ingest.vectorize[0].index_name;
const port = 8797;
const dir = mkdtempSync(join(tmpdir(), 'tones-reembed-'));
const config = join(dir, 'wrangler.jsonc');
writeFileSync(
  config,
  JSON.stringify({
    name: 'tones-reembed',
    main: join(root, 'scripts/reembed-worker.ts'),
    compatibility_date: ingest.compatibility_date,
    compatibility_flags: ingest.compatibility_flags,
    account_id: ingest.account_id,
    ai: { binding: 'AI' },
    d1_databases: ingest.d1_databases.map((d: object) => ({
      ...d,
      remote: true,
    })),
    vectorize: [{ binding: 'VECTORIZE', index_name: index, remote: true }],
    vars: {
      MODEL_EMBED: ingest.vars.MODEL_EMBED,
      AI_GATEWAY_ID: ingest.vars.AI_GATEWAY_ID,
      AI_GATEWAY_EXTERNAL: ingest.vars.AI_GATEWAY_EXTERNAL,
    },
  }),
);
const dev = spawn(
  'pnpm',
  ['exec', 'wrangler', 'dev', '--config', config, '--port', String(port)],
  { cwd: root, stdio: ['ignore', 'pipe', 'inherit'] },
);
let output = '';
dev.stdout.on('data', (chunk) => (output += chunk));
try {
  for (let i = 0; !output.includes('Ready on'); i++) {
    if (i > 120 || dev.exitCode !== null)
      throw new Error(`wrangler dev did not start:\n${output}`);
    await new Promise((r) => setTimeout(r, 500));
  }
  console.log(`Re-embedding into ${index} with ${ingest.vars.MODEL_EMBED}`);
  let after = '';
  let total = 0;
  for (;;) {
    const response = await fetch(
      `http://localhost:${port}/page?after=${encodeURIComponent(after)}`,
    );
    if (!response.ok)
      throw new Error(`Page after "${after}" failed: ${await response.text()}`);
    const page = (await response.json()) as {
      count: number;
      last: string | null;
    };
    if (!page.count) break;
    total += page.count;
    after = page.last!;
    console.log(`  ${total} chunks`);
  }
  console.log(`Done: ${total} chunks upserted into ${index}`);
} finally {
  dev.kill();
  rmSync(dir, { recursive: true, force: true });
}
