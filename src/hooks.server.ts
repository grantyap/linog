import type { Handle } from '@sveltejs/kit/hooks';

export const handle: Handle = async ({ event, resolve }) => {
	return await resolve(event, {
		filterSerializedResponseHeaders: (name) => name === 'last-modified'
	});
};
