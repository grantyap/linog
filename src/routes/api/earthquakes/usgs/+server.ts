import { toFeedResponse } from '#lib/server/cache.ts';
import { fetchEarthquakes } from '#lib/usgs/index.server.ts';
import type { RequestHandler } from './$types';

export const GET: RequestHandler = async ({ request }) => {
	const result = await fetchEarthquakes({
		ifModifiedSince: request.headers.get('if-modified-since')
	});
	return toFeedResponse(result, 60);
};
