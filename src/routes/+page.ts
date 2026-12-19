import { fetchEarthquakeFeed } from '$lib/feed';
import type { PageLoad } from './$types';

export const load: PageLoad = ({ fetch }) => ({
	usgsPromise: fetchEarthquakeFeed(fetch, '/api/earthquakes/usgs'),
	phivolcsPromise: fetchEarthquakeFeed(fetch, '/api/earthquakes/phivolcs')
});
