import { Context, Next } from 'hono';
import type { Env } from '../types';
import { Errors } from '../errors';

function validateToken(c: Context<{ Bindings: Env }>, expectedToken: string): Response | null {
  const authHeader = c.req.header('Authorization');

  if (!authHeader) {
    return c.json(Errors.MISSING_AUTH_HEADER, 401);
  }

  const [scheme, token] = authHeader.split(' ');

  if (scheme !== 'Bearer' || !token) {
    return c.json(Errors.INVALID_AUTH_FORMAT, 401);
  }

  if (!expectedToken || token !== expectedToken) {
    return c.json(Errors.INVALID_TOKEN, 403);
  }

  return null;
}

/** Whether the deployment says, in so many words, that anyone may read. */
function readsArePublic(env: Env): boolean {
  const value = env.R2INDEX_PUBLIC_READS;
  return value === true || (typeof value === 'string' && value.trim().toLowerCase() === 'true');
}

export async function readAuthMiddleware(c: Context<{ Bindings: Env }>, next: Next) {
  const readToken = c.env.R2INDEX_READ_TOKEN;
  const writeToken = c.env.R2INDEX_WRITE_TOKEN;

  // Reads are public only where the deployment asks for it (R2INDEX_PUBLIC_READS).
  // A read token that is missing opens nothing: the write token still reads.
  if (!readToken && readsArePublic(c.env)) {
    await next();
    return;
  }

  // Accept either the read token or the write token for read operations
  const authHeader = c.req.header('Authorization');

  if (!authHeader) {
    return c.json(Errors.MISSING_AUTH_HEADER, 401);
  }

  const [scheme, token] = authHeader.split(' ');

  if (scheme !== 'Bearer' || !token) {
    return c.json(Errors.INVALID_AUTH_FORMAT, 401);
  }

  if (!(readToken && token === readToken) && !(writeToken && token === writeToken)) {
    return c.json(Errors.INVALID_TOKEN, 403);
  }

  await next();
}

export async function writeAuthMiddleware(c: Context<{ Bindings: Env }>, next: Next) {
  const error = validateToken(c, c.env.R2INDEX_WRITE_TOKEN);
  if (error) return error;

  await next();
}
