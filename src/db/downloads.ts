import type {
  CreateDownloadInput,
  DownloadRecord,
  AnalyticsScale,
  TimeSeriesBucket,
  FileDownloadStats,
  AnalyticsSummary,
  DownloadsByIpResult,
  UserAgentStats,
  ClientStats,
  CountryStats,
  AnalyticsGroupBy,
  GroupedTimeSeriesBucket,
} from '../types';

// ============================================================================
// Cleanup / TTL
// ============================================================================

export async function cleanupOldDownloads(db: D1Database, retentionDays: number): Promise<number> {
  const cutoff = Date.now() - (retentionDays * 24 * 60 * 60 * 1000);
  const result = await db.prepare('DELETE FROM file_downloads WHERE downloaded_at < ?').bind(cutoff).run();
  return result.meta.changes;
}

// ============================================================================
// Helpers
// ============================================================================

function computeBuckets(downloadedAt: number) {
  const date = new Date(downloadedAt);
  return {
    hour_bucket: Math.floor(downloadedAt / 3600000) * 3600000,
    day_bucket: Math.floor(downloadedAt / 86400000) * 86400000,
    month_bucket: date.getUTCFullYear() * 100 + (date.getUTCMonth() + 1),
  };
}

function getBucketColumn(scale: AnalyticsScale): string {
  switch (scale) {
    case 'hour': return 'hour_bucket';
    case 'day': return 'day_bucket';
    case 'month': return 'month_bucket';
  }
}

/** Filters on the download itself; they need the columns added by migration 0003. */
export interface DownloadFilter {
  client?: string;
  user_agent?: string;
  partial?: boolean;
  /** ISO 3166-1 alpha-2 code, upper case; needs the column added by migration 0005. */
  country?: string;
  /**
   * Count unique clients on the keyed hash of the IP address rather than on the
   * address, so that downloads whose address was removed still count. Set by a
   * deployment that hashes addresses; it needs the column added by migration 0004.
   */
  uniqueByHash?: boolean;
}

/** The expression unique clients are counted on, for `file_downloads` under the given column prefix. */
function uniqueKey(filter: DownloadFilter, prefix: string): string {
  return filter.uniqueByHash ? `COALESCE(${prefix}ip_hash, ${prefix}ip_address)` : `${prefix}ip_address`;
}

export interface FileFilter extends DownloadFilter {
  bucket?: string;
  remote_path?: string;
  remote_filename?: string;
  remote_version?: string;
  category?: string;
  subcategory?: string;
  entity?: string;
  tags?: string;
}

/** Conditions for the download filters, on `file_downloads` under the given column prefix. */
function buildDownloadConditions(filter: DownloadFilter, prefix: string): { conditions: string[]; values: unknown[] } {
  const conditions: string[] = [];
  const values: unknown[] = [];

  if (filter.client) {
    conditions.push(`${prefix}client = ?`);
    values.push(filter.client);
  }
  if (filter.user_agent) {
    conditions.push(`${prefix}user_agent = ?`);
    values.push(filter.user_agent);
  }
  if (filter.partial !== undefined) {
    conditions.push(`${prefix}partial = ?`);
    values.push(filter.partial ? 1 : 0);
  }
  if (filter.country) {
    conditions.push(`${prefix}country = ?`);
    values.push(filter.country);
  }

  return { conditions, values };
}

function toBucketValue(timestamp: number, scale: AnalyticsScale): number {
  if (scale === 'month') {
    const date = new Date(timestamp);
    return date.getUTCFullYear() * 100 + (date.getUTCMonth() + 1);
  }
  const size = scale === 'hour' ? 3600000 : 86400000;
  return Math.floor(timestamp / size) * size;
}

