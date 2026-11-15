import { z } from 'zod';

/**
 * Which GET requests are recorded as a download:
 * - `start`: a full request, or a Range starting at byte 0
 * - `every`: every request, whatever the range
 * - `none`: nothing
 */
export type CountMode = 'start' | 'every' | 'none';

export interface CountingPolicy {
  count: CountMode;
  /** At most one record per IP, file and full/partial class within this many seconds. */
  windowSeconds?: number;
  /** Forces the full/partial classification instead of deriving it from the requested range. */
  partial?: boolean;
  /**
   * A range starting at byte 0 that carries at least this many bytes is the first
   * chunk of a multi-connection transfer of the whole file, not a partial read.
   */
  firstChunkMinBytes?: number;
  /** Name stored as the client when the request did not send a `client` parameter. */
  client?: string;
}

interface CompiledRule {
  client?: RegExp;
  userAgent?: RegExp;
  policy: Partial<CountingPolicy>;
}

export interface CountingConfig {
  default: CountingPolicy;
  rules: CompiledRule[];
}

/** A resolved byte range, inclusive on both ends. */
export interface ByteRange {
  start: number;
  end: number;
}

/** Accepted shape of a client label, whether sent by a request or assigned by a rule. */
export const CLIENT_PATTERN = /^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/;

const MAX_WINDOW_SECONDS = 31 * 24 * 60 * 60;

const policyShape = {
  count: z.enum(['start', 'every', 'none']).optional(),
  window_seconds: z.number().int().positive().max(MAX_WINDOW_SECONDS).optional(),
  partial: z.boolean().optional(),
  first_chunk_min_bytes: z.number().int().positive().optional(),
};

const ruleSchema = z.strictObject({
  match: z
    .strictObject({
      client: z.string().min(1).max(200).optional(),
      user_agent: z.string().min(1).max(500).optional(),
    })
    .refine((match) => match.client !== undefined || match.user_agent !== undefined, {
      message: 'match needs client and/or user_agent',
    }),
  client: z.string().regex(CLIENT_PATTERN).optional(),
  ...policyShape,
});

export const countingConfigSchema = z.strictObject({
  default: z.strictObject(policyShape).optional(),
  rules: z.array(ruleSchema).max(100).optional(),
});

type PolicyInput = {
  count?: CountMode;
  window_seconds?: number;
  partial?: boolean;
  first_chunk_min_bytes?: number;
  client?: string;
};

/** Behaviour when nothing is configured: the rule r2index has always applied. */
const BUILT_IN_POLICY: CountingPolicy = { count: 'start' };

function builtInConfig(): CountingConfig {
  return { default: BUILT_IN_POLICY, rules: [] };
}

/** Keeps only the fields that are set, so a rule never overrides a default with `undefined`. */
function toPolicy(input: PolicyInput): Partial<CountingPolicy> {
  const policy: Partial<CountingPolicy> = {};
  if (input.count !== undefined) policy.count = input.count;
  if (input.window_seconds !== undefined) policy.windowSeconds = input.window_seconds;
  if (input.partial !== undefined) policy.partial = input.partial;
  if (input.first_chunk_min_bytes !== undefined) policy.firstChunkMinBytes = input.first_chunk_min_bytes;
  if (input.client !== undefined) policy.client = input.client;
  return policy;
}

/** Compiles a case-insensitive glob where `*` is the only wildcard. */
export function globToRegExp(pattern: string): RegExp {
  const source = pattern
    .split('*')
    .map((literal) => literal.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'))
    .join('.*');
  return new RegExp(`^${source}$`, 'i');
}

/**
 * Parses a DOWNLOADS_COUNTING value, given as an object or as a JSON string.
 * A missing value yields the built-in policy. An invalid one does too, after
 * logging why: a configuration mistake must never break downloads.
 */
export function parseCountingConfig(raw: unknown): CountingConfig {
  if (raw === undefined || raw === null || raw === '') {
    return builtInConfig();
  }

  let value = raw;
  if (typeof raw === 'string') {
    try {
      value = JSON.parse(raw);
    } catch {
      console.error('DOWNLOADS_COUNTING is not valid JSON; using the built-in counting policy');
      return builtInConfig();
    }
  }

  const parsed = countingConfigSchema.safeParse(value);
  if (!parsed.success) {
    const issues = parsed.error.issues.map((issue) => `${issue.path.join('.') || '(root)'}: ${issue.message}`);
    console.error(`DOWNLOADS_COUNTING is invalid (${issues.join('; ')}); using the built-in counting policy`);
    return builtInConfig();
  }

  return {
    default: { ...BUILT_IN_POLICY, ...toPolicy(parsed.data.default ?? {}) },
    rules: (parsed.data.rules ?? []).map((rule) => ({
      client: rule.match.client !== undefined ? globToRegExp(rule.match.client) : undefined,
      userAgent: rule.match.user_agent !== undefined ? globToRegExp(rule.match.user_agent) : undefined,
      policy: toPolicy(rule),
    })),
  };
}

let cached: { raw: unknown; config: CountingConfig } | null = null;

/** The counting configuration of this deployment, parsed once per isolate. */
export function getCountingConfig(env: { DOWNLOADS_COUNTING?: unknown }): CountingConfig {
  const raw = env.DOWNLOADS_COUNTING;
  if (!cached || cached.raw !== raw) {
    cached = { raw, config: parseCountingConfig(raw) };
  }
  return cached.config;
}

/**
 * The policy for a request: the first rule whose patterns all match, completed
 * by the default policy. A rule with a `client` pattern never matches a request
 * that sent no client; a missing User-Agent is matched as an empty string.
 */
export function resolveCountingPolicy(
  config: CountingConfig,
  request: { client: string | null; userAgent: string | null },
): CountingPolicy {
  for (const rule of config.rules) {
    if (rule.client && !(request.client !== null && rule.client.test(request.client))) continue;
    if (rule.userAgent && !rule.userAgent.test(request.userAgent ?? '')) continue;
    return { ...config.default, ...rule.policy };
  }
  return config.default;
}

/** Whether a GET is recorded. `range` is null when the whole object is served. */
export function shouldCount(count: CountMode, range: ByteRange | null): boolean {
  if (count === 'none') return false;
  if (count === 'every') return true;
  return range === null || range.start === 0;
}

/**
 * Whether a served range is a partial read of an object of `size` bytes. A range
 * leaving nothing out is not. Nor is a range from byte 0 of at least
 * `firstChunkMinBytes`: a multi-connection downloader fetches a whole file as
 * such chunks, and only its first one is ever recorded, whereas a tool that reads
 * part of a file starts with a header of a few bytes or kilobytes.
 */
export function isPartial(range: ByteRange | null, size: number, firstChunkMinBytes?: number): boolean {
  if (range === null) return false;
  if (range.start > 0) return true;
  if (range.end >= size - 1) return false;
  return firstChunkMinBytes === undefined || range.end - range.start + 1 < firstChunkMinBytes;
}

/** A `client` request parameter, or null when it is absent or not a valid label. */
export function sanitizeClient(value: string | null | undefined): string | null {
  return value && CLIENT_PATTERN.test(value) ? value : null;
}
