import type { Register } from '../../../packages/shared/src/index.ts';
import type { McpEnv } from './env.ts';
import { bannedList, type Target, type Targets } from './profile.ts';
import { getFlags } from './flags.ts';
import {
  embedQueries,
  embedRoute,
  findExemplars,
  loadReadyProfile,
} from './retrieval.ts';
// Prose targets that still describe a one-line comment; paragraph and
// vocabulary-diversity measures are noise at this length.
const COMMENT_TARGETS = [
  'sentenceLength.p50',
  'wordLengthMean',
  'contractionsPer100',
] as const;
const GUIDE_KEYS = ['voice', 'rules', 'avoid'] as const;
const EXCERPT_CHARS = 600;
export function commentInstruction(hardRules: Record<string, string>) {
  const banned = bannedList(hardRules);
  return [
    'Rewrite each comment yourself in my voice, using this context.',
    'Keep identifiers, code references, paths, TODO/FIXME tags, comment markers, and meaning unchanged.',
    'Keep each comment about as short as the original, and do not add comments that restate what the code plainly does.',
    banned && `Never use ${banned}.`,
  ]
    .filter(Boolean)
    .join(' ');
}
const round = (n: number, places = 2) => Number(n.toFixed(places));
// Exemplars are prose paragraphs; a few leading sentences show the voice.
function excerpt(text: string) {
  if (text.length <= EXCERPT_CHARS) return text;
  const head = text.slice(0, EXCERPT_CHARS);
  const end = Math.max(
    ...['. ', '? ', '! ', '\n'].map((mark) => head.lastIndexOf(mark)),
  );
  return end > EXCERPT_CHARS / 3
    ? head.slice(0, end + 1).trim()
    : `${head.trimEnd()}...`;
}
// Mean of unit vectors; cosine search ignores the result's length.
function centroid(vectors: number[][]) {
  const sum = new Array<number>(vectors[0]!.length).fill(0);
  for (const vector of vectors) {
    const norm = Math.hypot(...vector) || 1;
    vector.forEach((n, i) => (sum[i]! += n / norm));
  }
  return sum;
}
export async function getCommentStyle(
  env: McpEnv,
  userId: string,
  comments: string[],
  register: Register,
  k: number,
) {
  const profile = await loadReadyProfile(env, userId, register);
  // A neutral profile has no exemplars to find, so it needs no embedding.
  const exemplars =
    'fallback' in profile && profile.fallback === 'neutral'
      ? []
      : await findExemplars(
          env,
          userId,
          profile.register,
          profile.targets,
          centroid(
            await embedQueries(
              env,
              [...new Set(comments)],
              embedRoute(await getFlags(env), userId),
            ),
          ),
          k,
          true,
        );
  const targets: Targets = {};
  for (const key of COMMENT_TARGETS) {
    const target = profile.targets[key];
    if (target)
      targets[key] = Object.fromEntries(
        Object.entries(target).map(([name, n]) => [name, round(n)]),
      ) as Target;
  }
  return {
    profileVersion: profile.profileVersion,
    register: profile.register,
    requestedRegister: register,
    ...('note' in profile && { note: profile.note }),
    source: profile.source,
    commentCount: comments.length,
    guide: Object.fromEntries(
      GUIDE_KEYS.filter((key) => key in profile.guide).map((key) => [
        key,
        profile.guide[key],
      ]),
    ),
    targets,
    hardRules: profile.hardRules,
    exemplars: exemplars.map((x) => ({
      text: excerpt(x.text),
      sampleTitle: x.sampleTitle,
      score: round(x.score, 3),
    })),
    instruction: commentInstruction(profile.hardRules),
  };
}
