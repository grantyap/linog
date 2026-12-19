import { parsePhivolcsDate } from '#lib/datetime.ts';
import { phivolcsListToEarthquakeData, type PhivolcsListItem } from '#lib/phivolcs/schema.ts';
import {
	getFeedCache,
	getPhivolcsIntensities,
	isClientNotModified,
	setFeedCache,
	setPhivolcsIntensities,
	touchFeedCache,
	type CacheStatus,
	type FeedResult
} from '#lib/server/cache.ts';
import type { EarthquakeData } from '#lib/usgs/schema.ts';
import * as cheerio from 'cheerio';

const PHIVOLCS_BASE_URL = 'https://earthquake.phivolcs.dost.gov.ph';
const MONTHS = [
	'January',
	'February',
	'March',
	'April',
	'May',
	'June',
	'July',
	'August',
	'September',
	'October',
	'November',
	'December'
];

const CURRENT_MONTH_TTL_MS = 5 * 60 * 1000; // 5 minutes
const LAST_MONTH_TTL_MS = 6 * 60 * 60 * 1000; // 6 hours
const FAILURE_BACKOFF_MS = 60 * 1000; // 1 minute
const FETCH_TIMEOUT_MS = 10 * 1000; // 10 seconds
const DETAIL_CONCURRENCY = 6;

interface MonthCacheEntry {
	data: EarthquakeData;
	lastModified: string | null;
	etag: string | null;
	fetchedAt: number;
}

interface CombinedCacheEntry {
	currentKey: string;
	lastKey: string;
	body: string;
	lastModified: string | null;
}

const monthCache = new Map<string, MonthCacheEntry>();
const hydratePromises = new Map<string, Promise<void>>();
const inflightByKey = new Map<string, Promise<void>>();
const lastFailureByKey = new Map<string, number>();
let combinedCache: CombinedCacheEntry | null = null;

const MANILA_OFFSET_MS = 8 * 60 * 60 * 1000;

function getMonthInfo(date: Date, monthOffset = 0): { key: string; url: string } {
	// PHIVOLCS publishes monthly archives in Asia/Manila (UTC+8), not server local time.
	const manilaDate = new Date(date.getTime() + MANILA_OFFSET_MS);
	let year = manilaDate.getUTCFullYear();
	let month = manilaDate.getUTCMonth() + 1 + monthOffset;

	while (month < 1) {
		month += 12;
		year -= 1;
	}
	while (month > 12) {
		month -= 12;
		year += 1;
	}

	const key = `phivolcs:${year}-${String(month).padStart(2, '0')}`;
	const url =
		monthOffset === 0
			? PHIVOLCS_BASE_URL
			: `${PHIVOLCS_BASE_URL}/EQLatest-Monthly/${year}/${year}_${MONTHS[month - 1]}.html`;

	return { key, url };
}

function isFresh(entry: MonthCacheEntry | undefined, ttlMs: number, now = Date.now()): boolean {
	return !!entry && now - entry.fetchedAt < ttlMs;
}

function hydrateMonth(key: string): Promise<void> {
	let promise = hydratePromises.get(key);
	if (!promise) {
		promise = (async () => {
			const row = await getFeedCache(key);
			if (!row || monthCache.has(key)) return;

			try {
				const data = JSON.parse(row.body) as EarthquakeData;
				monthCache.set(key, {
					data,
					lastModified: row.lastModified,
					etag: row.etag,
					fetchedAt: row.fetchedAt
				});
				combinedCache = null;
			} catch (err) {
				console.error(`Invalid cached JSON for "${key}":`, err);
			}
		})();
		hydratePromises.set(key, promise);
	}
	return promise;
}

