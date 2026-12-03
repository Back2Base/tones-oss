export const REGISTERS = [
  'casual',
  'professional',
  'documentation',
  'social',
  'pr',
  'general',
] as const;
export type Register = (typeof REGISTERS)[number];
// One line per category; the classifier, tool schemas, and collect_writing prompt all read these.
export const REGISTER_DESCRIPTIONS: Record<Register, string> = {
  casual:
    'chat and quick messages to people I know: Slack, Discord, texts, comments',
  professional:
    'work correspondence: email, proposals, status updates, cover letters',
  documentation:
    'docs, READMEs, guides, specs, design docs, technical explanations',
  social: 'public posts: social media, blog posts, newsletters, forum posts',
  pr: 'one-line pull request shares to other engineers: the PR link, then <-- and a short description',
  general:
    'anything else, or a mix; general style context draws on every category',
};
// How a sample arrived: by hand or after review, from an unattended
// collect_writing run, or through the email inbox.
export const ORIGINS = ['manual', 'auto', 'email'] as const;
export type Origin = (typeof ORIGINS)[number];
export function isOrigin(value: unknown): value is Origin {
  return (
    typeof value === 'string' && (ORIGINS as readonly string[]).includes(value)
  );
}
export type SampleStatus = 'pending' | 'processing' | 'ready' | 'failed';
export interface IngestParams {
  userId: string;
  sampleId: string;
  key: string;
  register: Register;
}
export function isRegister(value: unknown): value is Register {
  return (
    typeof value === 'string' &&
    (REGISTERS as readonly string[]).includes(value)
  );
}
export const LIMITS = {
  uploadBytes: 25 * 1024 * 1024,
  sampleMinChars: 200,
  sampleMaxChars: 200000,
  rewriteMaxChars: 20000,
  commentMaxItems: 50,
  commentMaxChars: 2000,
  inboxBytes: 10 * 1024 * 1024,
  // Short emails are combined into one sample once a register has this much.
  inboxBatchChars: 1000,
  inboxDailyMessages: 100,
} as const;
