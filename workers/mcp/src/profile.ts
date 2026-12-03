import type { Register } from '../../../packages/shared/src/index.ts';
import type { McpEnv } from './env.ts';
export const CORE_FEATURES = [
  'sentenceLength.mean',
  'sentenceLength.p50',
  'paragraphLength.mean',
  'wordLengthMean',
  'movingAverageTtr',
  'contractionsPer100',
] as const;
export type Target = {
  mean: number;
  stdev: number;
  p25?: number;
  p75?: number;
};
export type Targets = Record<string, Target>;
export class ToolError extends Error {}
export const RULE_NAMES: Record<string, string> = {
  em_dash: 'em dashes',
  en_dash: 'en dashes',
  semicolon: 'semicolons',
  ellipsis: 'ellipses',
  opening_parenthesis: 'parentheses',
  closing_parenthesis: 'parentheses',
  double_quote: 'double quotes',
  apostrophe: 'apostrophes',
  comma: 'commas',
  colon: 'colons',
  exclamation_mark: 'exclamation marks',
  question_mark: 'question marks',
  period: 'periods',
  hyphenated_compound: 'hyphenated compounds',
  emoji: 'emoji',
};
// Hard rules as plain words for an instruction, e.g. "em dashes and semicolons".
export function bannedList(hardRules: Record<string, string>) {
  const names = [
    ...new Set(
      Object.entries(hardRules)
        .filter(([, rule]) => rule === 'banned')
        .map(([key]) => RULE_NAMES[key] ?? key.replace(/_/g, ' ')),
    ),
  ];
  return names.length < 2
    ? (names[0] ?? '')
    : `${names.slice(0, -1).join(', ')} and ${names.at(-1)}`;
}
const fixed = (n: number, places = 1) => Number(n.toFixed(places));
const PUNCTUATION: [string, string][] = [
  [',', 'commas'],
  [';', 'semicolons'],
  [':', 'colons'],
  ['!', 'exclamation marks'],
  ['?', 'question marks'],
  ['(', 'parentheses'],
  ['ellipsis', 'ellipses'],
];
// Raw targets hold dozens of distributions; a writer can act on a few sentences.
export function describeTargets(targets: Targets): string[] {
  const t = (key: string) => targets[key];
  const lines: string[] = [];
  const sentence = t('sentenceLength.p50') ?? t('sentenceLength.mean');
  if (sentence?.mean)
    lines.push(
      sentence.p25 !== undefined && sentence.p75 !== undefined
        ? `Median sentence length about ${fixed(sentence.mean, 0)} words; most passages between ${fixed(sentence.p25, 0)} and ${fixed(sentence.p75, 0)}.`
        : `Sentences average about ${fixed(sentence.mean, 0)} words.`,
    );
  const paragraph = t('paragraphLength.mean');
  if (paragraph?.mean)
    lines.push(`Paragraphs average ${fixed(paragraph.mean)} sentences.`);
  const contractions = t('contractionsPer100');
  if (contractions)
    lines.push(
      contractions.mean < 0.3
        ? 'Rarely uses contractions.'
        : `About ${fixed(contractions.mean)} contractions per 100 words.`,
    );
  const lowercase = t('lowercaseSentenceShare');
  if (lowercase && lowercase.mean >= 0.1)
    lines.push(
      `Starts ${Math.round(lowercase.mean * 100)}% of sentences in lowercase.`,
    );
  const lists = t('usesLists');
  if (lists)
    lines.push(
      lists.mean >= 0.05
        ? `Uses bullet or numbered lists in ${Math.round(lists.mean * 100)}% of passages.`
        : 'Almost never uses bullet or numbered lists.',
    );
  const marks = PUNCTUATION.flatMap(([mark, name]) => {
    const target = t(`punctuationPer1k.${mark}`);
    return target ? [`${fixed(target.mean)} ${name}`] : [];
  });
  if (marks.length) lines.push(`Per 1,000 words: ${marks.join(', ')}.`);
  const emoji = t('emojiPer1k');
  if (emoji)
    lines.push(
      emoji.mean < 0.5
        ? 'Rarely uses emoji.'
        : `About ${fixed(emoji.mean)} emoji per 1,000 words.`,
    );
  return lines;
}
type ProfileRow = {
  version: number;
  sample_count: number;
  targets_json: string;
  guide_json: string;
  hard_rules_json: string;
  created_at: number;
};
// A learned profile is hidden once a rebuild is pending for it.
const PROFILE_SQL = `SELECT p.* FROM profiles p WHERE p.user_id=? AND p.register=?
  AND NOT EXISTS (SELECT 1 FROM profile_rebuild_requests r WHERE r.user_id=p.user_id AND r.register=p.register AND r.dirty_at>=p.created_at)
  ORDER BY p.version DESC LIMIT 1`;