async function refreshMonth(
	key: string,
	url: string,
	ttlMs: number,
	fetchFn: typeof globalThis.fetch
): Promise<void> {
	const existing = monthCache.get(key);
	const headers: Record<string, string> = {};
	if (existing?.lastModified) {
		headers['if-modified-since'] = existing.lastModified;
	}
	if (existing?.etag) {
		headers['if-none-match'] = existing.etag;
	}

	const response = await fetchFn(url, {
		headers,
		signal: AbortSignal.timeout(FETCH_TIMEOUT_MS)
	});
	const now = Date.now();

	if (response.status === 304 && existing) {
		monthCache.set(key, { ...existing, fetchedAt: now });
		lastFailureByKey.delete(key);
		await touchFeedCache(key, now, now + ttlMs);
		return;
	}

	if (!response.ok) {
		throw new Error(`HTTP ${response.status} from ${url}`);
	}

	const html = await response.text();
	const items = await getPhivolcsItemsFromMonthPage(html, { fetch: fetchFn });
	const data = phivolcsListToEarthquakeData(items);
	const body = JSON.stringify(data);
	const lastModified = response.headers.get('last-modified');
	const etag = response.headers.get('etag');

	monthCache.set(key, { data, lastModified, etag, fetchedAt: now });
	combinedCache = null;
	lastFailureByKey.delete(key);

	await setFeedCache({
		key,
		body,
		lastModified,
		etag,
		expiresAt: now + ttlMs,
		fetchedAt: now
	});
}

function triggerMonthRefresh(
	key: string,
	url: string,
	ttlMs: number,
	fetchFn: typeof globalThis.fetch
): Promise<void> {
	const existing = inflightByKey.get(key);
	if (existing) return existing;

	const promise = refreshMonth(key, url, ttlMs, fetchFn)
		.catch((err) => {
			lastFailureByKey.set(key, Date.now());
			console.error(`Error fetching ${url}:`, err);
		})
		.finally(() => {
			inflightByKey.delete(key);
		});

	inflightByKey.set(key, promise);
	return promise;
}

function getCombinedPayload(
	currentKey: string,
	lastKey: string,
	currentEntry: MonthCacheEntry | undefined,
	lastEntry: MonthCacheEntry | undefined
): { body: string; lastModified: string | null } {
	if (
		combinedCache &&
		combinedCache.currentKey === currentKey &&
		combinedCache.lastKey === lastKey
	) {
		return { body: combinedCache.body, lastModified: combinedCache.lastModified };
	}

	const base = currentEntry?.data ?? lastEntry!.data;
	let combinedData: EarthquakeData = base;
	if (currentEntry && lastEntry) {
		const seenIds = new Set<string>();
		const features = [];
		for (const feature of [...currentEntry.data.features, ...lastEntry.data.features]) {
			if (seenIds.has(feature.id)) continue;
			seenIds.add(feature.id);
			features.push(feature);
		}
		combinedData = {
			...currentEntry.data,
			metadata: {
				...currentEntry.data.metadata,
				count: features.length
			},
			features
		};
	}

	const body = JSON.stringify(combinedData);
	const lastModified = getNewestLastModified(
		currentEntry?.lastModified ?? null,
		lastEntry?.lastModified ?? null
	);

	combinedCache = { currentKey, lastKey, body, lastModified };
	return { body, lastModified };
}