function buildFileConditions(filter: FileFilter): { conditions: string[]; values: unknown[]; needsFileJoin: boolean } {
  const conditions: string[] = [];
  const values: unknown[] = [];
  let needsFileJoin = false;

  if (filter.bucket) {
    conditions.push('d.bucket = ?');
    values.push(filter.bucket);
  }
  if (filter.remote_path) {
    conditions.push('d.remote_path = ?');
    values.push(filter.remote_path);
  }
  if (filter.remote_filename) {
    conditions.push('d.remote_filename = ?');
    values.push(filter.remote_filename);
  }
  if (filter.remote_version) {
    conditions.push('d.remote_version = ?');
    values.push(filter.remote_version);
  }

  const download = buildDownloadConditions(filter, 'd.');
  conditions.push(...download.conditions);
  values.push(...download.values);

  // File metadata filters (require JOIN with files table)
  if (filter.category) {
    conditions.push('f.category = ?');
    values.push(filter.category);
    needsFileJoin = true;
  }
  if (filter.subcategory) {
    conditions.push('f.subcategory = ?');
    values.push(filter.subcategory);
    needsFileJoin = true;
  }
  if (filter.entity) {
    conditions.push('f.entity = ?');
    values.push(filter.entity);
    needsFileJoin = true;
  }
  if (filter.tags) {
    const tagList = filter.tags.split(',').map(t => t.trim());
    const placeholders = tagList.map(() => '?').join(', ');
    conditions.push(`f.id IN (
      SELECT file_id FROM file_tags
      WHERE tag IN (${placeholders})
      GROUP BY file_id
      HAVING COUNT(DISTINCT tag) = ?
    )`);
    values.push(...tagList, tagList.length);
    needsFileJoin = true;
  }

  return { conditions, values, needsFileJoin };
}

function buildFromClause(needsFileJoin: boolean): string {
  if (needsFileJoin) {
    return `file_downloads d
    INNER JOIN files f ON f.bucket = d.bucket
      AND f.remote_path = d.remote_path
      AND f.remote_filename = d.remote_filename
      AND f.remote_version IS d.remote_version`;
  }
  return 'file_downloads d';
}

// ============================================================================
// Create Download
// ============================================================================

// The columns of each schema generation, oldest first. A download is written
// with the newest set the database accepts, so a deployment that upgraded the
// library before running a migration keeps recording downloads.
const BASE_DOWNLOAD_COLUMNS = [
  'id', 'bucket', 'remote_path', 'remote_filename', 'remote_version', 'ip_address', 'user_agent',
  'downloaded_at', 'hour_bucket', 'day_bucket', 'month_bucket',
] as const;
const DOWNLOAD_COLUMNS_0003 = [...BASE_DOWNLOAD_COLUMNS, 'client', 'partial', 'bytes'] as const;

/**
 * The column sets to try for a download, newest schema first: each one leaves
 * out what the migration before it added. A column is only tried when the
 * download has a value for it, so a deployment that does not hash addresses, or
 * is not told the country, never depends on the migration that adds the column.
 */
function candidateColumns(withHash: boolean, withCountry: boolean): readonly string[][] {
  const candidates: string[][] = [];
  if (withCountry) candidates.push([...DOWNLOAD_COLUMNS_0003, ...(withHash ? ['ip_hash'] : []), 'country']); // 0005
  if (withHash) candidates.push([...DOWNLOAD_COLUMNS_0003, 'ip_hash']); // 0004
  candidates.push([...DOWNLOAD_COLUMNS_0003]); // 0003
  candidates.push([...BASE_DOWNLOAD_COLUMNS]);
  return candidates;
}

const DAY_MS = 86400000;

/** D1 rejected a statement because the schema predates the migration that added a column. */
export function isMissingColumnError(error: unknown): boolean {
  const message = error instanceof Error ? error.message : String(error);
  return /no such column|has no column named/i.test(message);
}

let warnedOutdatedSchema = false;

/**
 * Inserts one download row and reports whether it was written. With a window,
 * the insert and the check for an earlier row from the same client, for the
 * same file and of the same full/partial class are one statement, so concurrent
 * requests cannot each pass the check. The client is its IP hash when the row
 * carries one, so the check still works once addresses have been removed.
 */
async function insertDownload(
  db: D1Database,
  row: Record<string, unknown>,
  columns: readonly string[],
  windowSeconds: number | undefined,
): Promise<boolean> {
  const values = columns.map((column) => row[column]);
  const placeholders = columns.map(() => '?').join(', ');

  if (windowSeconds === undefined) {
    const result = await db.prepare(`
      INSERT INTO file_downloads (${columns.join(', ')})
      VALUES (${placeholders})
    `).bind(...values).run();
    return result.meta.changes > 0;
  }

  const cutoff = (row.downloaded_at as number) - windowSeconds * 1000;
  const hasPartial = columns.includes('partial');
  const clientColumn = columns.includes('ip_hash') && row.ip_hash != null ? 'ip_hash' : 'ip_address';
  // The client column and day_bucket lead the condition, so idx_downloads_ip_day
  // or idx_downloads_ip_hash_day serves the lookup.
  const result = await db.prepare(`
    INSERT INTO file_downloads (${columns.join(', ')})
    SELECT ${placeholders}
    WHERE NOT EXISTS (
      SELECT 1 FROM file_downloads
      WHERE ${clientColumn} = ? AND day_bucket >= ? AND downloaded_at > ?
        AND bucket = ? AND remote_path = ? AND remote_filename = ? AND remote_version IS ?
        ${hasPartial ? 'AND partial = ?' : ''}
    )
  `).bind(
    ...values,
    row[clientColumn],
    Math.floor(cutoff / DAY_MS) * DAY_MS,
    cutoff,
    row.bucket,
    row.remote_path,
    row.remote_filename,
    row.remote_version,
    ...(hasPartial ? [row.partial] : []),
  ).run();
  return result.meta.changes > 0;
}