// D1 sits in one region, so each round trip costs tens of milliseconds from
// the edge. One batch reads the learned profile for every register asked for
// plus the user's settings.
export async function readProfiles(
  env: McpEnv,
  userId: string,
  registers: Register[],
) {
  const results = await env.DB.batch<Record<string, unknown>>([
    ...registers.map((register) =>
      env.DB.prepare(PROFILE_SQL).bind(userId, register),
    ),
    env.DB.prepare('SELECT overrides_json FROM settings WHERE user_id=?').bind(
      userId,
    ),
  ]);
  const settings = results.at(-1)?.results[0] as
    | { overrides_json: string }
    | undefined;
  const overrides: Record<string, string> = {
    em_dash: 'banned',
    ...(settings ? JSON.parse(settings.overrides_json) : {}),
  };
  const learned = new Map(
    registers.map((register, i) => [
      register,
      results[i]?.results[0] as ProfileRow | undefined,
    ]),
  );
  return { learned, overrides };
}
export async function loadProfile(
  env: McpEnv,
  userId: string,
  register: Register,
  read?: Awaited<ReturnType<typeof readProfiles>>,
) {
  const { learned, overrides } =
    read && read.learned.has(register)
      ? read
      : await readProfiles(env, userId, [register]);
  const profile = learned.get(register);
  if (profile)
    return {
      profileVersion: profile.version,
      register,
      source: 'learned' as const,
      sampleCount: profile.sample_count,
      targets: JSON.parse(profile.targets_json) as Targets,
      guide: JSON.parse(profile.guide_json) as Record<string, unknown>,
      hardRules: { ...JSON.parse(profile.hard_rules_json), ...overrides },
    };
  const columns = CORE_FEATURES.flatMap((key, i) => [
    `1.0*SUM(COALESCE(json_extract(c.features_json,'$.${key}'),0)*c.tokens)/SUM(c.tokens) AS m${i}`,
    `1.0*SUM(COALESCE(json_extract(c.features_json,'$.${key}'),0)*COALESCE(json_extract(c.features_json,'$.${key}'),0)*c.tokens)/SUM(c.tokens) AS q${i}`,
  ]).join(',');
  const row = await env.DB.prepare(
    `SELECT COUNT(DISTINCT c.sample_id) AS sample_count,${columns} FROM chunks c
    JOIN samples s ON s.id=c.sample_id AND s.user_id=c.user_id
    WHERE c.user_id=? AND s.status='ready' AND c.tokens>0
    AND NOT EXISTS (SELECT 1 FROM sample_deletions d WHERE d.sample_id=s.id)
    ${register === 'general' ? '' : 'AND c.register=?'}`,
  )
    .bind(userId, ...(register === 'general' ? [] : [register]))
    .first<Record<string, number | null>>();
  const count = Number(row?.sample_count ?? 0);
  const targets: Targets = Object.fromEntries(
    CORE_FEATURES.map((key, i) => {
      const mean = Number(row?.[`m${i}`] ?? 0);
      return [
        key,
        {
          mean,
          stdev: Math.sqrt(
            Math.max(0, Number(row?.[`q${i}`] ?? 0) - mean ** 2),
          ),
        },
      ];
    }),
  );
  return {
    profileVersion: 0,
    register,
    source: 'measured' as const,
    sampleCount: count,
    targets,
    guide: {
      register,
      voice:
        'Use the supplied writing samples and measured targets as evidence. A learned prose style guide has not been built yet.',
      rules: [],
      avoid: overrides.em_dash === 'banned' ? ['em dashes'] : [],
      signature_phrases: [],
      formatting: 'Follow the formatting of the supplied samples.',
      examples_of_transformations: [],
    },
    hardRules: overrides,
  };
}
export function styleDistance(
  features: Record<string, unknown>,
  targets: Targets,
) {
  const values = Object.entries(targets).flatMap(([key, target]) => {
    const value = key
      .split('.')
      .reduce<unknown>(
        (v, k) =>
          v && typeof v === 'object'
            ? (v as Record<string, unknown>)[k]
            : undefined,
        features,
      );
    if (typeof value !== 'number' || !Number.isFinite(target.mean)) return [];
    const scale = Math.max(
      target.stdev || 0,
      Math.abs(target.mean) * 0.1,
      0.01,
    );
    return [Math.abs(value - target.mean) / scale];
  });
  return values.length ? values.reduce((a, b) => a + b, 0) / values.length : 0;
}
