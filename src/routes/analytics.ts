import { Context, Hono } from 'hono';
import type { AnalyticsScale, Env, Variables } from '../types';
import {
  getTimeSeries,
  getGroupedTimeSeries,
  getSummary,
  getDownloadsByIp,
  getUserAgentStats,
  getClientStats,
  getCountryStats,
  getTopFiles,
  getFileDownloadCounts,
} from '../db/downloads';
import type { FileFilter } from '../db/downloads';
import { parseLimit } from '../db/queries';
import { Errors, validationError } from '../errors';
import { analyticsParamsSchema, downloadFilterSchema } from '../validation';
import type { AnalyticsParamsInput } from '../validation';
import { getIpHashSecret, hashIpFor } from '../ip-hash';
import { sanitizeCountry } from '../country';

const app = new Hono<{ Bindings: Env; Variables: Variables }>();

function getAnalyticsParams(c: Context) {
  return {
    start: c.req.query('start'),
    end: c.req.query('end'),
    scale: c.req.query('scale'),
    bucket: c.req.query('bucket'),
    remote_path: c.req.query('remote_path'),
    remote_filename: c.req.query('remote_filename'),
    remote_version: c.req.query('remote_version'),
    category: c.req.query('category'),
    subcategory: c.req.query('subcategory'),
    entity: c.req.query('entity'),
    tags: c.req.query('tags'),
    ip: c.req.query('ip'),
    client: c.req.query('client'),
    user_agent: c.req.query('user_agent'),
    partial: c.req.query('partial'),
    country: c.req.query('country'),
    group_by: c.req.query('group_by'),
    limit: c.req.query('limit'),
    offset: c.req.query('offset'),
  };
}

/**
 * The file and download filters shared by every aggregate endpoint. A deployment
 * that hashes IP addresses counts unique clients on the hash.
 */
function toFileFilter(data: AnalyticsParamsInput, env: Env): FileFilter {
  return {
    uniqueByHash: getIpHashSecret(env) !== null,
    bucket: data.bucket,
    remote_path: data.remote_path,
    remote_filename: data.remote_filename,
    remote_version: data.remote_version,
    category: data.category,
    subcategory: data.subcategory,
    entity: data.entity,
    tags: data.tags,
    client: data.client,
    user_agent: data.user_agent,
    partial: data.partial === undefined ? undefined : data.partial === 'true',
    country: sanitizeCountry(data.country) ?? undefined,
  };
}

function setCacheHeaders(c: Context<{ Bindings: Env; Variables: Variables }>): void {
  const globalMaxAge = parseInt(c.env.CACHE_MAX_AGE || '60', 10);
  if (globalMaxAge < 0 || c.req.query('cache') === 'false') {
    c.header('Cache-Control', 'no-store');
    return;
  }
  c.header('Cache-Control', `public, max-age=${globalMaxAge}`);
}

// Get time series data
app.get('/timeseries', async (c) => {
  const params = getAnalyticsParams(c);
  const parsed = analyticsParamsSchema.safeParse(params);

  if (!parsed.success) {
    return c.json(validationError(parsed.error.flatten().fieldErrors), 400);
  }

  const { start, end, scale, group_by, limit } = parsed.data;
  const period = { start: parseInt(start, 10), end: parseInt(end, 10) };
  const itemsLimit = parseLimit(limit, 100, 1000);

  // Broken down by client label, User-Agent or country instead of by file
  if (group_by !== undefined && group_by !== 'file') {
    const data = await getGroupedTimeSeries(
      c.get('db'),
      period.start,
      period.end,
      (scale || 'day') as AnalyticsScale,
      toFileFilter(parsed.data, c.env),
      group_by,
      itemsLimit
    );

    setCacheHeaders(c);
    return c.json({ buckets: data, period, scale: scale || 'day', group_by });
  }

  const data = await getTimeSeries(
    c.get('db'),
    period.start,
    period.end,
    (scale || 'day') as AnalyticsScale,
    toFileFilter(parsed.data, c.env),
    itemsLimit
  );

  setCacheHeaders(c);
  return c.json({
    buckets: data,
    period,
    scale: scale || 'day',
  });
});

// Get summary stats
app.get('/summary', async (c) => {
  const params = getAnalyticsParams(c);
  const parsed = analyticsParamsSchema.safeParse(params);

  if (!parsed.success) {
    return c.json(validationError(parsed.error.flatten().fieldErrors), 400);
  }

  const { start, end } = parsed.data;
  const summary = await getSummary(
    c.get('db'),
    parseInt(start, 10),
    parseInt(end, 10),
    toFileFilter(parsed.data, c.env)
  );

  setCacheHeaders(c);
  return c.json(summary);
});

// Get downloads by IP
app.get('/by-ip', async (c) => {
  const params = getAnalyticsParams(c);
  const parsed = analyticsParamsSchema.safeParse(params);

  if (!parsed.success) {
    return c.json(validationError(parsed.error.flatten().fieldErrors), 400);
  }

  const { start, end, ip, limit, offset } = parsed.data;

  if (!ip) {
    return c.json(validationError({ ip: ['ip parameter is required'] }), 400);
  }

  const result = await getDownloadsByIp(
    c.get('db'),
    ip,
    parseInt(start, 10),
    parseInt(end, 10),
    parseLimit(limit, 100, 1000),
    parseInt(offset || '0', 10),
    await hashIpFor(c.env, ip)
  );

  setCacheHeaders(c);
  return c.json(result);
});