export async function fetchPhivolcsEarthquakes({
	fetch = globalThis.fetch,
	ifModifiedSince,
	now = Date.now()
}: {
	fetch?: typeof globalThis.fetch;
	ifModifiedSince?: string | null;
	now?: number;
} = {}): Promise<FeedResult> {
	const currentDate = new Date(now);
	const currentMonth = getMonthInfo(currentDate, 0);
	const lastMonth = getMonthInfo(currentDate, -1);

	await Promise.all([hydrateMonth(currentMonth.key), hydrateMonth(lastMonth.key)]);

	const currentEntry = monthCache.get(currentMonth.key);
	const lastEntry = monthCache.get(lastMonth.key);
	const hasAnyData = !!(currentEntry || lastEntry);

	const shouldRefreshCurrent = !isFresh(currentEntry, CURRENT_MONTH_TTL_MS, now);
	const shouldRefreshLast = !isFresh(lastEntry, LAST_MONTH_TTL_MS, now);

	const refreshTasks: Promise<void>[] = [];
	if (shouldRefreshCurrent) {
		const lastFail = lastFailureByKey.get(currentMonth.key) ?? 0;
		if (!hasAnyData || now - lastFail >= FAILURE_BACKOFF_MS) {
			refreshTasks.push(
				triggerMonthRefresh(currentMonth.key, currentMonth.url, CURRENT_MONTH_TTL_MS, fetch)
			);
		}
	}
	if (shouldRefreshLast) {
		const lastFail = lastFailureByKey.get(lastMonth.key) ?? 0;
		if (!hasAnyData || now - lastFail >= FAILURE_BACKOFF_MS) {
			refreshTasks.push(
				triggerMonthRefresh(lastMonth.key, lastMonth.url, LAST_MONTH_TTL_MS, fetch)
			);
		}
	}

	let cacheStatus: CacheStatus;
	if (!hasAnyData) {
		cacheStatus = 'MISS';
		// Cold cache: block until at least the initial fetch finishes.
		await Promise.allSettled(refreshTasks);
	} else if (shouldRefreshCurrent || shouldRefreshLast) {
		// Stale-while-revalidate: respond immediately and refresh in background.
		cacheStatus = 'STALE';
	} else {
		cacheStatus = 'HIT';
	}

	const finalCurrent = monthCache.get(currentMonth.key);
	const finalLast = monthCache.get(lastMonth.key);

	if (!finalCurrent && !finalLast) {
		return {
			body: null,
			lastModified: null,
			status: 503,
			cacheStatus: null,
			cacheAgeSeconds: null
		};
	}

	const { body, lastModified } = getCombinedPayload(
		currentMonth.key,
		lastMonth.key,
		finalCurrent,
		finalLast
	);
	const newestFetchedAt = Math.max(finalCurrent?.fetchedAt ?? 0, finalLast?.fetchedAt ?? 0);
	const cacheAgeSeconds = Math.max(0, Math.floor((Date.now() - newestFetchedAt) / 1000));

	if (isClientNotModified(ifModifiedSince ?? null, lastModified)) {
		return {
			body: null,
			lastModified,
			status: 304,
			cacheStatus,
			cacheAgeSeconds
		};
	}

	return {
		body,
		lastModified,
		status: 200,
		cacheStatus,
		cacheAgeSeconds
	};
}

function getNewestLastModified(...dates: (string | null)[]): string | null {
	const validDates = dates
		.filter((d): d is string => d !== null)
		.map((d) => new Date(d))
		.filter((d) => !isNaN(d.getTime()));

	if (validDates.length === 0) return null;

	const newest = validDates.reduce((max, current) => (current > max ? current : max));
	return newest.toUTCString();
}

async function mapWithConcurrency<T>(
	items: T[],
	concurrency: number,
	fn: (item: T) => Promise<void>
): Promise<void> {
	let index = 0;
	const workers = Array.from({ length: Math.min(concurrency, items.length) }, async () => {
		while (index < items.length) {
			const current = index++;
			await fn(items[current]);
		}
	});
	await Promise.all(workers);
}

