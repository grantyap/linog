import { fetchPhivolcsEarthquakes } from '$lib/phivolcs/index.server';
import { toFeedResponse } from '$lib/server/cache';
import type { RequestHandler } from './$types';

export const GET: RequestHandler = async ({ request }) => {
	const result = await fetchPhivolcsEarthquakes({
		ifModifiedSince: request.headers.get('if-modified-since')
	});
	return toFeedResponse(result, 300);
};
