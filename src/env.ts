import { defineEnvVars } from '@sveltejs/kit/env';

// Optional so builds and startup work without DATABASE_URL; src/lib/server/db checks it at import time.
export const variables = defineEnvVars({ DATABASE_URL: { schema: (input) => input } });
