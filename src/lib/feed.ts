import { earthquakeDataSchema, type EarthquakeData } from '#lib/usgs/schema.ts';

export interface FeedFetchResult {
	data: EarthquakeData | null;
	lastModified: string | null;
}

export async function fetchEarthquakeFeed(
	fetchFn: typeof fetch,
	url: string,
	{ ifModifiedSince, signal }: { ifModifiedSince?: string | null; signal?: AbortSignal } = {}
): Promise<FeedFetchResult> {
	try {
		const headers = ifModifiedSince ? { 'if-modified-since': ifModifiedSince } : undefined;
		const response = await fetchFn(url, { headers, signal });
		if (!response.ok) {
			return { data: null, lastModified: null };
		}
		const data = earthquakeDataSchema.parse(await response.json());
		return {
			data,
			lastModified: response.headers.get('last-modified')
		};
	} catch {
		return { data: null, lastModified: null };
	}
}
