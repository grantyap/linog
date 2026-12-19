import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const SAMPLE_USGS = JSON.stringify({
	type: 'FeatureCollection',
	metadata: {
		generated: 1700000000000,
		url: 'https://earthquake.usgs.gov/earthquakes/feed/v1.0/summary/all_month.geojson',
		title: 'USGS All Earthquakes, Past Month',
		status: 200,
		api: '1.10.3',
		count: 1
	},
	features: [
		{
			type: 'Feature',
			properties: {
				mag: 4.2,
				place: '10 km NE of Manila, Philippines',
				time: 1700000000000,
				updated: 1700000000000,
				tz: null,
				url: 'https://earthquake.usgs.gov/earthquakes/eventpage/test1',
				detail: null,
				felt: null,
				cdi: null,
				mmi: null,
				alert: null,
				status: 'reviewed',
				tsunami: 0,
				sig: 271,
				net: 'us',
				code: 'test1',
				ids: ',test1,',
				sources: ',us,',
				types: ',origin,',
				nst: null,
				dmin: null,
				rms: null,
				gap: null,
				magType: 'mb',
				type: 'earthquake',
				title: 'M 4.2 - 10 km NE of Manila, Philippines'
			},
			geometry: { type: 'Point', coordinates: [121.0, 14.6, 10] },
			id: 'test1'
		}
	]
});

function makePhivolcsMonthHtml(
	rows: Array<{ href: string; date: string; blue: boolean; loc: string }>
) {
	const trs = rows
		.map((r) => {
			const link = r.blue
				? `<a href="${r.href}">${r.date}</a>`
				: `<a href="${r.href}"><span>${r.date}</span></a>`;
			return `<tr><td>${link}</td><td>14.5</td><td>121.0</td><td>10</td><td>3.4</td><td>${r.loc}</td></tr>`;
		})
		.join('');
	return `<table><tbody>${trs}</tbody></table>`;
}

function makeDetailHtml(intensityRoman: string | null) {
	if (!intensityRoman) {
		return '<table class="MsoNormalTable"><tr><td><table class="MsoNormalTable"><tbody><tr><td><p class="MsoNormal"><b>Other</b></p></td><td>None</td></tr></tbody></table></td></tr></table>';
	}
	return `<table class="MsoNormalTable"><tr><td><table class="MsoNormalTable"><tbody><tr><td><p class="MsoNormal"><b>Reported Intensities:</b></p></td><td>Intensity ${intensityRoman} - Quezon City</td></tr></tbody></table></td></tr></table>`;
}

