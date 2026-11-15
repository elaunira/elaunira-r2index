import { Hono } from 'hono';
import type { Env, Variables } from '../types';
import { createDownload } from '../db/downloads';
import { validationError } from '../errors';
import { createDownloadSchema } from '../validation';
import { hashIpFor, storesIpAddress } from '../ip-hash';
import { sanitizeCountry } from '../country';

const app = new Hono<{ Bindings: Env; Variables: Variables }>();

// Record a download
app.post('/', async (c) => {
  const body = await c.req.json();
  const parsed = createDownloadSchema.safeParse(body);

  if (!parsed.success) {
    return c.json(validationError(parsed.error.flatten().fieldErrors), 400);
  }

  const download = await createDownload(c.get('db'), { ...parsed.data, country: sanitizeCountry(parsed.data.country) }, {
    ipHash: await hashIpFor(c.env, parsed.data.ip_address),
    keepAddress: storesIpAddress(c.env),
  });
  return c.json(download, 201);
});

export default app;