/**
 * Records a download. With `windowSeconds`, nothing is written and null is
 * returned when the same client already has a download of the same file and
 * full/partial class within that window. `ipHash` is the keyed hash of the
 * address, for a deployment that hashes addresses; with `keepAddress: false`
 * the hash is stored alone and the address is never written.
 *
 * A database that has not run the latest migrations is still written to,
 * without the columns it lacks.
 */
export async function recordDownload(
  db: D1Database,
  input: CreateDownloadInput,
  options: { windowSeconds?: number; ipHash?: string | null; keepAddress?: boolean } = {},
): Promise<DownloadRecord | null> {
  const downloadedAt = Date.now();
  const record: DownloadRecord = {
    id: crypto.randomUUID(),
    bucket: input.bucket,
    remote_path: input.remote_path,
    remote_filename: input.remote_filename,
    remote_version: input.remote_version ?? null,
    ip_address: input.ip_address,
    user_agent: input.user_agent ?? null,
    downloaded_at: downloadedAt,
    ...computeBuckets(downloadedAt),
    client: input.client ?? null,
    partial: input.partial ?? false,
    bytes: input.bytes ?? null,
    country: input.country ?? null,
  };
  const row: Record<string, unknown> = { ...record, partial: record.partial ? 1 : 0, ip_hash: options.ipHash ?? null };

  const generations = candidateColumns(options.ipHash != null, record.country !== null);

  for (const [index, columns] of generations.entries()) {
    // The address is only left out of a row that carries its hash: without the
    // hash column it is all that tells clients apart.
    const addressless = options.keepAddress === false && options.ipHash != null && columns.includes('ip_hash');
    let inserted: boolean;
    try {
      inserted = await insertDownload(db, addressless ? { ...row, ip_address: '' } : row, columns, options.windowSeconds);
    } catch (error) {
      if (!isMissingColumnError(error) || index === generations.length - 1) throw error;
      if (!warnedOutdatedSchema) {
        warnedOutdatedSchema = true;
        console.warn('file_downloads predates the latest migration: downloads are recorded without the columns it adds');
      }
      continue;
    }

    if (!columns.includes('client')) {
      record.client = null;
      record.partial = false;
      record.bytes = null;
    }
    if (!columns.includes('country')) record.country = null;
    if (addressless) record.ip_address = '';
    return inserted ? record : null;
  }

  return null;
}

/** Records a download unconditionally. */
export async function createDownload(
  db: D1Database,
  input: CreateDownloadInput,
  options: { ipHash?: string | null; keepAddress?: boolean } = {},
): Promise<DownloadRecord> {
  return (await recordDownload(db, input, options)) as DownloadRecord;
}

// ============================================================================
// Anonymisation
// ============================================================================

export interface AnonymizeResult {
  /** Distinct addresses that were given a hash by this run. */
  hashed_ips: number;
  /** Downloads that were given a hash by this run. */
  hashed_rows: number;
  /** Downloads whose address was removed by this run. */
  anonymized_rows: number;
  /** False when addresses were left without a hash for a later run. */
  complete: boolean;
}

const HASH_BATCH_SIZE = 100;
const MAX_HASH_BATCHES = 50;

/**
 * Gives every download that lacks one the keyed hash of its address, then
 * removes the address from downloads older than `retentionDays` (null keeps
 * every address). An address is only ever removed from a row that has its hash,
 * so unique clients stay countable. Safe to run repeatedly.
 */
