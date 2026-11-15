import { describe, it, expect } from 'vitest';
import { sanitizeCountry } from '../country';

describe('sanitizeCountry', () => {
  it.each(['FR', 'DE', 'US', 'GB', 'ZZ'])('keeps %s', (code) => {
    expect(sanitizeCountry(code)).toBe(code);
  });

  it('upper-cases the code', () => {
    expect(sanitizeCountry('fr')).toBe('FR');
    expect(sanitizeCountry('Fr')).toBe('FR');
  });

  it('treats what Cloudflare reports for an unknown country or Tor as no country', () => {
    expect(sanitizeCountry('XX')).toBeNull();
    expect(sanitizeCountry('xx')).toBeNull();
    expect(sanitizeCountry('T1')).toBeNull();
  });

  it.each([
    ['an empty value', ''],
    ['one letter', 'F'],
    ['three letters', 'FRA'],
    ['digits', '25'],
    ['a name', 'France'],
    ['surrounding spaces', ' FR'],
    ['a non-ASCII letter', 'FÉ'],
    ['markup', '<b'],
  ])('rejects %s', (_label, value) => {
    expect(sanitizeCountry(value)).toBeNull();
  });

  it('returns null when absent', () => {
    expect(sanitizeCountry(undefined)).toBeNull();
    expect(sanitizeCountry(null)).toBeNull();
  });
});
