import { createClient, type Client } from '@libsql/client';
import { mkdirSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

export interface FeedCacheRow {
	key: string;
	body: string;
	lastModified: string | null;
	etag: string | null;
	expiresAt: number | null;
	fetchedAt: number;
}

export interface IntensityCacheEntry {
	url: string;
	intensity: number | null;
	fetchedAt: number;
}

const DEFAULT_DATABASE_URL = 'file:data/linog.db';
const SQL_IN_CHUNK_SIZE = 500;

let clientPromise: Promise<Client> | null = null;

function resolveDatabaseUrl(): string {
	return process.env.DATABASE_URL || DEFAULT_DATABASE_URL;
}

function ensureLocalDbDir(url: string): void {
	if (!url.startsWith('file:') || url === 'file::memory:') {
		return;
	}

	const filePath = url.startsWith('file://')
		? fileURLToPath(url)
		: resolve(url.slice('file:'.length));
	mkdirSync(dirname(filePath), { recursive: true });
}

async function getClient(): Promise<Client> {
	if (!clientPromise) {
		clientPromise = (async () => {
			const url = resolveDatabaseUrl();
			ensureLocalDbDir(url);
			const client = createClient({ url });

			// WAL lets reads stay fast while background refreshes write.
			if (url.startsWith('file:') && url !== 'file::memory:') {
				await client.execute('PRAGMA journal_mode = WAL');
				await client.execute('PRAGMA synchronous = NORMAL');
			}
			await client.execute('PRAGMA busy_timeout = 5000');

			await client.execute(`
				CREATE TABLE IF NOT EXISTS feed_cache (
					key TEXT PRIMARY KEY,
					body TEXT NOT NULL,
					last_modified TEXT,
					etag TEXT,
					expires_at INTEGER,
					fetched_at INTEGER NOT NULL
				)
			`);
			await client.execute(`
				CREATE TABLE IF NOT EXISTS phivolcs_intensity (
					url TEXT PRIMARY KEY,
					intensity INTEGER,
					fetched_at INTEGER NOT NULL
				)
			`);

			return client;
		})().catch((err) => {
			clientPromise = null;
			throw err;
		});
	}

	return clientPromise;
}

export async function getFeedCache(key: string): Promise<FeedCacheRow | null> {
	try {
		const client = await getClient();
		const result = await client.execute({
			sql: 'SELECT key, body, last_modified, etag, expires_at, fetched_at FROM feed_cache WHERE key = ?',
			args: [key]
		});
		const row = result.rows[0];
		if (!row) return null;

		return {
			key: String(row.key),
			body: String(row.body),
			lastModified: row.last_modified === null ? null : String(row.last_modified),
			etag: row.etag === null ? null : String(row.etag),
			expiresAt: row.expires_at === null ? null : Number(row.expires_at),
			fetchedAt: Number(row.fetched_at)
		};
	} catch (err) {
		console.error(`SQLite cache read failed for "${key}":`, err);
		return null;
	}
}

export async function setFeedCache(entry: FeedCacheRow): Promise<void> {
	try {
		const client = await getClient();
		await client.execute({
			sql: `
				INSERT INTO feed_cache (key, body, last_modified, etag, expires_at, fetched_at)
				VALUES (?, ?, ?, ?, ?, ?)
				ON CONFLICT(key) DO UPDATE SET
					body = excluded.body,
					last_modified = excluded.last_modified,
					etag = excluded.etag,
					expires_at = excluded.expires_at,
					fetched_at = excluded.fetched_at
			`,
			args: [
				entry.key,
				entry.body,
				entry.lastModified,
				entry.etag,
				entry.expiresAt,
				entry.fetchedAt
			]
		});
	} catch (err) {
		console.error(`SQLite cache write failed for "${entry.key}":`, err);
	}
}

export async function touchFeedCache(
	key: string,
	fetchedAt: number,
	expiresAt?: number | null
): Promise<void> {
	try {
		const client = await getClient();
		if (expiresAt !== undefined) {
			await client.execute({
				sql: 'UPDATE feed_cache SET fetched_at = ?, expires_at = ? WHERE key = ?',
				args: [fetchedAt, expiresAt, key]
			});
		} else {
			await client.execute({
				sql: 'UPDATE feed_cache SET fetched_at = ? WHERE key = ?',
				args: [fetchedAt, key]
			});
		}
	} catch (err) {
		console.error(`SQLite cache touch failed for "${key}":`, err);
	}
}

export async function getPhivolcsIntensities(urls: string[]): Promise<Map<string, number | null>> {
	const resultMap = new Map<string, number | null>();
	if (urls.length === 0) return resultMap;

	try {
		const client = await getClient();
		for (let i = 0; i < urls.length; i += SQL_IN_CHUNK_SIZE) {
			const chunk = urls.slice(i, i + SQL_IN_CHUNK_SIZE);
			const placeholders = chunk.map(() => '?').join(',');
			const result = await client.execute({
				sql: `SELECT url, intensity FROM phivolcs_intensity WHERE url IN (${placeholders})`,
				args: chunk
			});
			for (const row of result.rows) {
				resultMap.set(String(row.url), row.intensity === null ? null : Number(row.intensity));
			}
		}
	} catch (err) {
		console.error('SQLite intensity read failed:', err);
	}

	return resultMap;
}

export async function setPhivolcsIntensities(entries: IntensityCacheEntry[]): Promise<void> {
	if (entries.length === 0) return;

	try {
		const client = await getClient();
		await client.batch(
			entries.map((entry) => ({
				sql: `
					INSERT INTO phivolcs_intensity (url, intensity, fetched_at)
					VALUES (?, ?, ?)
					ON CONFLICT(url) DO UPDATE SET
						intensity = excluded.intensity,
						fetched_at = excluded.fetched_at
				`,
				args: [entry.url, entry.intensity, entry.fetchedAt]
			})),
			'write'
		);
	} catch (err) {
		console.error('SQLite intensity write failed:', err);
	}
}

export function isClientNotModified(
	ifModifiedSince: string | null,
	lastModified: string | null
): boolean {
	if (!ifModifiedSince || !lastModified) return false;
	const clientMs = Date.parse(ifModifiedSince);
	const serverMs = Date.parse(lastModified);
	if (Number.isNaN(clientMs) || Number.isNaN(serverMs)) return false;
	return clientMs >= serverMs;
}

export type CacheStatus = 'HIT' | 'STALE' | 'MISS';

export interface FeedResult {
	body: string | null;
	lastModified: string | null;
	status: number;
	cacheStatus: CacheStatus | null;
	cacheAgeSeconds: number | null;
}

export function toFeedResponse(result: FeedResult, freshMaxAgeSeconds: number): Response {
	if (result.status === 503) {
		return new Response('Earthquake data temporarily unavailable', { status: 503 });
	}

	const headers: Record<string, string> = {};
	if (result.lastModified) {
		headers['last-modified'] = result.lastModified;
	}
	if (result.cacheStatus) {
		headers['x-cache-status'] = result.cacheStatus;
		const maxAge =
			result.cacheStatus === 'STALE' ? Math.min(60, freshMaxAgeSeconds) : freshMaxAgeSeconds;
		headers['cache-control'] = `public, max-age=${maxAge}, stale-while-revalidate=3600`;
	}
	if (result.cacheAgeSeconds !== null) {
		headers['x-cache-age'] = result.cacheAgeSeconds.toString();
	}

	if (result.status === 304) {
		return new Response(null, { status: 304, headers });
	}

	if (result.status === 200 && result.body !== null) {
		headers['content-type'] = 'application/json';
		return new Response(result.body, { status: 200, headers });
	}

	return new Response('Earthquake data temporarily unavailable', { status: 503 });
}