describe('SQLite feed caching', () => {
	let tempDir: string;
	let prevDbUrl: string | undefined;

	beforeEach(() => {
		tempDir = mkdtempSync(join(tmpdir(), 'linog-cache-test-'));
		prevDbUrl = process.env.DATABASE_URL;
		process.env.DATABASE_URL = `file:${join(tempDir, 'test.db')}`;
		vi.resetModules();
	});

	afterEach(() => {
		if (prevDbUrl === undefined) {
			delete process.env.DATABASE_URL;
		} else {
			process.env.DATABASE_URL = prevDbUrl;
		}
		rmSync(tempDir, { recursive: true, force: true });
		vi.unstubAllGlobals();
		vi.useRealTimers();
	});

	it('caches USGS in SQLite across module reloads, coalesces requests, and handles if-modified-since without bypassing cache', async () => {
		const lastModified = 'Fri, 18 Dec 2026 22:00:00 GMT';
		let upstreamCalls = 0;
		const mockFetch = vi.fn(async () => {
			upstreamCalls++;
			await new Promise((r) => setTimeout(r, 20));
			return new Response(SAMPLE_USGS, {
				status: 200,
				headers: {
					'last-modified': lastModified,
					'cache-control': 'public, max-age=60'
				}
			});
		});

		const usgs1 = await import('#lib/usgs/index.server.ts');
		const [r1, r2] = await Promise.all([
			usgs1.fetchEarthquakes({ fetch: mockFetch }),
			usgs1.fetchEarthquakes({ fetch: mockFetch })
		]);

		expect(upstreamCalls).toBe(1);
		expect(r1.status).toBe(200);
		expect(r1.cacheStatus).toBe('MISS');
		expect(r1.body).toBe(SAMPLE_USGS);
		expect(r2.status).toBe(200);

		// if-modified-since must check server cache, not hit USGS.
		const notMod = await usgs1.fetchEarthquakes({
			fetch: mockFetch,
			ifModifiedSince: lastModified
		});
		expect(notMod.status).toBe(304);
		expect(upstreamCalls).toBe(1);

		// Simulate server restart: reload module with same SQLite DB while upstream is down.
		vi.resetModules();
		const downFetch = vi.fn(async () => {
			throw new Error('upstream down');
		});
		const usgs2 = await import('#lib/usgs/index.server.ts');
		const hydrated = await usgs2.fetchEarthquakes({ fetch: downFetch });
		expect(hydrated.status).toBe(200);
		expect(hydrated.cacheStatus).toBe('HIT');
		expect(hydrated.body).toBe(SAMPLE_USGS);
		expect(downFetch).not.toHaveBeenCalled();
	});

	it('serves stale USGS immediately while revalidating in background', async () => {
		let calls = 0;
		const mockFetch = vi.fn(async () => {
			calls++;
			if (calls === 1) {
				return new Response(SAMPLE_USGS, {
					status: 200,
					headers: {
						'last-modified': 'Fri, 18 Dec 2026 22:00:00 GMT',
						'cache-control': 'public, max-age=0'
					}
				});
			}
			// Simulate slow/failing upstream on background revalidation.
			await new Promise((r) => setTimeout(r, 80));
			throw new Error('network timeout');
		});

		const usgs = await import('#lib/usgs/index.server.ts');
		const first = await usgs.fetchEarthquakes({ fetch: mockFetch });
		expect(first.cacheStatus).toBe('MISS');

		const start = performance.now();
		const second = await usgs.fetchEarthquakes({ fetch: mockFetch });
		const elapsed = performance.now() - start;

		expect(second.status).toBe(200);
		expect(second.cacheStatus).toBe('STALE');
		expect(second.body).toBe(SAMPLE_USGS);
		expect(elapsed).toBeLessThan(40);
	});

	it('deduplicates PHIVOLCS rows, caches intensities in SQLite, retries failed details, and survives upstream outage', async () => {
		const monthHtml = makePhivolcsMonthHtml([
			{
				href: '/2026_Earthquake_Information/December/2026_1218_0100_B1.html',
				date: '18 December 2026 - 09:00 AM',
				blue: true,
				loc: 'Manila'
			},
			// Duplicate row for the same href should only be fetched once.
			{
				href: '/2026_Earthquake_Information/December/2026_1218_0100_B1.html',
				date: '18 December 2026 - 09:00 AM',
				blue: true,
				loc: 'Manila'
			},
			{
				href: '/2026_Earthquake_Information/December/2026_1218_0200_B1.html',
				date: '18 December 2026 - 10:00 AM',
				blue: true,
				loc: 'Cebu'
			},
			{
				href: '/2026_Earthquake_Information/December/2026_1218_0300_B1.html',
				date: '18 December 2026 - 11:00 AM',
				blue: true,
				loc: 'Davao'
			},
			{
				href: '/2026_Earthquake_Information/December/2026_1218_0400_B1.html',
				date: '18 December 2026 - 12:00 PM',
				blue: false,
				loc: 'Baguio'
			}
		]);

		const detailHits: string[] = [];
		let failCebuOnce = true;

		const mockFetch = vi.fn(async (input: RequestInfo | URL) => {
			const url = String(input);
			if (url.includes('2026_1218_0100_B1.html')) {
				detailHits.push('manila');
				return new Response(makeDetailHtml('IV'), { status: 200 });
			}
			if (url.includes('2026_1218_0200_B1.html')) {
				detailHits.push('cebu');
				if (failCebuOnce) {
					failCebuOnce = false;
					return new Response('err', { status: 500 });
				}
				return new Response(makeDetailHtml('III'), { status: 200 });
			}
			if (url.includes('2026_1218_0300_B1.html')) {
				detailHits.push('davao');
				return new Response(makeDetailHtml(null), { status: 200 });
			}
			if (url.includes('EQLatest-Monthly')) {
				// Simulate last month failing: current month must still be served!
				return new Response('down', { status: 503 });
			}
			return new Response(monthHtml, {
				status: 200,
				headers: { 'last-modified': 'Fri, 18 Dec 2026 22:00:00 GMT' }
			});
		});

		const phivolcs = await import('#lib/phivolcs/index.server.ts');
		const first = await phivolcs.fetchPhivolcsEarthquakes({ fetch: mockFetch });
		expect(first.status).toBe(200);
		expect(first.cacheStatus).toBe('MISS');
		const parsed1 = JSON.parse(first.body!);
		expect(parsed1.features).toHaveLength(4);
		expect(detailHits.sort()).toEqual(['cebu', 'davao', 'manila']);
		expect(
			parsed1.features.find(
				(f: { properties: { place: string } }) => f.properties.place === 'Manila'
			).properties.mmi
		).toBe(4);
		expect(
			parsed1.features.find((f: { properties: { place: string } }) => f.properties.place === 'Cebu')
				.properties.mmi
		).toBeNull();
		expect(
			parsed1.features.find(
				(f: { properties: { place: string } }) => f.properties.place === 'Davao'
			).properties.mmi
		).toBeNull();

		// Second parse of the same HTML should ONLY retry Cebu (the failed detail page).
		detailHits.length = 0;
		const items2 = await phivolcs.getPhivolcsItemsFromMonthPage(monthHtml, { fetch: mockFetch });
		expect(detailHits).toEqual(['cebu']);
		expect(items2.find((i) => i.location === 'Manila')?.intensity).toBe(4);
		expect(items2.find((i) => i.location === 'Cebu')?.intensity).toBe(3);

		// Simulate server restart while PHIVOLCS is completely down -> serve from SQLite!
		vi.resetModules();
		const downFetch = vi.fn(async () => {
			throw new Error('PHIVOLCS down');
		});
		const phivolcs2 = await import('#lib/phivolcs/index.server.ts');
		const hydrated = await phivolcs2.fetchPhivolcsEarthquakes({ fetch: downFetch });
		expect(hydrated.status).toBe(200);
		expect(hydrated.cacheStatus).toBe('STALE'); // last month missing triggers background retry, current month served immediately!
		const parsedHydrated = JSON.parse(hydrated.body!);
		expect(parsedHydrated.features).toHaveLength(4);
	});

	it('returns 503 on cold USGS failure and applies 30s backoff on stale failures', async () => {
		vi.useFakeTimers({ toFake: ['Date'] });
		vi.setSystemTime(new Date('2026-12-18T12:00:00Z'));

		const usgs = await import('#lib/usgs/index.server.ts');
		let fail = true;
		let calls = 0;
		const mockFetch = vi.fn(async () => {
			calls++;
			if (fail) return new Response('err', { status: 503 });
			return new Response(SAMPLE_USGS, {
				status: 200,
				headers: {
					'last-modified': 'Fri, 18 Dec 2026 12:00:00 GMT',
					'cache-control': 'public, max-age=60'
				}
			});
		});

		const cold = await usgs.fetchEarthquakes({ fetch: mockFetch });
		expect(cold.status).toBe(503);
		expect(cold.body).toBeNull();
		expect(calls).toBe(1);

		// Populate cache, then expire it and fail once in the background.
		fail = false;
		const seeded = await usgs.fetchEarthquakes({ fetch: mockFetch });
		expect(seeded.status).toBe(200);
		expect(calls).toBe(2);

		fail = true;
		vi.setSystemTime(new Date('2026-12-18T12:02:00Z'));
		const stale1 = await usgs.fetchEarthquakes({ fetch: mockFetch });
		expect(stale1.cacheStatus).toBe('STALE');
		await vi.waitFor(() => expect(calls).toBe(3));
		await new Promise((r) => setTimeout(r, 10));

		// Within 30s backoff window: no new upstream call.
		vi.setSystemTime(new Date('2026-12-18T12:02:15Z'));
		const stale2 = await usgs.fetchEarthquakes({ fetch: mockFetch });
		expect(stale2.cacheStatus).toBe('STALE');
		expect(calls).toBe(3);

		// Past 30s backoff window: retries again.
		vi.setSystemTime(new Date('2026-12-18T12:02:35Z'));
		await usgs.fetchEarthquakes({ fetch: mockFetch });
		await vi.waitFor(() => expect(calls).toBe(4));
	});

	it('returns 503 on cold PHIVOLCS failure and applies 60s backoff on stale failures', async () => {
		vi.useFakeTimers({ toFake: ['Date'] });
		vi.setSystemTime(new Date('2026-12-18T12:00:00Z'));

		const monthHtml = makePhivolcsMonthHtml([
			{
				href: '/2026_Earthquake_Information/December/2026_1218_0100_B1.html',
				date: '18 December 2026 - 09:00 AM',
				blue: false,
				loc: 'Manila'
			}
		]);
		let fail = true;
		let currentCalls = 0;
		const mockFetch = vi.fn(async (input: RequestInfo | URL) => {
			const url = String(input);
			if (!url.includes('EQLatest-Monthly')) currentCalls++;
			if (fail) return new Response('err', { status: 503 });
			return new Response(monthHtml, {
				status: 200,
				headers: { 'last-modified': 'Fri, 18 Dec 2026 12:00:00 GMT' }
			});
		});

		const phivolcs = await import('#lib/phivolcs/index.server.ts');
		const cold = await phivolcs.fetchPhivolcsEarthquakes({ fetch: mockFetch });
		expect(cold.status).toBe(503);
		expect(currentCalls).toBe(1);

		fail = false;
		const seeded = await phivolcs.fetchPhivolcsEarthquakes({ fetch: mockFetch });
		expect(seeded.status).toBe(200);
		expect(currentCalls).toBe(2);

		fail = true;
		vi.setSystemTime(new Date('2026-12-18T12:06:00Z'));
		await phivolcs.fetchPhivolcsEarthquakes({ fetch: mockFetch });
		await vi.waitFor(() => expect(currentCalls).toBe(3));
		await new Promise((r) => setTimeout(r, 10));

		vi.setSystemTime(new Date('2026-12-18T12:06:30Z'));
		const duringBackoff = await phivolcs.fetchPhivolcsEarthquakes({ fetch: mockFetch });
		expect(duringBackoff.cacheStatus).toBe('STALE');
		expect(currentCalls).toBe(3);

		vi.setSystemTime(new Date('2026-12-18T12:07:05Z'));
		await phivolcs.fetchPhivolcsEarthquakes({ fetch: mockFetch });
		await vi.waitFor(() => expect(currentCalls).toBe(4));
	});

	it('refreshes USGS and PHIVOLCS expiry on upstream 304 without wiping cached body', async () => {
		vi.useFakeTimers({ toFake: ['Date'] });
		vi.setSystemTime(new Date('2026-12-18T12:00:00Z'));

		const usgs = await import('#lib/usgs/index.server.ts');
		const cache = await import('#lib/server/cache.ts');
		let usgsCalls = 0;
		const usgsFetch = vi.fn(async () => {
			usgsCalls++;
			if (usgsCalls === 1) {
				return new Response(SAMPLE_USGS, {
					status: 200,
					headers: {
						'last-modified': 'Fri, 18 Dec 2026 12:00:00 GMT',
						'cache-control': 'public, max-age=60'
					}
				});
			}
			return new Response(null, {
				status: 304,
				headers: { 'cache-control': 'public, max-age=120' }
			});
		});

		await usgs.fetchEarthquakes({ fetch: usgsFetch });
		vi.setSystemTime(new Date('2026-12-18T12:02:00Z'));
		const staleUsgs = await usgs.fetchEarthquakes({ fetch: usgsFetch });
		expect(staleUsgs.cacheStatus).toBe('STALE');
		await vi.waitFor(() => expect(usgsCalls).toBe(2));
		await vi.waitFor(async () => {
			const row = await cache.getFeedCache('usgs');
			expect(row?.expiresAt).toBe(new Date('2026-12-18T12:04:00Z').getTime());
			expect(row?.body).toBe(SAMPLE_USGS);
		});
		const hitUsgs = await usgs.fetchEarthquakes({ fetch: usgsFetch });
		expect(hitUsgs.cacheStatus).toBe('HIT');
		expect(hitUsgs.body).toBe(SAMPLE_USGS);

		const monthHtml = makePhivolcsMonthHtml([
			{
				href: '/2026_Earthquake_Information/December/2026_1218_0100_B1.html',
				date: '18 December 2026 - 09:00 AM',
				blue: false,
				loc: 'Manila'
			}
		]);
		const phivolcs = await import('#lib/phivolcs/index.server.ts');
		let pCalls = 0;
		const pFetch = vi.fn(async () => {
			pCalls++;
			if (pCalls <= 2) {
				return new Response(monthHtml, {
					status: 200,
					headers: { 'last-modified': 'Fri, 18 Dec 2026 12:00:00 GMT' }
				});
			}
			return new Response(null, { status: 304 });
		});

		await phivolcs.fetchPhivolcsEarthquakes({ fetch: pFetch });
		vi.setSystemTime(new Date('2026-12-18T12:08:00Z'));
		const staleP = await phivolcs.fetchPhivolcsEarthquakes({ fetch: pFetch });
		expect(staleP.cacheStatus).toBe('STALE');
		await vi.waitFor(() => expect(pCalls).toBe(3));
		await vi.waitFor(async () => {
			const row = await cache.getFeedCache('phivolcs:2026-12');
			expect(row?.fetchedAt).toBe(new Date('2026-12-18T12:08:00Z').getTime());
			expect(JSON.parse(row!.body).features).toHaveLength(1);
		});
		const hitP = await phivolcs.fetchPhivolcsEarthquakes({ fetch: pFetch });
		expect(hitP.cacheStatus).toBe('HIT');
		expect(JSON.parse(hitP.body!).features).toHaveLength(1);
	});

	it('keeps previous USGS cache when background refresh returns invalid JSON or bad schema', async () => {
		vi.useFakeTimers({ toFake: ['Date'] });
		vi.setSystemTime(new Date('2026-12-18T12:00:00Z'));

		const usgs = await import('#lib/usgs/index.server.ts');
		let call = 0;
		const mockFetch = vi.fn(async () => {
			call++;
			if (call === 1) {
				return new Response(SAMPLE_USGS, {
					status: 200,
					headers: { 'cache-control': 'public, max-age=60' }
				});
			}
			if (call === 2) return new Response('{not-json', { status: 200 });
			return new Response(JSON.stringify({ type: 'Wrong' }), { status: 200 });
		});

		await usgs.fetchEarthquakes({ fetch: mockFetch });

		vi.setSystemTime(new Date('2026-12-18T12:02:00Z'));
		const afterBadJson = await usgs.fetchEarthquakes({ fetch: mockFetch });
		expect(afterBadJson.body).toBe(SAMPLE_USGS);
		await vi.waitFor(() => expect(call).toBe(2));
		await new Promise((r) => setTimeout(r, 10));

		vi.setSystemTime(new Date('2026-12-18T12:03:00Z'));
		const afterBadSchema = await usgs.fetchEarthquakes({ fetch: mockFetch });
		expect(afterBadSchema.body).toBe(SAMPLE_USGS);
		await vi.waitFor(() => expect(call).toBe(3));
		await new Promise((r) => setTimeout(r, 10));

		const finalCheck = await usgs.fetchEarthquakes({ fetch: mockFetch });
		expect(finalCheck.status).toBe(200);
		expect(finalCheck.body).toBe(SAMPLE_USGS);
	});

	it('caps concurrent PHIVOLCS detail-page fetches', async () => {
		const rows = Array.from({ length: 12 }, (_, i) => ({
			href: `/2026_Earthquake_Information/December/2026_1218_${String(i).padStart(4, '0')}_B1.html`,
			date: '18 December 2026 - 09:00 AM',
			blue: true,
			loc: `Loc ${i}`
		}));
		const html = makePhivolcsMonthHtml(rows);

		let inFlight = 0;
		let peakInFlight = 0;
		const mockFetch = vi.fn(async () => {
			inFlight++;
			peakInFlight = Math.max(peakInFlight, inFlight);
			await new Promise((r) => setTimeout(r, 15));
			inFlight--;
			return new Response(makeDetailHtml('II'), { status: 200 });
		});

		const phivolcs = await import('#lib/phivolcs/index.server.ts');
		const items = await phivolcs.getPhivolcsItemsFromMonthPage(html, {
			fetch: mockFetch,
			concurrency: 3
		});

		expect(items).toHaveLength(12);
		expect(items.every((item) => item.intensity === 2)).toBe(true);
		expect(peakInFlight).toBeLessThanOrEqual(3);
		expect(peakInFlight).toBeGreaterThan(1);
	});

	it('handles PHIVOLCS January rollover, 6h lastMonth TTL, and if-modified-since 304', async () => {
		vi.useFakeTimers({ toFake: ['Date'] });
		vi.setSystemTime(new Date(2026, 0, 15, 12, 0, 0));

		const lastModified = 'Thu, 15 Jan 2026 12:00:00 GMT';
		const requestedUrls: string[] = [];
		const monthHtml = makePhivolcsMonthHtml([
			{
				href: '/2026_Earthquake_Information/January/2026_0115_0100_B1.html',
				date: '15 January 2026 - 09:00 AM',
				blue: false,
				loc: 'Manila'
			}
		]);
		const mockFetch = vi.fn(async (input: RequestInfo | URL) => {
			requestedUrls.push(String(input));
			return new Response(monthHtml, {
				status: 200,
				headers: { 'last-modified': lastModified }
			});
		});

		const phivolcs = await import('#lib/phivolcs/index.server.ts');
		const first = await phivolcs.fetchPhivolcsEarthquakes({ fetch: mockFetch });
		expect(first.status).toBe(200);
		expect(requestedUrls).toContain(
			'https://earthquake.phivolcs.dost.gov.ph/EQLatest-Monthly/2025/2025_December.html'
		);
		expect(requestedUrls).toContain('https://earthquake.phivolcs.dost.gov.ph');

		const notMod = await phivolcs.fetchPhivolcsEarthquakes({
			fetch: mockFetch,
			ifModifiedSince: lastModified
		});
		expect(notMod.status).toBe(304);
		expect(notMod.body).toBeNull();

		// After 6 minutes: current month refreshes, fresh lastMonth (6h TTL) does not.
		requestedUrls.length = 0;
		vi.setSystemTime(new Date(2026, 0, 15, 12, 6, 0));
		const stale = await phivolcs.fetchPhivolcsEarthquakes({ fetch: mockFetch });
		expect(stale.cacheStatus).toBe('STALE');
		await vi.waitFor(() =>
			expect(requestedUrls).toEqual(['https://earthquake.phivolcs.dost.gov.ph'])
		);
		await new Promise((r) => setTimeout(r, 10));
	});

	it('chunks SQLite intensity reads across more than 500 URLs', async () => {
		const cache = await import('#lib/server/cache.ts');
		const entries = Array.from({ length: 505 }, (_, i) => ({
			url: `https://earthquake.phivolcs.dost.gov.ph/item-${i}.html`,
			intensity: i % 5 === 0 ? null : (i % 10) + 1,
			fetchedAt: 1700000000000
		}));

		await cache.setPhivolcsIntensities(entries);
		const map = await cache.getPhivolcsIntensities(entries.map((e) => e.url));

		expect(map.size).toBe(505);
		expect(map.get(entries[0].url)).toBeNull();
		expect(map.get(entries[1].url)).toBe(2);
		expect(map.get(entries[504].url)).toBe(5);
	});

	it('strips non-Philippines USGS features before validation and updates metadata.count', async () => {
		const rawWithForeign = JSON.stringify({
			...JSON.parse(SAMPLE_USGS),
			metadata: { ...JSON.parse(SAMPLE_USGS).metadata, count: 2 },
			features: [
				JSON.parse(SAMPLE_USGS).features[0],
				// Intentionally malformed non-PH feature: filtering first keeps PH ingest healthy.
				{ type: 'Feature', properties: { place: '10 km W of Los Angeles, CA', mag: 'bad' } }
			]
		});
		const mockFetch = vi.fn(
			async () =>
				new Response(rawWithForeign, {
					status: 200,
					headers: { 'cache-control': 'public, max-age=60' }
				})
		);

		const usgs = await import('#lib/usgs/index.server.ts');
		const result = await usgs.fetchEarthquakes({ fetch: mockFetch });
		expect(result.status).toBe(200);
		const parsed = JSON.parse(result.body!);
		expect(parsed.metadata.count).toBe(1);
		expect(parsed.features).toHaveLength(1);
		expect(parsed.features[0].properties.place).toContain('Philippines');
	});

	it('deduplicates PHIVOLCS events across month boundary, uses Manila time, and ignores unknown intensity words', async () => {
		vi.useFakeTimers({ toFake: ['Date'] });
		// 2025-12-31 17:00 UTC is 2026-01-01 01:00 Asia/Manila.
		vi.setSystemTime(new Date('2025-12-31T17:00:00Z'));

		const sharedHref = '/2025_Earthquake_Information/December/2025_1231_2300_B1.html';
		const currentHtml = makePhivolcsMonthHtml([
			{ href: sharedHref, date: '31 December 2025 - 11:00 PM', blue: true, loc: 'Manila' }
		]);
		const lastHtml = makePhivolcsMonthHtml([
			{ href: sharedHref, date: '31 December 2025 - 11:00 PM', blue: false, loc: 'Manila' }
		]);
		const requestedUrls: string[] = [];
		const mockFetch = vi.fn(async (input: RequestInfo | URL) => {
			const url = String(input);
			requestedUrls.push(url);
			if (url.includes(sharedHref)) {
				return new Response(
					'<table class="MsoNormalTable"><tr><td><table class="MsoNormalTable"><tbody><tr><td><p class="MsoNormal"><b>Reported Intensities:</b></p></td><td>Intensity of shaking; Intensity IV - Manila</td></tr></tbody></table></td></tr></table>',
					{ status: 200 }
				);
			}
			if (url.includes('EQLatest-Monthly')) {
				return new Response(lastHtml, { status: 200 });
			}
			return new Response(currentHtml, { status: 200 });
		});

		const phivolcs = await import('#lib/phivolcs/index.server.ts');
		const result = await phivolcs.fetchPhivolcsEarthquakes({ fetch: mockFetch });
		expect(result.status).toBe(200);
		expect(requestedUrls).toContain(
			'https://earthquake.phivolcs.dost.gov.ph/EQLatest-Monthly/2025/2025_December.html'
		);
		const parsed = JSON.parse(result.body!);
		expect(parsed.metadata.count).toBe(1);
		expect(parsed.features).toHaveLength(1);
		// Current-month entry (with scraped intensity IV) wins over last-month entry.
		expect(parsed.features[0].properties.mmi).toBe(4);
	});

	it('omits empty if-modified-since header and handles 304 and invalid JSON in fetchEarthquakeFeed', async () => {
		const { fetchEarthquakeFeed } = await import('#lib/feed.ts');
		const seenHeaders: Array<HeadersInit | undefined> = [];
		const mockFetch = vi.fn(async (_url: RequestInfo | URL, init?: RequestInit) => {
			seenHeaders.push(init?.headers);
			if (seenHeaders.length === 1) return new Response(null, { status: 304 });
			return new Response('{bad', { status: 200 });
		});

		const r1 = await fetchEarthquakeFeed(mockFetch, '/api/earthquakes/usgs', {
			ifModifiedSince: null
		});
		expect(seenHeaders[0]).toBeUndefined();
		expect(r1).toEqual({ data: null, lastModified: null });

		const r2 = await fetchEarthquakeFeed(mockFetch, '/api/earthquakes/usgs', {
			ifModifiedSince: 'Fri, 18 Dec 2026 22:00:00 GMT'
		});
		expect(seenHeaders[1]).toEqual({ 'if-modified-since': 'Fri, 18 Dec 2026 22:00:00 GMT' });
		expect(r2).toEqual({ data: null, lastModified: null });
	});

	it('sets expected headers and status codes on USGS and PHIVOLCS GET route handlers', async () => {
		const lastModified = 'Fri, 18 Dec 2026 22:00:00 GMT';
		const monthHtml = makePhivolcsMonthHtml([
			{
				href: '/2026_Earthquake_Information/December/2026_1218_0100_B1.html',
				date: '18 December 2026 - 09:00 AM',
				blue: false,
				loc: 'Manila'
			}
		]);
		const mockFetch = vi.fn(async (input: RequestInfo | URL) => {
			const url = String(input);
			if (url.includes('earthquake.usgs.gov')) {
				return new Response(SAMPLE_USGS, {
					status: 200,
					headers: {
						'last-modified': lastModified,
						'cache-control': 'public, max-age=60'
					}
				});
			}
			return new Response(monthHtml, {
				status: 200,
				headers: { 'last-modified': lastModified }
			});
		});
		vi.stubGlobal('fetch', mockFetch);

		const usgsRoute = await import('../../routes/api/earthquakes/usgs/+server');
		const phivolcsRoute = await import('../../routes/api/earthquakes/phivolcs/+server');
		const makeEvent = (url: string, headers?: Record<string, string>) => ({
			request: new Request(url, { headers })
		});

		const usgsRes = await usgsRoute.GET(
			makeEvent('http://localhost/api/earthquakes/usgs') as Parameters<typeof usgsRoute.GET>[0]
		);
		expect(usgsRes.status).toBe(200);
		expect(usgsRes.headers.get('content-type')).toBe('application/json');
		expect(usgsRes.headers.get('last-modified')).toBe(lastModified);
		expect(usgsRes.headers.get('x-cache-status')).toBe('MISS');
		expect(usgsRes.headers.get('x-cache-age')).toBe('0');
		expect(usgsRes.headers.get('cache-control')).toBe(
			'public, max-age=60, stale-while-revalidate=3600'
		);
		expect(await usgsRes.text()).toBe(SAMPLE_USGS);

		const usgs304 = await usgsRoute.GET(
			makeEvent('http://localhost/api/earthquakes/usgs', {
				'if-modified-since': lastModified
			}) as Parameters<typeof usgsRoute.GET>[0]
		);
		expect(usgs304.status).toBe(304);
		expect(usgs304.headers.get('x-cache-status')).toBe('HIT');

		const pRes = await phivolcsRoute.GET(
			makeEvent('http://localhost/api/earthquakes/phivolcs') as Parameters<
				typeof phivolcsRoute.GET
			>[0]
		);
		expect(pRes.status).toBe(200);
		expect(pRes.headers.get('content-type')).toBe('application/json');
		expect(pRes.headers.get('last-modified')).toBe(lastModified);
		expect(pRes.headers.get('x-cache-status')).toBe('MISS');
		expect(pRes.headers.get('x-cache-age')).toBe('0');
		expect(pRes.headers.get('cache-control')).toBe(
			'public, max-age=300, stale-while-revalidate=3600'
		);

		const p304 = await phivolcsRoute.GET(
			makeEvent('http://localhost/api/earthquakes/phivolcs', {
				'if-modified-since': lastModified
			}) as Parameters<typeof phivolcsRoute.GET>[0]
		);
		expect(p304.status).toBe(304);
		expect(p304.headers.get('x-cache-status')).toBe('HIT');
	});
});