export async function anonymizeDownloads(
  db: D1Database,
  hash: (ip: string) => Promise<string>,
  retentionDays: number | null,
): Promise<AnonymizeResult> {
  let hashedIps = 0;
  let hashedRows = 0;
  let complete = false;

  for (let batch = 0; batch < MAX_HASH_BATCHES; batch++) {
    const pending = await db.prepare(`
      SELECT DISTINCT ip_address FROM file_downloads
      WHERE ip_hash IS NULL AND ip_address != ''
      LIMIT ?
    `).bind(HASH_BATCH_SIZE).all<{ ip_address: string }>();

    if (pending.results.length === 0) {
      complete = true;
      break;
    }

    const updates = await Promise.all(pending.results.map(async ({ ip_address }) =>
      db.prepare('UPDATE file_downloads SET ip_hash = ? WHERE ip_address = ? AND ip_hash IS NULL')
        .bind(await hash(ip_address), ip_address)
    ));
    const results = await db.batch(updates);
    hashedIps += pending.results.length;
    hashedRows += results.reduce((sum, result) => sum + result.meta.changes, 0);
  }

  let anonymizedRows = 0;
  if (retentionDays !== null) {
    const cutoff = Date.now() - retentionDays * DAY_MS;
    const result = await db.prepare(`
      UPDATE file_downloads SET ip_address = ''
      WHERE downloaded_at < ? AND ip_hash IS NOT NULL AND ip_address != ''
    `).bind(cutoff).run();
    anonymizedRows = result.meta.changes;
  }

  return { hashed_ips: hashedIps, hashed_rows: hashedRows, anonymized_rows: anonymizedRows, complete };
}

// ============================================================================
// Time Series
// ============================================================================

export async function getTimeSeries(
  db: D1Database,
  start: number,
  end: number,
  scale: AnalyticsScale,
  filter: FileFilter,
  filesLimit: number = 100
): Promise<TimeSeriesBucket[]> {
  const bucketCol = getBucketColumn(scale);
  const { conditions, values, needsFileJoin } = buildFileConditions(filter);

  // Add time range condition based on scale
  conditions.push(`d.${bucketCol} >= ?`);
  conditions.push(`d.${bucketCol} <= ?`);

  // Convert start/end to bucket values for the scale
  const startBucket = scale === 'month'
    ? new Date(start).getUTCFullYear() * 100 + (new Date(start).getUTCMonth() + 1)
    : scale === 'hour'
      ? Math.floor(start / 3600000) * 3600000
      : Math.floor(start / 86400000) * 86400000;

  const endBucket = scale === 'month'
    ? new Date(end).getUTCFullYear() * 100 + (new Date(end).getUTCMonth() + 1)
    : scale === 'hour'
      ? Math.floor(end / 3600000) * 3600000
      : Math.floor(end / 86400000) * 86400000;

  values.push(startBucket, endBucket);

  const whereClause = conditions.length > 0 ? `WHERE ${conditions.join(' AND ')}` : '';
  const fromClause = needsFileJoin
    ? `file_downloads d
    INNER JOIN files f ON f.bucket = d.bucket
      AND f.remote_path = d.remote_path
      AND f.remote_filename = d.remote_filename
      AND f.remote_version IS d.remote_version`
    : `file_downloads d
    LEFT JOIN files f ON f.bucket = d.bucket
      AND f.remote_path = d.remote_path
      AND f.remote_filename = d.remote_filename
      AND f.remote_version IS d.remote_version`;

  // Query per-file stats grouped by time bucket, joined with files to get id
  const query = `
    SELECT
      d.${bucketCol} as time_bucket,
      f.id as file_id,
      d.bucket,
      d.remote_path,
      d.remote_filename,
      d.remote_version,
      COUNT(*) as downloads,
      COUNT(DISTINCT ${uniqueKey(filter, 'd.')}) as unique_downloads
    FROM ${fromClause}
    ${whereClause}
    GROUP BY d.${bucketCol}, d.bucket, d.remote_path, d.remote_filename, d.remote_version
    ORDER BY d.${bucketCol}, downloads DESC
  `;

  const result = await db.prepare(query).bind(...values).all<{
    time_bucket: number;
    file_id: string | null;
    bucket: string;
    remote_path: string;
    remote_filename: string;
    remote_version: string;
    downloads: number;
    unique_downloads: number;
  }>();

  // Group results by time bucket (already sorted by downloads DESC within each bucket)
  const timeBucketMap = new Map<number, { files: FileDownloadStats[]; total: number; unique: number }>();

  for (const row of result.results) {
    if (!timeBucketMap.has(row.time_bucket)) {
      timeBucketMap.set(row.time_bucket, { files: [], total: 0, unique: 0 });
    }
    const timeBucket = timeBucketMap.get(row.time_bucket)!;
    // Always count total downloads, but only keep top N files per bucket
    timeBucket.total += row.downloads;
    if (timeBucket.files.length < filesLimit) {
      timeBucket.files.push({
        id: row.file_id,
        bucket: row.bucket,
        remote_path: row.remote_path,
        remote_filename: row.remote_filename,
        remote_version: row.remote_version,
        downloads: row.downloads,
        unique_downloads: row.unique_downloads,
      });
    }
  }

  // Calculate unique downloads per bucket (need separate query since DISTINCT spans files)
  const uniqueQuery = `
    SELECT d.${bucketCol} as bucket_val, COUNT(DISTINCT ${uniqueKey(filter, 'd.')}) as unique_downloads
    FROM ${fromClause}
    ${whereClause}
    GROUP BY d.${bucketCol}
    ORDER BY d.${bucketCol}
  `;
  const uniqueResult = await db.prepare(uniqueQuery).bind(...values).all<{ bucket_val: number; unique_downloads: number }>();

  for (const row of uniqueResult.results) {
    if (timeBucketMap.has(row.bucket_val)) {
      timeBucketMap.get(row.bucket_val)!.unique = row.unique_downloads;
    }
  }

  // Convert to array
  return Array.from(timeBucketMap.entries())
    .sort(([a], [b]) => a - b)
    .map(([timestamp, data]) => ({
      timestamp,
      files: data.files,
      total_downloads: data.total,
      total_unique_downloads: data.unique,
    }));
}

