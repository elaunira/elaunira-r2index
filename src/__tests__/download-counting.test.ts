import { describe, it, expect, vi, afterEach } from 'vitest';
import {
  getCountingConfig,
  globToRegExp,
  isPartial,
  parseCountingConfig,
  resolveCountingPolicy,
  sanitizeClient,
  shouldCount,
} from '../download-counting';

const anonymous = { client: null, userAgent: null };

afterEach(() => {
  vi.restoreAllMocks();
});

describe('globToRegExp', () => {
  it('matches a prefix', () => {
    const pattern = globToRegExp('rclone/*');
    expect(pattern.test('rclone/v1.70.1')).toBe(true);
    expect(pattern.test('rclone/')).toBe(true);
    expect(pattern.test('not-rclone/v1')).toBe(false);
  });

  it('matches a suffix', () => {
    const pattern = globToRegExp('*-web');
    expect(pattern.test('osm-bypass-web')).toBe(true);
    expect(pattern.test('osm-bypass-web2')).toBe(false);
  });

  it('matches a substring', () => {
    const pattern = globToRegExp('*bot*');
    expect(pattern.test('Mozilla/5.0 (compatible; Googlebot/2.1)')).toBe(true);
    expect(pattern.test('bot')).toBe(true);
    expect(pattern.test('curl/8.5.0')).toBe(false);
  });

  it('matches the whole value when there is no wildcard', () => {
    const pattern = globToRegExp('curl');
    expect(pattern.test('curl')).toBe(true);
    expect(pattern.test('curl/8.5.0')).toBe(false);
    expect(pattern.test('libcurl')).toBe(false);
  });

  it('ignores case', () => {
    expect(globToRegExp('Wget/*').test('wget/1.21')).toBe(true);
    expect(globToRegExp('wget/*').test('WGET/1.21')).toBe(true);
  });

  it('treats regular expression characters literally', () => {
    expect(globToRegExp('a.b').test('a.b')).toBe(true);
    expect(globToRegExp('a.b').test('axb')).toBe(false);
    expect(globToRegExp('Mozilla/5.0 (X11; *)').test('Mozilla/5.0 (X11; Linux x86_64)')).toBe(true);
    expect(globToRegExp('a+b?[c]{1}|d^$\\').test('a+b?[c]{1}|d^$\\')).toBe(true);
    expect(globToRegExp('a+').test('aa')).toBe(false);
  });

  it('matches everything, including an empty value, for a lone wildcard', () => {
    expect(globToRegExp('*').test('')).toBe(true);
    expect(globToRegExp('*').test('anything at all')).toBe(true);
  });

  it('supports several wildcards', () => {
    const pattern = globToRegExp('Mozilla/*Firefox/*');
    expect(pattern.test('Mozilla/5.0 (X11; Linux) Gecko/20100101 Firefox/121.0')).toBe(true);
    expect(pattern.test('Mozilla/5.0 (X11; Linux) Chrome/120.0')).toBe(false);
  });
});

