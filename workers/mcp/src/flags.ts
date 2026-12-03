// Datadog Feature Flags, evaluated in the Worker with @datadog/flagging-core.
//
// One rules download per minute per isolate serves every user, in the
// background once a copy exists; evaluation is local. Every flag's default is the behaviour without flags, and that is what
// any caller gets when flags are off (no DD_API_KEY or DD_FLAGS_ENV), still
// loading, or failing. Flags never fail a request.
import { buildEndpointHost, evaluate } from '@datadog/flagging-core';
import type { FlagsConfiguration } from '@datadog/flagging-core';
import { waitUntil } from 'cloudflare:workers';
import {
  configurationFromRulesBinary,
  configurationFromString,
  configurationToString,
} from '@datadog/flagging-core/rules-based';

/** Flag keys, so a typo is a type error rather than a silent default. */
export const FLAGS = {
  /** Run the register classifier when a caller names no register. */
  classifyRegister: 'tones-classify-register',
  /** check_style drift threshold, in standard deviations. */
  driftZ: 'tones-drift-z',
  /** Canary: query embeddings call Workers AI without the AI Gateway. */
  embedDirect: 'tones-embed-direct',
} as const;
type FlagKey = (typeof FLAGS)[keyof typeof FLAGS];

export interface FlagsEnv {
  DD_API_KEY?: string;
  DD_FLAGS_ENV?: string;
  DD_SITE?: string;
  OAUTH_KV: KVNamespace;
}

export interface Flags {
  bool(flag: FlagKey, defaultValue: boolean, userId?: string): boolean;
  number(flag: FlagKey, defaultValue: number, userId?: string): number;
}

/** Flags evaluating against config; undefined config gives every default. */
export function flagsFrom(config: FlagsConfiguration | undefined): Flags {
  const run = <T extends 'boolean' | 'number'>(
    type: T,
    flag: FlagKey,
    defaultValue: T extends 'boolean' ? boolean : number,
    userId?: string,
  ) => {
    if (!config) return defaultValue;
    try {
      // Global flags have no subject; a fixed key keeps their splits stable.
      return evaluate(config, type, flag, defaultValue as never, {
        targetingKey: userId ?? 'tones-global',
      }).value as typeof defaultValue;
    } catch {
      return defaultValue;
    }
  };
  return {
    bool: (flag, defaultValue, userId) =>
      run('boolean', flag, defaultValue, userId),
    number: (flag, defaultValue, userId) => {
      const value = run('number', flag, defaultValue, userId);
      return Number.isFinite(value) ? value : defaultValue;
    },
  };
}

/** Loads rules and returns Flags over them. Never throws. */
export async function getFlags(env: FlagsEnv): Promise<Flags> {
  return flagsFrom(await loadRules(env));
}

// ---------------------------------------------------------------------------
// Rules loading

export const RULES_FRESH_MS = 60_000;
/** A request never waits longer than this on Datadog. */
export const RULES_FETCH_TIMEOUT_MS = 1_500;
/** After a failed refresh, the next one waits at least this long. */
export const RULES_RETRY_MS = 10_000;
const RULES_KV_TTL_SECONDS = 60 * 60 * 24;
const rulesKvKey = (ddEnv: string) => `ddflags:rules:v1:${ddEnv}`;

let memo:
  | { key: string; config: FlagsConfiguration; loadedAt: number }
  | undefined;
let refreshing: Promise<FlagsConfiguration | undefined> | undefined;
let retryAt = 0;

/** Test hook: forget the isolate's copy. */
export function resetRulesMemo(): void {
  memo = undefined;
  refreshing = undefined;
  retryAt = 0;
}

type LoadOptions = {
  fetch?: typeof fetch;
  now?: () => number;
  /** Keeps a background refresh alive past the response. */
  waitUntil?: (promise: Promise<unknown>) => void;
};

// Traffic is sparse, so most calls find the copy older than a minute. They
// get it at once and refresh in the background; only an isolate with no
// copy in memory or KV waits on Datadog.
export async function loadRules(
  env: FlagsEnv,
  opts: LoadOptions = {},
): Promise<FlagsConfiguration | undefined> {
  const apiKey = env.DD_API_KEY;
  const ddEnv = env.DD_FLAGS_ENV?.trim();
  if (!apiKey || !ddEnv) return undefined;
  const now = opts.now ?? Date.now;
  const site = env.DD_SITE || 'datadoghq.com';
  const key = `${site}|${ddEnv}`;
  if (memo?.key !== key) {
    memo = undefined;
    const stored = await readKv(env, ddEnv);
    // A KV copy counts as stale, so it is refreshed in the background.
    if (stored) memo = { key, config: stored, loadedAt: -Infinity };
  }
  const refresh = () => {
    refreshing ??= fetchRules(apiKey, ddEnv, site, opts.fetch ?? fetch)
      .then(async (config) => {
        memo = { key, config, loadedAt: now() };
        try {
          await env.OAUTH_KV.put(
            rulesKvKey(ddEnv),
            configurationToString(config),
            { expirationTtl: RULES_KV_TTL_SECONDS },
          );
        } catch {
          // The fresh copy is in hand; failing to keep a fallback is not fatal.
        }
        return config;
      })
      .catch((error: unknown) => {
        retryAt = now() + RULES_RETRY_MS;
        console.log({
          event: 'ddflags.rules.fetch_failed',
          error: String(error),
        });
        return undefined;
      })
      .finally(() => {
        refreshing = undefined;
      });
    return refreshing;
  };
  if (!memo) return now() < retryAt ? undefined : refresh();
  if (
    !refreshing &&
    now() - memo.loadedAt >= RULES_FRESH_MS &&
    now() >= retryAt
  )
    (opts.waitUntil ?? waitUntil)(refresh());
  return memo.config;
}

async function readKv(env: FlagsEnv, ddEnv: string) {
  try {
    const wire = await env.OAUTH_KV.get(rulesKvKey(ddEnv));
    if (!wire) return undefined;
    const config = configurationFromString(wire);
    return config.rules ? config : undefined;
  } catch {
    return undefined;
  }
}

async function fetchRules(
  apiKey: string,
  ddEnv: string,
  site: string,
  fetchImpl: typeof fetch,
): Promise<FlagsConfiguration> {
  const url = new URL(
    `https://${buildEndpointHost(site, 'ufc-server')}/api/v2/feature-flagging/config/rules-based/server`,
  );
  url.searchParams.set('dd_env', ddEnv);
  const response = await fetchImpl(url.toString(), {
    method: 'GET',
    headers: { Accept: 'application/protobuf', 'dd-api-key': apiKey },
    // Never forward the key to a redirect destination.
    redirect: 'manual',
    signal: AbortSignal.timeout(RULES_FETCH_TIMEOUT_MS),
  });
  if (response.status !== 200)
    throw new Error(`rules fetch returned HTTP ${response.status}`);
  const type = response.headers
    .get('content-type')
    ?.split(';')[0]
    ?.trim()
    .toLowerCase();
  if (type !== 'application/protobuf')
    throw new Error(`rules fetch returned ${type ?? 'no content type'}`);
  const bytes = new Uint8Array(await response.arrayBuffer());
  if (bytes.length === 0) throw new Error('rules fetch returned an empty body');
  const config = configurationFromRulesBinary(bytes);
  if (!config.rules)
    throw new Error(
      config.rulesError ?? config.configurationError ?? 'rules did not decode',
    );
  return config;
}