// ============================================================================
// Summary
// ============================================================================

export async function getSummary(
  db: D1Database,
  start: number,
  end: number,
  filter: FileFilter
): Promise<AnalyticsSummary> {
  const { conditions, values, needsFileJoin } = buildFileConditions(filter);

  conditions.push('d.downloaded_at >= ?');
  conditions.push('d.downloaded_at <= ?');
  values.push(start, end);

  const whereClause = `WHERE ${conditions.join(' AND ')}`;
  const fromClause = buildFromClause(needsFileJoin);

  // Get totals
  const totalsQuery = `
    SELECT COUNT(*) as total, COUNT(DISTINCT ${uniqueKey(filter, 'd.')}) as unique_total
    FROM ${fromClause}
    ${whereClause}
  `;
  const totals = await db.prepare(totalsQuery).bind(...values).first<{ total: number; unique_total: number }>();

  // Get top user agents
  const uaQuery = `
    SELECT d.user_agent, COUNT(*) as downloads
    FROM ${fromClause}
    ${whereClause}
    GROUP BY d.user_agent
    ORDER BY downloads DESC
    LIMIT 10
  `;
  const userAgents = await db.prepare(uaQuery).bind(...values).all<{ user_agent: string | null; downloads: number }>();

  return {
    total_downloads: totals?.total ?? 0,
    unique_downloads: totals?.unique_total ?? 0,
    top_user_agents: userAgents.results
      .filter(ua => ua.user_agent)
      .map(ua => ({ user_agent: ua.user_agent!, downloads: ua.downloads })),
    period: { start, end },
  };
}

// ============================================================================
// By IP
// ============================================================================

export async function getDownloadsByIp(
  db: D1Database,
  ip: string,
  start: number,
  end: number,
  limit: number,
  offset: number,
  ipHash?: string | null
): Promise<DownloadsByIpResult> {
  // With a hash, downloads whose address was removed are found too.
  const conditions = [ipHash ? '(ip_address = ? OR ip_hash = ?)' : 'ip_address = ?', 'downloaded_at >= ?', 'downloaded_at <= ?'];
  const values: unknown[] = ipHash ? [ip, ipHash, start, end] : [ip, start, end];

  const whereClause = `WHERE ${conditions.join(' AND ')}`;

  // Get total count
  const countQuery = `SELECT COUNT(*) as total FROM file_downloads ${whereClause}`;
  const countResult = await db.prepare(countQuery).bind(...values).first<{ total: number }>();

  // Get downloads
  const query = `
    SELECT bucket, remote_path, remote_filename, remote_version, downloaded_at, user_agent
    FROM file_downloads
    ${whereClause}
    ORDER BY downloaded_at DESC
    LIMIT ? OFFSET ?
  `;
  const result = await db.prepare(query).bind(...values, limit, offset).all<{
    bucket: string;
    remote_path: string;
    remote_filename: string;
    remote_version: string;
    downloaded_at: number;
    user_agent: string | null;
  }>();

  return {
    downloads: result.results,
    total: countResult?.total ?? 0,
  };
}