describe('parseCountingConfig', () => {
  it('uses the built-in policy when nothing is configured', () => {
    for (const raw of [undefined, null, '']) {
      const config = parseCountingConfig(raw);
      expect(config.rules).toEqual([]);
      expect(resolveCountingPolicy(config, anonymous)).toEqual({ count: 'start' });
    }
  });

  it('accepts an object', () => {
    const config = parseCountingConfig({ default: { count: 'every', window_seconds: 60 } });
    expect(resolveCountingPolicy(config, anonymous)).toEqual({ count: 'every', windowSeconds: 60 });
  });

  it('accepts the same configuration as a JSON string', () => {
    const config = parseCountingConfig(JSON.stringify({ default: { count: 'none' } }));
    expect(resolveCountingPolicy(config, anonymous)).toEqual({ count: 'none' });
  });

  it('completes a partial default with the built-in count', () => {
    const config = parseCountingConfig({ default: { window_seconds: 600 } });
    expect(resolveCountingPolicy(config, anonymous)).toEqual({ count: 'start', windowSeconds: 600 });
  });

  it('accepts rules without a default', () => {
    const config = parseCountingConfig({ rules: [{ match: { client: 'x' }, count: 'none' }] });
    expect(resolveCountingPolicy(config, anonymous)).toEqual({ count: 'start' });
    expect(resolveCountingPolicy(config, { client: 'x', userAgent: null })).toEqual({ count: 'none' });
  });

  const invalid: [string, unknown][] = [
    ['malformed JSON', '{not json'],
    ['a JSON string that is not an object', '"start"'],
    ['an array', []],
    ['an unknown count', { default: { count: 'sometimes' } }],
    ['a zero window', { default: { window_seconds: 0 } }],
    ['a negative window', { default: { window_seconds: -5 } }],
    ['a fractional window', { default: { window_seconds: 1.5 } }],
    ['a window longer than 31 days', { default: { window_seconds: 31 * 86400 + 1 } }],
    ['a window given as a string', { default: { window_seconds: '60' } }],
    ['a non-boolean partial', { default: { partial: 'yes' } }],
    ['an unknown top-level key', { defaults: { count: 'every' } }],
    ['an unknown policy key', { default: { count: 'every', window: 60 } }],
    ['a client name on the default', { default: { client: 'x' } }],
    ['a rule without match', { rules: [{ count: 'none' }] }],
    ['a rule with an empty match', { rules: [{ match: {}, count: 'none' }] }],
    ['a rule with an unknown match key', { rules: [{ match: { ip: '1.2.3.4' }, count: 'none' }] }],
    ['a rule with an empty pattern', { rules: [{ match: { client: '' }, count: 'none' }] }],
    ['a rule with an invalid client name', { rules: [{ match: { user_agent: 'x' }, client: 'has space' }] }],
    ['rules that are not an array', { rules: { match: { client: 'x' } } }],
  ];

  it.each(invalid)('falls back to the built-in policy and logs for %s', (_label, raw) => {
    const logged = vi.spyOn(console, 'error').mockImplementation(() => {});
    const config = parseCountingConfig(raw);
    expect(config.rules).toEqual([]);
    expect(resolveCountingPolicy(config, anonymous)).toEqual({ count: 'start' });
    expect(logged).toHaveBeenCalledTimes(1);
    expect(String(logged.mock.calls[0][0])).toContain('DOWNLOADS_COUNTING');
  });

  it('accepts the longest allowed window', () => {
    const config = parseCountingConfig({ default: { window_seconds: 31 * 86400 } });
    expect(resolveCountingPolicy(config, anonymous).windowSeconds).toBe(31 * 86400);
  });

  it('rejects the whole configuration when one rule is invalid', () => {
    vi.spyOn(console, 'error').mockImplementation(() => {});
    const config = parseCountingConfig({
      default: { count: 'every' },
      rules: [{ match: { client: 'ok' }, count: 'none' }, { match: { client: 'bad' }, count: 'nope' }],
    });
    expect(resolveCountingPolicy(config, { client: 'ok', userAgent: null })).toEqual({ count: 'start' });
  });
});

describe('getCountingConfig', () => {
  it('parses a value once and reuses the result', () => {
    const env = { DOWNLOADS_COUNTING: { default: { count: 'every' } } };
    const first = getCountingConfig(env);
    expect(getCountingConfig(env)).toBe(first);
    expect(first.default.count).toBe('every');
  });

  it('parses again when the value changes', () => {
    const first = getCountingConfig({ DOWNLOADS_COUNTING: '{"default":{"count":"none"}}' });
    const second = getCountingConfig({ DOWNLOADS_COUNTING: '{"default":{"count":"every"}}' });
    expect(first.default.count).toBe('none');
    expect(second.default.count).toBe('every');
  });

  it('reuses the result for an equal string', () => {
    const first = getCountingConfig({ DOWNLOADS_COUNTING: '{"default":{"count":"none"}}' });
    expect(getCountingConfig({ DOWNLOADS_COUNTING: '{"default":{"count":"none"}}' })).toBe(first);
  });

  it('returns the built-in policy for an environment without the variable', () => {
    expect(getCountingConfig({}).default).toEqual({ count: 'start' });
  });
});

