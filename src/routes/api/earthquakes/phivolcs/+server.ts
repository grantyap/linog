import { fetchPhivolcsEarthquakes } from '#lib/phivolcs/index.server.ts';
import { toFeedResponse } from '#lib/server/cache.ts';
import type { RequestHandler } from './$types';

export const GET: RequestHandler = async ({ request }) => {
	const result = await fetchPhivolcsEarthquakes({
		ifModifiedSince: request.headers.get('if-modified-since')
	});
	return toFeedResponse(result, 300);
};
