import { beforeEach, expect, it } from 'vitest';
import { env } from 'cloudflare:workers';
import { configurationFromRulesBinary } from '@datadog/flagging-core/rules-based';
import {
  FLAGS,
  flagsFrom,
  loadRules,
  resetRulesMemo,
  RULES_FRESH_MS,
  RULES_RETRY_MS,
} from '../../workers/mcp/src/flags.ts';
import { findDrift } from '../../workers/mcp/src/check.ts';
import type { McpEnv } from '../../workers/mcp/src/env.ts';
import { rulesBytes, rulesResponse } from './flag-rules.ts';

const kv = (env as unknown as McpEnv).OAUTH_KV;
const ddEnv = { DD_API_KEY: 'test-key', DD_FLAGS_ENV: 'production', OAUTH_KV: kv };

// Background refreshes the tests can await, standing in for ctx.waitUntil.
let pending: Promise<unknown>[] = [];
const waitUntil = (p: Promise<unknown>) => void pending.push(p);
const settle = () => Promise.all(pending.splice(0));

beforeEach(async () => {
  // A refresh left running would land in the next test's memo.
  await settle();
  resetRulesMemo();
  const keys = await kv.list({ prefix: 'ddflags:' });
  await Promise.all(keys.keys.map((k) => kv.delete(k.name)));
});

it('serves boolean, decimal and integer flags from real rules bytes', () => {
  const flags = flagsFrom(
    configurationFromRulesBinary(
      rulesBytes({
        [FLAGS.classifyRegister]: false,
        [FLAGS.driftZ]: 3.5,
        [FLAGS.embedDirect]: { integer: 7 },
      }),
    ),
  );
  expect(flags.bool(FLAGS.classifyRegister, true, 'auth0|u')).toBe(false);
  expect(flags.number(FLAGS.driftZ, 2.5, 'auth0|u')).toBe(3.5);
  expect(flags.number(FLAGS.embedDirect, 50)).toBe(7);
});

it('gives the default for missing flags, wrong types, and no configuration', () => {
  const flags = flagsFrom(
    configurationFromRulesBinary(rulesBytes({ [FLAGS.driftZ]: true })),
  );
  expect(flags.number(FLAGS.driftZ, 2.5)).toBe(2.5); // boolean served to a number read
  expect(flags.bool(FLAGS.classifyRegister, true)).toBe(true); // not in the rules
  const none = flagsFrom(undefined);
  expect(none.bool(FLAGS.classifyRegister, true, 'auth0|u')).toBe(true);
  expect(none.number(FLAGS.driftZ, 50)).toBe(50);
});

it('is off without a key or env, and makes no request', async () => {
  let calls = 0;
  const spy = (async () => {
    calls++;
    return rulesResponse(new Uint8Array());
  }) as typeof fetch;
  expect(await loadRules({ ...ddEnv, DD_API_KEY: undefined }, { fetch: spy })).toBeUndefined();
  expect(await loadRules({ ...ddEnv, DD_FLAGS_ENV: '' }, { fetch: spy })).toBeUndefined();
  expect(calls).toBe(0);
});

it('requests the rules endpoint with the key, refusing redirects, and caches for a minute', async () => {
  const seen: { url: string; init?: RequestInit }[] = [];
  let clock = 1_000_000;
  const spy = (async (url: string, init?: RequestInit) => {
    seen.push({ url, init });
    return rulesResponse(rulesBytes({ [FLAGS.classifyRegister]: false }));
  }) as typeof fetch;
  const config = await loadRules(ddEnv, { fetch: spy, now: () => clock });
  expect(flagsFrom(config).bool(FLAGS.classifyRegister, true)).toBe(false);
  expect(seen[0]!.url).toBe(
    'https://ufc-server.ff-cdn.datadoghq.com/api/v2/feature-flagging/config/rules-based/server?dd_env=production',
  );
  expect(seen[0]!.init?.redirect).toBe('manual');
  expect((seen[0]!.init?.headers as Record<string, string>)['dd-api-key']).toBe('test-key');
  clock += RULES_FRESH_MS - 1;
  await loadRules(ddEnv, { fetch: spy, now: () => clock, waitUntil });
  expect(seen).toHaveLength(1);
  clock += 2;
  await loadRules(ddEnv, { fetch: spy, now: () => clock, waitUntil });
  expect(seen).toHaveLength(2);
  expect(pending).toHaveLength(1);
});

it('serves a stale copy at once and refreshes it in the background', async () => {
  let clock = 1_000_000;
  let value = false;
  let release!: () => void;
  let hold = false;
  const spy = (async () => {
    if (hold) await new Promise<void>((r) => (release = r));
    return rulesResponse(rulesBytes({ [FLAGS.classifyRegister]: value }));
  }) as typeof fetch;
  await loadRules(ddEnv, { fetch: spy, now: () => clock });
  clock += RULES_FRESH_MS;
  value = true;
  hold = true;
  // Datadog has not answered, yet the call returns the old copy.
  const stale = await loadRules(ddEnv, { fetch: spy, now: () => clock, waitUntil });
  expect(flagsFrom(stale).bool(FLAGS.classifyRegister, true)).toBe(false);
  // A second call during the refresh starts no other.
  await loadRules(ddEnv, { fetch: spy, now: () => clock, waitUntil });
  expect(pending).toHaveLength(1);
  release();
  await settle();
  const fresh = await loadRules(ddEnv, { fetch: spy, now: () => clock, waitUntil });
  expect(flagsFrom(fresh).bool(FLAGS.classifyRegister, false)).toBe(true);
  expect(pending).toHaveLength(0);
});

it('backs off after a failed refresh', async () => {
  let clock = 1_000_000;
  let calls = 0;
  const down = (async () => {
    calls++;
    return new Response('', { status: 503 });
  }) as typeof fetch;
  expect(await loadRules(ddEnv, { fetch: down, now: () => clock })).toBeUndefined();
  expect(await loadRules(ddEnv, { fetch: down, now: () => clock })).toBeUndefined();
  expect(calls).toBe(1);
  clock += RULES_RETRY_MS;
  await loadRules(ddEnv, { fetch: down, now: () => clock });
  expect(calls).toBe(2);
});

it('falls back to the last good copy in KV, then to defaults', async () => {
  await loadRules(ddEnv, {
    fetch: (async () => rulesResponse(rulesBytes({ [FLAGS.classifyRegister]: false }))) as typeof fetch,
  });
  resetRulesMemo(); // a new isolate: only KV remembers
  const down = (async () => new Response('', { status: 503 })) as typeof fetch;
  const stale = await loadRules(ddEnv, { fetch: down, waitUntil });
  expect(flagsFrom(stale).bool(FLAGS.classifyRegister, true)).toBe(false);
  await settle();

  resetRulesMemo();
  await kv.delete('ddflags:rules:v1:production');
  expect(await loadRules(ddEnv, { fetch: down })).toBeUndefined();
});

it('clamps the drift threshold so a bad flag cannot silence or flood check_style', () => {
  // ~60 words of one repeated short sentence: sentence length sits far from a
  // target mean of 40 words.
  const text = Array.from({ length: 20 }, () => 'I wrote this.').join(' ');
  const targets = { 'sentenceLength.p50': { mean: 40, stdev: 1 } } as never;
  const at = (z: number) => findDrift(text, targets, z).length;
  expect(at(2.5)).toBeGreaterThan(0);
  expect(at(1e9)).toBe(at(6)); // capped at 6, which still flags a 37-sd miss
  expect(at(-5)).toBe(at(1));
});