describe('resolveCountingPolicy', () => {
  const config = parseCountingConfig({
    default: { count: 'start', window_seconds: 300 },
    rules: [
      { match: { client: 'app-beta-*' }, count: 'none' },
      { match: { client: 'app-*' }, count: 'every' },
      { match: { client: 'combo', user_agent: 'Tool/*' }, count: 'none' },
      { match: { user_agent: 'rclone/*' }, client: 'rclone', partial: false },
      { match: { user_agent: 'curl/*' }, window_seconds: 60 },
      { match: { user_agent: '*' }, client: 'other' },
    ],
  });

  it('returns the default when no rule matches', () => {
    const noCatchAll = parseCountingConfig({ default: { count: 'every' }, rules: [{ match: { client: 'x' }, count: 'none' }] });
    expect(resolveCountingPolicy(noCatchAll, { client: 'y', userAgent: 'z' })).toEqual({ count: 'every' });
  });

  it('applies the first matching rule', () => {
    expect(resolveCountingPolicy(config, { client: 'app-beta-1', userAgent: null }).count).toBe('none');
    expect(resolveCountingPolicy(config, { client: 'app-web', userAgent: null }).count).toBe('every');
  });

  it('completes a rule with the fields of the default', () => {
    expect(resolveCountingPolicy(config, { client: 'app-web', userAgent: null })).toEqual({ count: 'every', windowSeconds: 300 });
    expect(resolveCountingPolicy(config, { client: null, userAgent: 'rclone/v1.70' })).toEqual({
      count: 'start',
      windowSeconds: 300,
      partial: false,
      client: 'rclone',
    });
  });

  it('lets a rule override a field of the default', () => {
    expect(resolveCountingPolicy(config, { client: null, userAgent: 'curl/8.5.0' })).toEqual({ count: 'start', windowSeconds: 60 });
  });

  it('requires both patterns of a rule to match', () => {
    expect(resolveCountingPolicy(config, { client: 'combo', userAgent: 'Tool/1.0' }).count).toBe('none');
    // Only one of the two matches: the rule is skipped and the catch-all applies.
    expect(resolveCountingPolicy(config, { client: 'combo', userAgent: 'Other/1.0' })).toEqual({
      count: 'start',
      windowSeconds: 300,
      client: 'other',
    });
    expect(resolveCountingPolicy(config, { client: 'different', userAgent: 'Tool/1.0' }).client).toBe('other');
  });

  it('never matches a client rule when the request has no client', () => {
    const onlyClient = parseCountingConfig({ rules: [{ match: { client: '*' }, count: 'none' }] });
    expect(resolveCountingPolicy(onlyClient, { client: null, userAgent: 'anything' }).count).toBe('start');
    expect(resolveCountingPolicy(onlyClient, { client: 'x', userAgent: null }).count).toBe('none');
  });

  it('matches a missing User-Agent as an empty string', () => {
    expect(resolveCountingPolicy(config, anonymous).client).toBe('other');
    const specific = parseCountingConfig({ rules: [{ match: { user_agent: 'curl/*' }, count: 'none' }] });
    expect(resolveCountingPolicy(specific, anonymous).count).toBe('start');
  });

  it('does not leak one rule into the next request', () => {
    resolveCountingPolicy(config, { client: null, userAgent: 'rclone/v1.70' });
    expect(resolveCountingPolicy(config, { client: null, userAgent: 'curl/8.5.0' })).toEqual({ count: 'start', windowSeconds: 60 });
  });
});

describe('shouldCount', () => {
  it('counts nothing with "none"', () => {
    expect(shouldCount('none', null)).toBe(false);
    expect(shouldCount('none', { start: 0, end: 9 })).toBe(false);
  });

  it('counts every request with "every"', () => {
    expect(shouldCount('every', null)).toBe(true);
    expect(shouldCount('every', { start: 0, end: 9 })).toBe(true);
    expect(shouldCount('every', { start: 500, end: 999 })).toBe(true);
  });

  it('counts a full request or a range from byte 0 with "start"', () => {
    expect(shouldCount('start', null)).toBe(true);
    expect(shouldCount('start', { start: 0, end: 9 })).toBe(true);
    expect(shouldCount('start', { start: 1, end: 9 })).toBe(false);
    expect(shouldCount('start', { start: 500, end: 999 })).toBe(false);
  });
});