// ============================================================================
// User Agents
// ============================================================================

export async function getUserAgentStats(
  db: D1Database,
  start: number,
  end: number,
  filter: FileFilter,
  limit: number
): Promise<UserAgentStats[]> {
  const { conditions, values, needsFileJoin } = buildFileConditions(filter);

  conditions.push('d.downloaded_at >= ?');
  conditions.push('d.downloaded_at <= ?');
  values.push(start, end);

  const whereClause = `WHERE ${conditions.join(' AND ')}`;
  const fromClause = buildFromClause(needsFileJoin);

  const query = `
    SELECT d.user_agent, COUNT(*) as downloads, COUNT(DISTINCT ${uniqueKey(filter, 'd.')}) as unique_ips
    FROM ${fromClause}
    ${whereClause}
    GROUP BY d.user_agent
    ORDER BY downloads DESC
    LIMIT ?
  `;

  const result = await db.prepare(query).bind(...values, limit).all<{
    user_agent: string | null;
    downloads: number;
    unique_ips: number;
  }>();

  return result.results
    .filter(r => r.user_agent)
    .map(r => ({
      user_agent: r.user_agent!,
      downloads: r.downloads,
      unique_ips: r.unique_ips,
    }));
}

// ============================================================================
// Clients
// ============================================================================

/** Downloads per client label, most downloaded first. Downloads without a label are one entry with a null client. */
export async function getClientStats(
  db: D1Database,
  start: number,
  end: number,
  filter: FileFilter,
  limit: number
): Promise<ClientStats[]> {
  const { conditions, values, needsFileJoin } = buildFileConditions(filter);

  conditions.push('d.downloaded_at >= ?');
  conditions.push('d.downloaded_at <= ?');
  values.push(start, end);

  const whereClause = `WHERE ${conditions.join(' AND ')}`;
  const fromClause = buildFromClause(needsFileJoin);

  const query = `
    SELECT d.client, COUNT(*) as downloads, COUNT(DISTINCT ${uniqueKey(filter, 'd.')}) as unique_ips
    FROM ${fromClause}
    ${whereClause}
    GROUP BY d.client
    ORDER BY downloads DESC, d.client
    LIMIT ?
  `;

  const result = await db.prepare(query).bind(...values, limit).all<ClientStats>();
  return result.results.map(r => ({ client: r.client, downloads: r.downloads, unique_ips: r.unique_ips }));
}

// ============================================================================
// Countries
// ============================================================================

/** Downloads per country, most downloaded first. Downloads whose country is unknown are one entry with a null country. */
export async function getCountryStats(
  db: D1Database,
  start: number,
  end: number,
  filter: FileFilter,
  limit: number
): Promise<CountryStats[]> {
  const { conditions, values, needsFileJoin } = buildFileConditions(filter);

  conditions.push('d.downloaded_at >= ?');
  conditions.push('d.downloaded_at <= ?');
  values.push(start, end);

  const whereClause = `WHERE ${conditions.join(' AND ')}`;
  const fromClause = buildFromClause(needsFileJoin);

  const query = `
    SELECT d.country, COUNT(*) as downloads, COUNT(DISTINCT ${uniqueKey(filter, 'd.')}) as unique_ips
    FROM ${fromClause}
    ${whereClause}
    GROUP BY d.country
    ORDER BY downloads DESC, d.country
    ${limit === -1 ? '' : 'LIMIT ?'}
  `;

  const result = await db.prepare(query).bind(...values, ...(limit === -1 ? [] : [limit])).all<CountryStats>();
  return result.results.map(r => ({ country: r.country, downloads: r.downloads, unique_ips: r.unique_ips }));
}

// ============================================================================
// Time Series by client, User-Agent or country
// ============================================================================