// Get user agent stats
app.get('/user-agents', async (c) => {
  const params = getAnalyticsParams(c);
  const parsed = analyticsParamsSchema.safeParse(params);

  if (!parsed.success) {
    return c.json(validationError(parsed.error.flatten().fieldErrors), 400);
  }

  const { start, end, limit } = parsed.data;
  const data = await getUserAgentStats(
    c.get('db'),
    parseInt(start, 10),
    parseInt(end, 10),
    toFileFilter(parsed.data, c.env),
    parseLimit(limit, 20, 100)
  );

  setCacheHeaders(c);
  return c.json({
    user_agents: data,
    period: { start: parseInt(start, 10), end: parseInt(end, 10) },
  });
});

// Get client stats (downloads per client label)
app.get('/clients', async (c) => {
  const params = getAnalyticsParams(c);
  const parsed = analyticsParamsSchema.safeParse(params);

  if (!parsed.success) {
    return c.json(validationError(parsed.error.flatten().fieldErrors), 400);
  }

  const { start, end, limit } = parsed.data;
  const data = await getClientStats(
    c.get('db'),
    parseInt(start, 10),
    parseInt(end, 10),
    toFileFilter(parsed.data, c.env),
    parseLimit(limit, 20, 100)
  );

  setCacheHeaders(c);
  return c.json({
    clients: data,
    period: { start: parseInt(start, 10), end: parseInt(end, 10) },
  });
});

// Get country stats (downloads per country of the client)
app.get('/countries', async (c) => {
  const params = getAnalyticsParams(c);
  const parsed = analyticsParamsSchema.safeParse(params);

  if (!parsed.success) {
    return c.json(validationError(parsed.error.flatten().fieldErrors), 400);
  }

  const { start, end, limit } = parsed.data;
  const data = await getCountryStats(
    c.get('db'),
    parseInt(start, 10),
    parseInt(end, 10),
    toFileFilter(parsed.data, c.env),
    parseLimit(limit, 250, 250)
  );

  setCacheHeaders(c);
  return c.json({
    countries: data,
    period: { start: parseInt(start, 10), end: parseInt(end, 10) },
  });
});

// Get top files by downloads
app.get('/top-files', async (c) => {
  const params = getAnalyticsParams(c);
  const parsed = analyticsParamsSchema.safeParse(params);

  if (!parsed.success) {
    return c.json(validationError(parsed.error.flatten().fieldErrors), 400);
  }

  const sortBy = c.req.query('sort_by') || 'downloads';
  if (sortBy !== 'downloads' && sortBy !== 'unique_downloads') {
    return c.json(validationError({ sort_by: ['sort_by must be downloads or unique_downloads'] }), 400);
  }

  const { start, end, limit, offset } = parsed.data;

  const result = await getTopFiles(
    c.get('db'),
    parseInt(start, 10),
    parseInt(end, 10),
    toFileFilter(parsed.data, c.env),
    sortBy,
    parseLimit(limit, 100, 1000),
    parseInt(offset || '0', 10)
  );

  setCacheHeaders(c);
  return c.json(result);
});

// Get download counts for a single file
app.get('/file/:id/downloads', async (c) => {
  const start = c.req.query('start');
  const end = c.req.query('end');
  const scale = c.req.query('scale') || 'day';

  if (!start || !end || !/^\d+$/.test(start) || !/^\d+$/.test(end)) {
    return c.json(validationError({ start: ['start and end are required (unix ms timestamps)'] }), 400);
  }

  if (!['hour', 'day', 'month'].includes(scale)) {
    return c.json(validationError({ scale: ['scale must be hour, day, or month'] }), 400);
  }

  const startNum = parseInt(start, 10);
  const endNum = parseInt(end, 10);

  if (startNum > endNum) {
    return c.json(validationError({ start: ['start must be less than or equal to end'] }), 400);
  }

  const filters = downloadFilterSchema.safeParse({
    client: c.req.query('client'),
    user_agent: c.req.query('user_agent'),
    partial: c.req.query('partial'),
    country: c.req.query('country'),
  });
  if (!filters.success) {
    return c.json(validationError(filters.error.flatten().fieldErrors), 400);
  }

  const result = await getFileDownloadCounts(
    c.get('db'),
    c.req.param('id'),
    startNum,
    endNum,
    scale as AnalyticsScale,
    {
      client: filters.data.client,
      user_agent: filters.data.user_agent,
      partial: filters.data.partial === undefined ? undefined : filters.data.partial === 'true',
      country: sanitizeCountry(filters.data.country) ?? undefined,
      uniqueByHash: getIpHashSecret(c.env) !== null,
    }
  );

  if (!result) {
    return c.json(Errors.FILE_NOT_FOUND, 404);
  }

  setCacheHeaders(c);
  return c.json(result);
});

export default app;