describe('isPartial', () => {
  it('is false when the whole object is served without a range', () => {
    expect(isPartial(null, 100)).toBe(false);
  });

  it('is false for a range covering the whole object', () => {
    expect(isPartial({ start: 0, end: 99 }, 100)).toBe(false);
  });

  it('is true for a range that stops early', () => {
    expect(isPartial({ start: 0, end: 98 }, 100)).toBe(true);
    expect(isPartial({ start: 0, end: 0 }, 100)).toBe(true);
  });

  it('is true for a range that starts late', () => {
    expect(isPartial({ start: 1, end: 99 }, 100)).toBe(true);
    expect(isPartial({ start: 95, end: 99 }, 100)).toBe(true);
  });

  it('is true for a range in the middle', () => {
    expect(isPartial({ start: 10, end: 20 }, 100)).toBe(true);
  });
});

describe('sanitizeClient', () => {
  it.each(['osm-bypass-web', 'rclone', 'a', 'Tool_2.1', '9lives', 'x'.repeat(64)])('accepts %s', (value) => {
    expect(sanitizeClient(value)).toBe(value);
  });

  it.each([
    ['an empty value', ''],
    ['a value longer than 64 characters', 'x'.repeat(65)],
    ['a leading dash', '-tool'],
    ['a leading dot', '.tool'],
    ['a space', 'my tool'],
    ['a slash', 'tool/1.0'],
    ['markup', '<script>'],
    ['a quote', "tool'"],
    ['a non-ASCII letter', 'outil-é'],
    ['a line break', 'tool\nx'],
  ])('rejects %s', (_label, value) => {
    expect(sanitizeClient(value)).toBeNull();
  });

  it('returns null when the parameter is absent', () => {
    expect(sanitizeClient(undefined)).toBeNull();
    expect(sanitizeClient(null)).toBeNull();
  });
});

describe('first_chunk_min_bytes', () => {
  it('is accepted on the default and on a rule', () => {
    const config = parseCountingConfig({
      default: { first_chunk_min_bytes: 1048576 },
      rules: [{ match: { client: 'small-chunks' }, first_chunk_min_bytes: 65536 }],
    });
    expect(resolveCountingPolicy(config, anonymous)).toEqual({ count: 'start', firstChunkMinBytes: 1048576 });
    expect(resolveCountingPolicy(config, { client: 'small-chunks', userAgent: null })).toEqual({
      count: 'start',
      firstChunkMinBytes: 65536,
    });
  });

  it('is absent unless configured', () => {
    expect(resolveCountingPolicy(parseCountingConfig({ default: { count: 'every' } }), anonymous).firstChunkMinBytes).toBeUndefined();
  });

  it.each([
    ['zero', 0],
    ['a negative size', -1],
    ['a fractional size', 1.5],
    ['a size given as a string', '1048576'],
  ])('rejects %s', (_label, value) => {
    const logged = vi.spyOn(console, 'error').mockImplementation(() => {});
    const config = parseCountingConfig({ default: { count: 'every', first_chunk_min_bytes: value } });
    expect(resolveCountingPolicy(config, anonymous)).toEqual({ count: 'start' });
    expect(logged).toHaveBeenCalledTimes(1);
  });
});

describe('isPartial with a first-chunk size', () => {
  const size = 1000;

  it('takes a range from byte 0 of at least that size as a full download', () => {
    expect(isPartial({ start: 0, end: 99 }, size, 100)).toBe(false);
    expect(isPartial({ start: 0, end: 499 }, size, 100)).toBe(false);
  });

  it('keeps a shorter range from byte 0 partial', () => {
    expect(isPartial({ start: 0, end: 98 }, size, 100)).toBe(true);
    expect(isPartial({ start: 0, end: 0 }, size, 100)).toBe(true);
  });

  it('keeps a range that does not start at byte 0 partial, whatever its size', () => {
    expect(isPartial({ start: 1, end: 999 }, size, 100)).toBe(true);
    expect(isPartial({ start: 500, end: 999 }, size, 100)).toBe(true);
  });

  it('does not change a request for the whole object', () => {
    expect(isPartial(null, size, 100)).toBe(false);
    expect(isPartial({ start: 0, end: 999 }, size, 100)).toBe(false);
    // An object smaller than the first-chunk size, read entirely or not.
    expect(isPartial({ start: 0, end: 49 }, 50, 100)).toBe(false);
    expect(isPartial({ start: 0, end: 48 }, 50, 100)).toBe(true);
  });

  it('applies no size rule when none is given', () => {
    expect(isPartial({ start: 0, end: 998 }, size)).toBe(true);
    expect(isPartial({ start: 0, end: 998 }, size, undefined)).toBe(true);
  });
});