/** Downloads per time bucket, broken down by client label, User-Agent or country instead of by file. */
export async function getGroupedTimeSeries(
  db: D1Database,
  start: number,
  end: number,
  scale: AnalyticsScale,
  filter: FileFilter,
  groupBy: AnalyticsGroupBy,
  groupsLimit: number = 100
): Promise<GroupedTimeSeriesBucket[]> {
  const bucketCol = getBucketColumn(scale);
  const groupCol = { client: 'd.client', user_agent: 'd.user_agent', country: 'd.country' }[groupBy];
  const { conditions, values, needsFileJoin } = buildFileConditions(filter);

  conditions.push(`d.${bucketCol} >= ?`);
  conditions.push(`d.${bucketCol} <= ?`);
  values.push(toBucketValue(start, scale), toBucketValue(end, scale));

  const whereClause = `WHERE ${conditions.join(' AND ')}`;
  const fromClause = buildFromClause(needsFileJoin);

  const groups = await db.prepare(`
    SELECT
      d.${bucketCol} as time_bucket,
      ${groupCol} as group_key,
      COUNT(*) as downloads,
      COUNT(DISTINCT ${uniqueKey(filter, 'd.')}) as unique_downloads
    FROM ${fromClause}
    ${whereClause}
    GROUP BY d.${bucketCol}, ${groupCol}
    ORDER BY d.${bucketCol}, downloads DESC, ${groupCol}
  `).bind(...values).all<{ time_bucket: number; group_key: string | null; downloads: number; unique_downloads: number }>();

  // Distinct IPs span groups, so the per-bucket figure needs its own query.
  const uniques = await db.prepare(`
    SELECT d.${bucketCol} as time_bucket, COUNT(DISTINCT ${uniqueKey(filter, 'd.')}) as unique_downloads
    FROM ${fromClause}
    ${whereClause}
    GROUP BY d.${bucketCol}
  `).bind(...values).all<{ time_bucket: number; unique_downloads: number }>();

  const buckets = new Map<number, GroupedTimeSeriesBucket>();
  for (const row of groups.results) {
    let bucket = buckets.get(row.time_bucket);
    if (!bucket) {
      bucket = { timestamp: row.time_bucket, groups: [], total_downloads: 0, total_unique_downloads: 0 };
      buckets.set(row.time_bucket, bucket);
    }
    // Every group counts towards the total; only the top N are listed.
    bucket.total_downloads += row.downloads;
    if (groupsLimit === -1 || bucket.groups.length < groupsLimit) {
      bucket.groups.push({ key: row.group_key, downloads: row.downloads, unique_downloads: row.unique_downloads });
    }
  }
  for (const row of uniques.results) {
    const bucket = buckets.get(row.time_bucket);
    if (bucket) bucket.total_unique_downloads = row.unique_downloads;
  }

  return Array.from(buckets.values()).sort((a, b) => a.timestamp - b.timestamp);
}

// ============================================================================
// Per-File Download Counts
// ============================================================================

export interface FileDownloadCountBucket {
  timestamp: number;
  downloads: number;
  unique_downloads: number;
}

export interface FileDownloadCountResult {
  file_id: string;
  buckets: FileDownloadCountBucket[];
  total_downloads: number;
  total_unique_downloads: number;
  period: { start: number; end: number };
  scale: AnalyticsScale;
}

// ============================================================================
// Top Files by Downloads
// ============================================================================

export interface TopFileResult {
  id: string | null;
  bucket: string;
  remote_path: string;
  remote_filename: string;
  remote_version: string | null;
  downloads: number;
  unique_downloads: number;
}

export interface TopFilesResult {
  files: TopFileResult[];
  total: number;
  period: { start: number; end: number };
}

