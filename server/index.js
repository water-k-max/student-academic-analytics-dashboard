import http from 'node:http';
import { config, openDatabase, migrate } from './config.js';
import {
  HttpError, sendJson, sendText, readJson, readText, matchPattern,
  serveStatic, MAX_UPLOAD_BYTES
} from './http.js';
import { resolveSession, sessionCookieToken, cookieHeader } from './auth.js';
import { buildRoutes } from './routes/api.js';

/**
 * Presentation tier in front of the application tier: it terminates HTTP, resolves the
 * session, refuses the wrong role before a handler runs, and turns handler results into
 * responses. The three tiers are browser -> this server -> services -> SQLite (3.9).
 */
export function createServer(db) {
  const routes = buildRoutes(db);

  const find = (method, pathname) => {
    let pathMatched = false;
    for (const route of routes) {
      const params = matchPattern(route.path, pathname);
      if (!params) continue;
      pathMatched = true;
      if (route.method === method) return { route, params };
    }
    if (pathMatched) throw new HttpError(405, `${method} is not allowed on that endpoint.`);
    return null;
  };

  return http.createServer(async (req, res) => {
    const url = new URL(req.url, `http://${req.headers.host ?? 'localhost'}`);
    const pathname = url.pathname;

    res.setHeader('X-Content-Type-Options', 'nosniff');

    try {
      if (!pathname.startsWith('/api/')) {
        if (req.method !== 'GET' && req.method !== 'HEAD') {
          throw new HttpError(405, 'Only GET is supported for the console files.');
        }
        await serveStatic(pathname, res);
        return;
      }

      const matched = find(req.method, pathname);
      if (!matched) throw new HttpError(404, 'No such endpoint.');
      const { route, params } = matched;

      const token = sessionCookieToken(req);
      const principal = route.anonymous ? null : resolveSession(db, token);

      // TC03: the role test happens here, before any handler reads a single row.
      if (!route.anonymous) {
        if (!principal) {
          throw new HttpError(401, 'Your session has ended. Sign in again to continue.');
        }
        if (route.roles && !route.roles.includes(principal.role)) {
          auditDenial(db, principal, req, route, pathname);
          throw new HttpError(403, 'Your role does not allow this action.');
        }
      }

      let body = {};
      let text = '';
      if (route.method !== 'GET' && route.method !== 'DELETE') {
        const contentType = String(req.headers['content-type'] ?? '').split(';')[0].trim().toLowerCase();
        // Requiring a non-simple content type blocks a cross-site form post from reaching a
        // state-changing endpoint; the session cookie is SameSite=Strict as well (3.13).
        if (route.body === 'csv') {
          if (!['text/csv', 'text/plain', 'application/octet-stream'].includes(contentType)) {
            throw new HttpError(415, 'Upload the file as text/csv.');
          }
          text = await readText(req, route.maxBytes ?? MAX_UPLOAD_BYTES);
        } else {
          if (contentType && contentType !== 'application/json') {
            throw new HttpError(415, 'Send a JSON body for this endpoint.');
          }
          body = await readJson(req);
        }
      }

      const result = await route.handler({
        db, req, res, params, query: Object.fromEntries(url.searchParams),
        body, text, principal, token, ip: req.socket?.remoteAddress ?? null
      });

      if (res.writableEnded) return;

      if (result?.raw != null) {
        sendText(res, result.status ?? 200, result.raw, result.contentType, result.headers ?? {});
        return;
      }

      const extra = {};
      if (result?.cookie?.token) {
        extra['Set-Cookie'] = cookieHeader(result.cookie.token, result.cookie.expires, {});
      } else if (result?.clearCookie) {
        extra['Set-Cookie'] = cookieHeader('', new Date(0).toISOString(), { clear: true });
      }
      const payload = result && Object.prototype.hasOwnProperty.call(result, 'body')
        ? result.body
        : omit(result, ['status', 'cookie', 'clearCookie', 'raw']);
      sendJson(res, result?.status ?? 200, payload, extra);
    } catch (error) {
      respond(res, error);
    }
  });
}

function omit(object, keys) {
  if (!object || typeof object !== 'object') return object ?? {};
  const out = {};
  for (const [k, v] of Object.entries(object)) if (!keys.includes(k)) out[k] = v;
  return out;
}

function respond(res, error) {
  if (error instanceof HttpError) {
    sendJson(res, error.status, { error: error.message, details: error.details ?? undefined });
    return;
  }
  // 3.13: an unexpected failure is reported without echoing internals to the browser.
  console.error('[dashboard] unhandled error:', error?.stack ?? error);
  sendJson(res, 500, { error: 'The request could not be completed. The details were recorded in the server log.' });
}

function auditDenial(db, principal, req, route, pathname) {
  try {
    db.prepare(`INSERT INTO audit_logs (user_id, username, action, entity_type, entity_id, summary, ip, time)
      VALUES (?, ?, 'auth.denied', 'endpoint', ?, ?, ?, ?)`)
      .run(principal.userId, principal.username, `${route.method} ${route.path}`,
        `${principal.role} attempted ${req.method} ${pathname}`, req.socket?.remoteAddress ?? null,
        new Date().toISOString());
  } catch {
    // A denial must still be refused even if the log write itself fails.
  }
}

export function start({ db: existingDb = null, dbFile = config.dbFile, port = config.port, host = config.host } = {}) {
  const db = existingDb ?? openDatabase(dbFile);
  if (!existingDb) migrate(db);
  const server = createServer(db);
  return new Promise((resolve) => {
    server.listen(port, host, () => {
      const address = server.address();
      resolve({ server, db, port: address.port, url: `http://${host === '0.0.0.0' ? 'localhost' : host}:${address.port}` });
    });
  });
}
