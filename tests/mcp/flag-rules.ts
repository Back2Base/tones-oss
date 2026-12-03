// Builds real Datadog rules-based configuration bytes, the payload the flags
// endpoint serves, so tests run the same decode and evaluation as production.
import { create, toBinary } from '@bufbuild/protobuf';
// Not in @datadog/flagging-core's exports map; reached by path for tests only.
import {
  FlagsConfigurationSchema,
  Reason,
  VariationType,
} from '../../node_modules/@datadog/flagging-core/esm/configuration/generated/ufc_pb.js';

export type FlagValue = boolean | number | { integer: number };

/** Every listed flag serves its value to everyone via one unconditional split. */
export function rulesBytes(flags: Record<string, FlagValue>): Uint8Array {
  const strings: string[] = [];
  const intern = (s: string) => {
    const i = strings.indexOf(s);
    return i >= 0 ? i : strings.push(s) - 1;
  };
  const variation = (value: FlagValue) => {
    if (typeof value === 'boolean')
      return { type: VariationType.BOOLEAN, value: { case: 'booleanValue' as const, value } };
    if (typeof value === 'number')
      return { type: VariationType.NUMERIC, value: { case: 'numericValue' as const, value } };
    return {
      type: VariationType.INTEGER,
      value: { case: 'integerValue' as const, value: BigInt(value.integer) },
    };
  };
  const flagMessages = Object.fromEntries(
    Object.entries(flags).map(([key, value]) => {
      const v = variation(value);
      return [
        key,
        {
          variationType: v.type,
          variations: [{ keyStringIndex: intern('served'), value: v.value }],
          allocations: [
            { key: `${key}-all`, splits: [{ variationIndex: 0, reason: Reason.SPLIT }] },
          ],
        },
      ];
    }),
  );
  return toBinary(
    FlagsConfigurationSchema,
    create(FlagsConfigurationSchema, {
      environmentName: 'production',
      flags: flagMessages,
      strings,
    }),
  );
}

export const isRulesUrl = (url: URL) =>
  url.hostname === 'ufc-server.ff-cdn.datadoghq.com' &&
  url.pathname === '/api/v2/feature-flagging/config/rules-based/server';

export const rulesResponse = (bytes: Uint8Array) =>
  new Response(new Uint8Array(bytes), {
    headers: { 'content-type': 'application/protobuf' },
  });