export async function getTopFiles(
  db: D1Database,
  start: number,
  end: number,
  filter: FileFilter,
  sortBy: 'downloads' | 'unique_downloads',
  limit: number,
  offset: number
): Promise<TopFilesResult> {
  const { conditions, values, needsFileJoin } = buildFileConditions(filter);

  conditions.push('d.downloaded_at >= ?');
  conditions.push('d.downloaded_at <= ?');
  values.push(start, end);

  const whereClause = `WHERE ${conditions.join(' AND ')}`;
  const fromClause = needsFileJoin
    ? `file_downloads d
    INNER JOIN files f ON f.bucket = d.bucket
      AND f.remote_path = d.remote_path
      AND f.remote_filename = d.remote_filename
      AND f.remote_version IS d.remote_version`
    : `file_downloads d
    LEFT JOIN files f ON f.bucket = d.bucket
      AND f.remote_path = d.remote_path
      AND f.remote_filename = d.remote_filename
      AND f.remote_version IS d.remote_version`;

  const orderCol = sortBy === 'unique_downloads' ? 'unique_downloads' : 'downloads';

  // Count distinct files
  const countQuery = `
    SELECT COUNT(*) as total FROM (
      SELECT d.bucket, d.remote_path, d.remote_filename, d.remote_version
      FROM ${fromClause}
      ${whereClause}
      GROUP BY d.bucket, d.remote_path, d.remote_filename, d.remote_version
    )
  `;
  const countResult = await db.prepare(countQuery).bind(...values).first<{ total: number }>();

  const query = `
    SELECT
      f.id as file_id,
      d.bucket,
      d.remote_path,
      d.remote_filename,
      d.remote_version,
      COUNT(*) as downloads,
      COUNT(DISTINCT ${uniqueKey(filter, 'd.')}) as unique_downloads
    FROM ${fromClause}
    ${whereClause}
    GROUP BY d.bucket, d.remote_path, d.remote_filename, d.remote_version
    ORDER BY ${orderCol} DESC
    LIMIT ? OFFSET ?
  `;

  const result = await db.prepare(query).bind(...values, limit, offset).all<{
    file_id: string | null;
    bucket: string;
    remote_path: string;
    remote_filename: string;
    remote_version: string | null;
    downloads: number;
    unique_downloads: number;
  }>();

  return {
    files: result.results.map(r => ({
      id: r.file_id,
      bucket: r.bucket,
      remote_path: r.remote_path,
      remote_filename: r.remote_filename,
      remote_version: r.remote_version,
      downloads: r.downloads,
      unique_downloads: r.unique_downloads,
    })),
    total: countResult?.total ?? 0,
    period: { start, end },
  };
}

// ============================================================================
// Per-File Download Counts
// ============================================================================

export async function getFileDownloadCounts(
  db: D1Database,
  fileId: string,
  start: number,
  end: number,
  scale: AnalyticsScale,
  filter: DownloadFilter = {}
): Promise<FileDownloadCountResult | null> {
  // Look up the file's remote tuple
  const file = await db.prepare(
    'SELECT bucket, remote_path, remote_filename, remote_version FROM files WHERE id = ?'
  ).bind(fileId).first<{
    bucket: string;
    remote_path: string;
    remote_filename: string;
    remote_version: string | null;
  }>();

  if (!file) return null;

  const bucketCol = getBucketColumn(scale);

  const startBucket = scale === 'month'
    ? new Date(start).getUTCFullYear() * 100 + (new Date(start).getUTCMonth() + 1)
    : scale === 'hour'
      ? Math.floor(start / 3600000) * 3600000
      : Math.floor(start / 86400000) * 86400000;

  const endBucket = scale === 'month'
    ? new Date(end).getUTCFullYear() * 100 + (new Date(end).getUTCMonth() + 1)
    : scale === 'hour'
      ? Math.floor(end / 3600000) * 3600000
      : Math.floor(end / 86400000) * 86400000;

  const versionCondition = file.remote_version
    ? 'AND remote_version = ?'
    : 'AND remote_version IS NULL';

  const bindings: unknown[] = [file.bucket, file.remote_path, file.remote_filename];
  if (file.remote_version) bindings.push(file.remote_version);
  bindings.push(startBucket, endBucket);

  const download = buildDownloadConditions(filter, '');
  const downloadCondition = download.conditions.map((condition) => `AND ${condition}`).join(' ');
  bindings.push(...download.values);

  const query = `
    SELECT ${bucketCol} as time_bucket, COUNT(*) as downloads, COUNT(DISTINCT ${uniqueKey(filter, '')}) as unique_downloads
    FROM file_downloads
    WHERE bucket = ? AND remote_path = ? AND remote_filename = ? ${versionCondition}
      AND ${bucketCol} >= ? AND ${bucketCol} <= ? ${downloadCondition}
    GROUP BY ${bucketCol}
    ORDER BY ${bucketCol}
  `;

  const result = await db.prepare(query).bind(...bindings).all<{
    time_bucket: number;
    downloads: number;
    unique_downloads: number;
  }>();

  let totalDownloads = 0;
  let totalUnique = 0;
  const buckets: FileDownloadCountBucket[] = result.results.map(row => {
    totalDownloads += row.downloads;
    totalUnique += row.unique_downloads;
    return {
      timestamp: row.time_bucket,
      downloads: row.downloads,
      unique_downloads: row.unique_downloads,
    };
  });

  return {
    file_id: fileId,
    buckets,
    total_downloads: totalDownloads,
    total_unique_downloads: totalUnique,
    period: { start, end },
    scale,
  };
}
