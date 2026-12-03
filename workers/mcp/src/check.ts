import type { Register } from '../../../packages/shared/src/index.ts';
import { extractFeatures } from '../../../packages/stylometry/src/index.ts';
import type { McpEnv } from './env.ts';
import { loadProfile, RULE_NAMES, ToolError, type Targets } from './profile.ts';
import { loadReadyProfile } from './retrieval.ts';
import { FLAGS, getFlags } from './flags.ts';
// Deterministic and model-free, so it is cheap to run on every draft.
const MARKS: Record<string, RegExp> = {
  em_dash: /—/g,
  en_dash: /–/g,
  semicolon: /;/g,
  ellipsis: /…|\.{3}/g,
  opening_parenthesis: /\(/g,
  closing_parenthesis: /\)/g,
  double_quote: /["“”]/g,
  apostrophe: /['’]/g,
  comma: /,/g,
  colon: /:/g,
  exclamation_mark: /!/g,
  question_mark: /\?/g,
  period: /\./g,
  hyphenated_compound: /\p{L}+(?:-\p{L}+)+/gu,
  emoji: /\p{Extended_Pictographic}|\p{Regional_Indicator}/gu,
};
// Phrases typical of generic assistant prose. Each is flagged only when the
// user's own samples never contain it, so someone who says "leverage" keeps it.
// Single words are stems and match any inflection (utiliz: utilize, utilizing).
export const GENERIC_PHRASES = [
  'great question',
  "i'm excited to",
  "i'd be happy to",
  "don't hesitate to",
  'feel free to reach out',
  'i hope this helps',
  'hope this finds you well',
  'moving forward',
  "in today's",
  'fast-paced',
  'ever-evolving',
  'seamless',
  'empower',
  'cutting-edge',
  'game-changer',
  'delv',
  'dive into',
  "let's dive",
  'utiliz',
  'leverag',
  "it's important to note",
  "it's worth noting",
  'worth mentioning',
  'it is important to note',
  'navigate the complexities',
  'a testament to',
  'rest assured',
  'plays a crucial role',
  'in conclusion',
  'at the end of the day',
];
// Interpretable features that separate my writing from generic text without
// flagging my own passages: in a leave-one-out test on a 40-chunk corpus, z 2.5
// flagged 3 of 40 own chunks and every generic paragraph.
const DRIFT: [key: string, name: string, unit: string][] = [
  ['sentenceLength.p50', 'median sentence length', 'words'],
  ['contractionsPer100', 'contractions', 'per 100 words'],
  ['wordLengthMean', 'average word length', 'characters'],
  ['punctuationPer1k.!', 'exclamation marks', 'per 1,000 words'],
  ['punctuationPer1k.;', 'semicolons', 'per 1,000 words'],
  ['emojiPer1k', 'emoji', 'per 1,000 words'],
];
const DRIFT_Z = 2.5;
const DRIFT_MIN_WORDS = 40;
const EXCERPT = 30;
const fixed = (n: number) => Number(n.toFixed(1));
const escape = (s: string) => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
// URLs and code are not prose; their colons and periods are not style.
function prose(text: string) {
  return text
    .replace(/```[\s\S]*?```/g, ' ')
    .replace(/`[^`\n]*`/g, ' ')
    .replace(/\b(?:https?|mailto):\S+/g, ' ');
}
function excerpts(text: string, pattern: RegExp) {
  return [...text.matchAll(pattern)].slice(0, 3).map((m) => {
    const start = Math.max(0, m.index - EXCERPT);
    const end = Math.min(text.length, m.index + m[0].length + EXCERPT);
    return `${start ? '...' : ''}${text.slice(start, end).replace(/\s+/g, ' ')}${end < text.length ? '...' : ''}`;
  });
}
function get(features: Record<string, unknown>, key: string) {
  return key
    .split('.')
    .reduce<unknown>(
      (v, k) =>
        v && typeof v === 'object'
          ? (v as Record<string, unknown>)[k]
          : undefined,
      features,
    );
}
export function findViolations(
  text: string,
  hardRules: Record<string, string>,
) {
  const body = prose(text);
  return Object.entries(hardRules)
    .filter(([rule, value]) => value === 'banned' && MARKS[rule])
    .flatMap(([rule]) => {
      const pattern = MARKS[rule]!;
      const count = body.match(pattern)?.length ?? 0;
      return count
        ? [
            {
              rule,
              name: RULE_NAMES[rule] ?? rule,
              count,
              excerpts: excerpts(body, pattern),
            },
          ]
        : [];
    });
}
/** Bounds on a flag-supplied drift threshold, so a typo cannot silence or
 *  flood check_style. */
const DRIFT_Z_MIN = 1;
const DRIFT_Z_MAX = 6;
export function findDrift(text: string, targets: Targets, z = DRIFT_Z) {
  const threshold = Math.min(DRIFT_Z_MAX, Math.max(DRIFT_Z_MIN, z));
  const features = extractFeatures(prose(text)) as Record<string, unknown>;
  if (Number(features.wordCount) < DRIFT_MIN_WORDS) return [];
  return DRIFT.flatMap(([key, name, unit]) => {
    const target = targets[key];
    const value = get(features, key);
    if (!target || typeof value !== 'number') return [];
    const scale = Math.max(
      target.stdev || 0,
      Math.abs(target.mean) * 0.1,
      0.01,
    );
    if (Math.abs(value - target.mean) / scale <= threshold) return [];
    return [
      {
        feature: key,
        message: `${value > target.mean ? 'More' : 'Fewer'} ${name} than usual: ${fixed(value)} ${unit}; my writing averages ${fixed(target.mean)}.`,
      },
    ];
  });
}
const phrasePattern = (phrase: string) =>
  new RegExp(
    `(?<![\\p{L}'])${escape(phrase)}${/\s/.test(phrase) ? '' : "[\\p{L}']*"}(?![\\p{L}])`,
    'giu',
  );
// Returns the words as written (lowercased), so the history check and the
// report name what the draft actually says.
export function genericPhrases(text: string) {
  const body = prose(text).replace(/[’‘]/g, "'");
  return [
    ...new Set(
      GENERIC_PHRASES.flatMap((phrase) =>
        [...body.matchAll(phrasePattern(phrase))].map((m) =>
          m[0].toLowerCase(),
        ),
      ),
    ),
  ];
}
// One D1 batch counts my ready chunks containing each phrase the draft used.
async function phrasesNeverUsed(
  env: McpEnv,
  userId: string,
  phrases: string[],
) {
  if (!phrases.length) return [];
  const results = await env.DB.batch<{ n: number }>(
    phrases.map((phrase) =>
      env.DB.prepare(
        `SELECT COUNT(*) AS n FROM chunks c JOIN samples s ON s.id=c.sample_id AND s.user_id=c.user_id
        WHERE c.user_id=? AND s.status='ready' AND instr(lower(replace(c.text,'’','''')),?)>0
        AND NOT EXISTS (SELECT 1 FROM sample_deletions d WHERE d.sample_id=s.id)`,
      ).bind(userId, phrase),
    ),
  );
  return phrases.filter((_, i) => !Number(results[i]?.results[0]?.n));
}
export async function checkStyle(
  env: McpEnv,
  userId: string,
  text: string,
  register: Register,
) {
  let profile: Awaited<ReturnType<typeof loadReadyProfile>>;
  try {
    profile = await loadReadyProfile(env, userId, register);
  } catch (error) {
    if (!(error instanceof ToolError)) throw error;
    // Hard rules still apply without samples; drift and phrase history do not.
    profile = await loadProfile(env, userId, 'general');
  }
  const violations = findViolations(text, profile.hardRules);
  const found = genericPhrases(text);
  const phrases = profile.sampleCount
    ? await phrasesNeverUsed(env, userId, found)
    : found;
  // A borrowed or empty profile does not measure this register, so drift
  // against it would flag the formality the request needs.
  const drift =
    profile.sampleCount && !('fallback' in profile)
      ? findDrift(
          text,
          profile.targets,
          (await getFlags(env)).number(FLAGS.driftZ, DRIFT_Z, userId),
        )
      : [];
  const passed = !violations.length && !phrases.length;
  return {
    register: profile.register,
    requestedRegister: register,
    ...('note' in profile && { note: profile.note }),
    passed,
    violations,
    phrases,
    drift,
    instruction: passed
      ? drift.length
        ? 'No rule violations. Drift notes are hints; adjust only if it keeps the meaning, then return the text.'
        : 'No problems found. Return the text as it is.'
      : 'Reword to fix every violation without swapping in another banned mark, and replace each flagged phrase with plainer wording in my voice. Drift notes are hints. Check again at most once, then return the text.',
  };
}
