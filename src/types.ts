export interface Env {
  CACHE_MAX_AGE?: string;
  D1: D1Database;
  // Which requests are recorded as downloads, per client or User-Agent: a JSON
  // object, or the same as a JSON string. Unset keeps the built-in rule
  // (a full GET, or a Range starting at byte 0). See src/download-counting.ts.
  DOWNLOADS_COUNTING?: string | Record<string, unknown>;
  // Days after which the IP address of a download is removed by the maintenance
  // job, its hash being kept. Needs IP_HASH_SECRET.
  DOWNLOADS_IP_RETENTION_DAYS?: string;
  DOWNLOADS_RETENTION_DAYS?: string; // Days to keep download records (default: no limit)
  // Secret that client IP addresses are hashed with (HMAC-SHA-256). When set,
  // every download also stores the hash and unique clients are counted on it.
  // Needs migration 0004. Changing it breaks the continuity of unique counts.
  IP_HASH_SECRET?: string;
  // Set to "true" for an index anyone may read: read operations then need no
  // token. Only looked at when R2INDEX_READ_TOKEN is unset.
  R2INDEX_PUBLIC_READS?: string | boolean;
  // Token for read operations. Without it, and without R2INDEX_PUBLIC_READS,
  // reads are refused to everyone but the holder of the write token.
  R2INDEX_READ_TOKEN?: string;
  R2INDEX_WRITE_TOKEN: string;
  // R2 bucket bindings are resolved dynamically: a bucket name like "my-assets"
  // maps to a binding named "MY_ASSETS" (uppercased, hyphens replaced with underscores).
  [key: string]: R2Bucket | D1Database | string | boolean | Record<string, unknown> | undefined;
}

export interface Variables {
  db: D1Database;
  requestId: string;
}

export interface FileRecord {
  bucket: string;
  category: string;
  subcategory: string | null;
  checksum_md5: string | null;
  checksum_sha1: string | null;
  checksum_sha256: string | null;
  checksum_sha512: string | null;
  created: number;
  deprecated: boolean;
  deprecation_reason: string | null;
  entity: string;
  extension: string;
  extra: Record<string, unknown> | null;
  id: string;
  media_type: string;
  metadata_path: string | null;
  name: string | null;
  remote_filename: string;
  remote_path: string;
  remote_version: string | null;
  size: number | null;
  tags?: string[];
  updated: number;
}

export interface CreateFileInput {
  bucket: string;
  category: string;
  subcategory?: string;
  checksum_md5?: string;
  checksum_sha1?: string;
  checksum_sha256?: string;
  checksum_sha512?: string;
  deprecated?: boolean;
  deprecation_reason?: string;
  entity: string;
  extension: string;
  extra?: Record<string, unknown>;
  media_type: string;
  metadata_path?: string;
  name?: string;
  remote_filename: string;
  remote_path: string;
  remote_version?: string;
  size?: number;
  tags?: string[];
}

export interface UpdateFileInput {
  bucket?: string;
  category?: string;
  subcategory?: string;
  checksum_md5?: string;
  checksum_sha1?: string;
  checksum_sha256?: string;
  checksum_sha512?: string;
  deprecated?: boolean;
  deprecation_reason?: string;
  entity?: string;
  extension?: string;
  extra?: Record<string, unknown>;
  media_type?: string;
  metadata_path?: string;
  name?: string;
  remote_filename?: string;
  remote_path?: string;
  remote_version?: string;
  size?: number;
  tags?: string[];
}

export interface SearchParams {
  bucket?: string;
  category?: string;
  subcategory?: string;
  deprecated?: string;
  entity?: string;
  extension?: string;
  group_by?: string;
  latest?: boolean;
  limit?: string;
  media_type?: string;
  offset?: string;
  tags?: string;
}

export interface GroupedResult {
  count: number;
  value: string;
}

export interface SearchResult {
  files: FileRecord[];
  has_more: boolean;
  total: number;
}

export interface GroupedSearchResult {
  groups: GroupedResult[];
  total: number;
}

export interface FileIndexEntry {
  checksums: {
    md5?: string;
    sha1?: string;
    sha256?: string;
    sha512?: string;
  };
  file_size?: string;
  last_updated?: string;
  name?: string;
  [key: string]: unknown;
}

export type NestedIndex = Record<string, Record<string, FileIndexEntry>>;

export interface NestedIndexResult {
  has_more: boolean;
  index: NestedIndex;
  total: number;
}

// Downloads tracking
export interface DownloadRecord {
  id: string;
  bucket: string;
  remote_path: string;
  remote_filename: string;
  remote_version: string | null;
  ip_address: string;
  user_agent: string | null;
  downloaded_at: number;
  hour_bucket: number;
  day_bucket: number;
  month_bucket: number;
  /** Label of the tool that downloaded: its `client` parameter, or the name a counting rule gave it. */
  client: string | null;
  /** True when the recorded request asked for only part of the file. */
  partial: boolean;
  /** Bytes carried by the recorded response; null when unknown. */
  bytes: number | null;
  /** Country of the client (ISO 3166-1 alpha-2), as a proxy or Cloudflare reported it; null when unknown. */
  country: string | null;
}

export interface CreateDownloadInput {
  bucket: string;
  remote_path: string;
  remote_filename: string;
  remote_version?: string;
  ip_address: string;
  user_agent?: string;
  client?: string | null;
  partial?: boolean;
  bytes?: number | null;
  country?: string | null;
}

export type AnalyticsScale = 'hour' | 'day' | 'month';

export interface AnalyticsParams {
  start: number;
  end: number;
  scale?: AnalyticsScale;
  bucket?: string;
  remote_path?: string;
  remote_filename?: string;
  remote_version?: string;
  ip?: string;
  limit?: number;
  offset?: number;
}

export interface FileDownloadStats {
  id: string | null;
  bucket: string;
  remote_path: string;
  remote_filename: string;
  remote_version: string | null;
  downloads: number;
  unique_downloads: number;
}

export interface TimeSeriesBucket {
  timestamp: number;
  files: FileDownloadStats[];
  total_downloads: number;
  total_unique_downloads: number;
}

export interface AnalyticsSummary {
  total_downloads: number;
  unique_downloads: number;
  top_user_agents: { user_agent: string; downloads: number }[];
  period: { start: number; end: number };
}

export interface DownloadsByIpResult {
  downloads: {
    bucket: string;
    remote_path: string;
    remote_filename: string;
    remote_version: string | null;
    downloaded_at: number;
    user_agent: string | null;
  }[];
  total: number;
}

export interface UserAgentStats {
  user_agent: string;
  downloads: number;
  unique_ips: number;
}

/** Downloads of one client label; `client` is null for downloads that carry none. */
export interface ClientStats {
  client: string | null;
  downloads: number;
  unique_ips: number;
}

/** Downloads from one country; `country` is null for downloads whose country is unknown. */
export interface CountryStats {
  country: string | null;
  downloads: number;
  unique_ips: number;
}

/** A dimension other than the file that a time series can be broken down by. */
export type AnalyticsGroupBy = 'client' | 'user_agent' | 'country';

export interface GroupDownloadStats {
  /** The client label, User-Agent or country code; null for downloads that carry none. */
  key: string | null;
  downloads: number;
  unique_downloads: number;
}

export interface GroupedTimeSeriesBucket {
  timestamp: number;
  groups: GroupDownloadStats[];
  total_downloads: number;
  total_unique_downloads: number;
}
