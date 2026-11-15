/** An ISO 3166-1 alpha-2 country code, in either case. */
export const COUNTRY_PATTERN = /^[A-Za-z]{2}$/;

/**
 * A country code as it is stored: two upper-case letters, or null when the
 * value is absent or is not a country. Cloudflare reports "XX" when it does not
 * know the country and "T1" for Tor; neither is one.
 */
export function sanitizeCountry(value: string | null | undefined): string | null {
  if (!value || !COUNTRY_PATTERN.test(value)) return null;
  const code = value.toUpperCase();
  return code === 'XX' ? null : code;
}
