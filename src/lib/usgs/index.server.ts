import {
	getFeedCache,
	isClientNotModified,
	setFeedCache,
	touchFeedCache,
	type CacheStatus,
	type FeedResult
} from '#lib/server/cache.ts';
import { earthquakeDataSchema } from './schema';

const USGS_URL = 'https://earthquake.usgs.gov/earthquakes/feed/v1.0/summary/all_month.geojson';
const USGS_CACHE_KEY = 'usgs';
const DEFAULT_TTL_MS = 60 * 1000; // 1 minute
const FAILURE_BACKOFF_MS = 30 * 1000; // 30 seconds
const FETCH_TIMEOUT_MS = 15 * 1000; // 15 seconds

interface UsgsCacheEntry {
	body: string;
	lastModified: string | null;
	etag: string | null;
	expiresAt: number;
	fetchedAt: number;
}

let cache: UsgsCacheEntry | null = null;
let hydratePromise: Promise<void> | null = null;
let inflight: Promise<void> | null = null;
let lastFailureAt = 0;

function isFresh(entry: UsgsCacheEntry, now = Date.now()): boolean {
	return now < entry.expiresAt;
}

function calculateExpiry(cacheControl: string | null, now = Date.now()): number {
	const maxAgeMatch = cacheControl?.match(/max-age=(\d+)/);
	if (maxAgeMatch) {
		return now + Number.parseInt(maxAgeMatch[1], 10) * 1000;
	}
	return now + DEFAULT_TTL_MS;
}

function isPhilippinesFeature(feature: unknown): boolean {
	if (!feature || typeof feature !== 'object') return false;
	const properties = (feature as { properties?: unknown }).properties;
	if (!properties || typeof properties !== 'object') return false;
	const { place, sources } = properties as { place?: unknown; sources?: unknown };
	return (
		(typeof place === 'string' && place.toLowerCase().includes('philippines')) ||
		(typeof sources === 'string' && sources.includes('phivolcs'))
	);
}

function filterAndValidateUsgsBody(rawBody: string): string {
	const parsed = JSON.parse(rawBody) as {
		metadata?: Record<string, unknown>;
		features?: unknown;
	};
	if (!parsed || typeof parsed !== 'object' || !Array.isArray(parsed.features)) {
		throw new Error('USGS response is missing features array');
	}

	// Filter before Zod validation so non-Philippines events (99%+ of payload) aren't parsed, stored, or sent.
	const philippinesFeatures = parsed.features.filter(isPhilippinesFeature);
	const validated = earthquakeDataSchema.parse({
		...parsed,
		metadata: {
			...parsed.metadata,
			count: philippinesFeatures.length
		},
		features: philippinesFeatures
	});

	return JSON.stringify(validated);
}

function hydrateFromDb(): Promise<void> {
	if (!hydratePromise) {
		hydratePromise = (async () => {
			const row = await getFeedCache(USGS_CACHE_KEY);
			if (row && !cache) {
				cache = {
					body: row.body,
					lastModified: row.lastModified,
					etag: row.etag,
					expiresAt: row.expiresAt ?? row.fetchedAt + DEFAULT_TTL_MS,
					fetchedAt: row.fetchedAt
				};
			}
		})();
	}
	return hydratePromise;
}

async function refreshUsgs(fetchFn: typeof globalThis.fetch): Promise<void> {
	const headers: Record<string, string> = {};
	if (cache?.lastModified) {
		headers['if-modified-since'] = cache.lastModified;
	}
	if (cache?.etag) {
		headers['if-none-match'] = cache.etag;
	}

	const response = await fetchFn(USGS_URL, {
		headers,
		signal: AbortSignal.timeout(FETCH_TIMEOUT_MS)
	});
	const now = Date.now();

	if (response.status === 304 && cache) {
		const expiresAt = calculateExpiry(response.headers.get('cache-control'), now);
		cache = { ...cache, fetchedAt: now, expiresAt };
		lastFailureAt = 0;
		await touchFeedCache(USGS_CACHE_KEY, now, expiresAt);
		return;
	}

	if (!response.ok) {
		throw new Error(`USGS HTTP ${response.status}: ${response.statusText}`);
	}

	const body = filterAndValidateUsgsBody(await response.text());
	const lastModified = response.headers.get('last-modified');
	const etag = response.headers.get('etag');
	const expiresAt = calculateExpiry(response.headers.get('cache-control'), now);

	cache = { body, lastModified, etag, expiresAt, fetchedAt: now };
	lastFailureAt = 0;

	await setFeedCache({
		key: USGS_CACHE_KEY,
		body,
		lastModified,
		etag,
		expiresAt,
		fetchedAt: now
	});
}

function triggerRefresh(fetchFn: typeof globalThis.fetch): Promise<void> {
	if (inflight) return inflight;

	inflight = refreshUsgs(fetchFn)
		.catch((err) => {
			lastFailureAt = Date.now();
			console.error('Error refreshing USGS feed:', err);
		})
		.finally(() => {
			inflight = null;
		});

	return inflight;
}

export async function fetchEarthquakes({
	fetch = globalThis.fetch,
	ifModifiedSince
}: {
	fetch?: typeof globalThis.fetch;
	ifModifiedSince?: Date | string | null;
} = {}): Promise<FeedResult> {
	await hydrateFromDb();

	const now = Date.now();
	const ifModifiedSinceHeader =
		ifModifiedSince instanceof Date
			? ifModifiedSince.toUTCString()
			: typeof ifModifiedSince === 'string'
				? ifModifiedSince
				: null;

	let cacheStatus: CacheStatus;
	if (cache) {
		if (isFresh(cache, now)) {
			cacheStatus = 'HIT';
		} else {
			cacheStatus = 'STALE';
			if (now - lastFailureAt >= FAILURE_BACKOFF_MS) {
				void triggerRefresh(fetch);
			}
		}
	} else {
		cacheStatus = 'MISS';
		await triggerRefresh(fetch);
	}

	if (!cache) {
		return {
			body: null,
			lastModified: null,
			status: 503,
			cacheStatus: null,
			cacheAgeSeconds: null
		};
	}

	const cacheAgeSeconds = Math.max(0, Math.floor((Date.now() - cache.fetchedAt) / 1000));

	if (isClientNotModified(ifModifiedSinceHeader, cache.lastModified)) {
		return {
			body: null,
			lastModified: cache.lastModified,
			status: 304,
			cacheStatus,
			cacheAgeSeconds
		};
	}

	return {
		body: cache.body,
		lastModified: cache.lastModified,
		status: 200,
		cacheStatus,
		cacheAgeSeconds
	};
}