export async function getPhivolcsItemsFromMonthPage(
	html: string,
	{
		fetch = globalThis.fetch,
		concurrency = DETAIL_CONCURRENCY
	}: {
		fetch?: typeof globalThis.fetch;
		concurrency?: number;
	} = {}
): Promise<PhivolcsListItem[]> {
	const $ = cheerio.load(html);
	const table = $('table:has(tbody > tr > td a[href*="Earthquake_Information"])');
	const rows = table.find('tbody > tr');

	const seenHrefs = new Set<string>();
	const parsedRows: Array<PhivolcsListItem & { hasIntensityLink: boolean }> = [];

	rows.each((_, row) => {
		const cells = $(row).find('td');
		if (cells.length < 6) return;

		const aEl = cells.eq(0).find('a');
		let rawHref = aEl.attr('href');
		if (!rawHref) return;

		rawHref = rawHref.replace(/\\/g, '/');
		if (rawHref.startsWith('/')) {
			rawHref = rawHref.slice(1);
		}
		const href = new URL(rawHref, PHIVOLCS_BASE_URL).toString();
		// Deduplicate before fetching detail pages.
		if (seenHrefs.has(href)) return;
		seenHrefs.add(href);

		parsedRows.push({
			href,
			date: parsePhivolcsDate(aEl.text().trim()),
			latitudeN: Number.parseFloat(cells.eq(1).text().trim()),
			longitudeE: Number.parseFloat(cells.eq(2).text().trim()),
			depthKm: Number.parseFloat(cells.eq(3).text().trim()),
			magnitude: Number.parseFloat(cells.eq(4).text().trim()),
			location: cells.eq(5).text().replace(/\s+/g, ' ').trim(),
			intensity: null,
			// Blue <a> has recorded intensity; pink link wraps text in a <span>.
			hasIntensityLink: aEl.find('span').length === 0
		});
	});

	const intensityUrls = parsedRows.filter((row) => row.hasIntensityLink).map((row) => row.href);
	const cachedIntensities = await getPhivolcsIntensities(intensityUrls);
	const missingUrls = intensityUrls.filter((url) => !cachedIntensities.has(url));

	const newlyFetched: Array<{ url: string; intensity: number | null; fetchedAt: number }> = [];
	if (missingUrls.length > 0) {
		const fetchedAt = Date.now();
		await mapWithConcurrency(missingUrls, concurrency, async (url) => {
			try {
				const intensity = await getIntensityFromDetailPage(url, { fetch });
				cachedIntensities.set(url, intensity);
				newlyFetched.push({ url, intensity, fetchedAt });
			} catch (err) {
				console.error(`Error getting intensity for ${url}:`, err);
			}
		});
		await setPhivolcsIntensities(newlyFetched);
	}

	return parsedRows.map(({ hasIntensityLink, ...item }) => ({
		...item,
		intensity: hasIntensityLink ? (cachedIntensities.get(item.href) ?? null) : null
	}));
}

async function getIntensityFromDetailPage(
	url: string,
	{ fetch = globalThis.fetch }: { fetch?: typeof globalThis.fetch }
): Promise<number | null> {
	const response = await fetch(url, { signal: AbortSignal.timeout(FETCH_TIMEOUT_MS) });

	if (!response.ok) {
		throw new Error(`HTTP ${response.status}: ${response.statusText}`);
	}

	const body = await response.text();
	const $ = cheerio.load(body);

	const reportedIntensities = $(
		'table.MsoNormalTable table.MsoNormalTable > tbody > tr td:has(p.MsoNormal > b)'
	)
		.map((_, el) => {
			const $el = $(el);
			const elText = $el.text().trim().replace(/\s+/g, ' ');

			if (!elText.toLowerCase().includes('reported intensities')) {
				return null;
			}

			const intensityText = $el.next('td').text();
			const highestIntensity = intensityText
				.matchAll(/Intensity (\w+)/g)
				.map(([, captured]) => intensityDisplayToValue(captured))
				.filter((value): value is number => value !== null)
				.toArray()
				.toSorted((a, b) => b - a)
				.at(0);

			return highestIntensity ?? null;
		})
		.get()
		.at(0);

	return reportedIntensities ?? null;
}

function intensityDisplayToValue(intensity: string): number | null {
	const intensityMap: Record<string, number> = {
		i: 1,
		ii: 2,
		iii: 3,
		iv: 4,
		v: 5,
		vi: 6,
		vii: 7,
		viii: 8,
		ix: 9,
		x: 10
	};

	return intensityMap[intensity.toLowerCase()] ?? null;
}
