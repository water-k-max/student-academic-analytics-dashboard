import { extname, join, resolve, sep } from 'node:path';
import { readFile } from 'node:fs/promises';
import { config, paths } from './config.js';

export const MAX_JSON_BYTES = 256 * 1024;
export const MAX_UPLOAD_BYTES = 8 * 1024 * 1024;

const MIME = {
  '.html': 'text/html; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.csv': 'text/csv; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.ico': 'image/x-icon',
  '.woff2': 'font/woff2'
};

export class HttpError extends Error {
  constructor(status, message, details = null) {
    super(message);
    this.status = status;
    this.details = details;
  }
}

/** 3.13 - the headers a dashboard holding academic data should always send. */
export function securityHeaders() {
  return {
    // Scripts stay same-origin only, which is what matters for a page showing student records.
    // Inline styles are allowed because the attendance bars and the chart are positioned from
    // data; they cannot read anything, so they are not the risk this policy is guarding.
    'Content-Security-Policy': [
      "default-src 'self'",
      "script-src 'self'",
      "style-src 'self' 'unsafe-inline' https://fonts.googleapis.com",
      "font-src 'self' https://fonts.gstatic.com",
      "img-src 'self' data:",
      "connect-src 'self'",
      "form-action 'self'",
      "frame-ancestors 'none'",
      "base-uri 'self'",
      "object-src 'none'"
    ].join('; '),
    'X-Content-Type-Options': 'nosniff',
    'Referrer-Policy': 'no-referrer',
    'X-Frame-Options': 'DENY',
    'Permissions-Policy': 'camera=(), microphone=(), geolocation=()',
    'Cache-Control': 'no-store'
  };
}

export function sendJson(res, status, payload, extraHeaders = {}) {
  const body = JSON.stringify(payload);
  res.writeHead(status, {
    'Content-Type': 'application/json; charset=utf-8',
    'Content-Length': Buffer.byteLength(body),
    ...securityHeaders(),
    ...extraHeaders
  });
  res.end(body);
}

export function sendText(res, status, body, contentType = 'text/plain; charset=utf-8', extraHeaders = {}) {
  const buffer = Buffer.from(body);
  res.writeHead(status, {
    'Content-Type': contentType,
    'Content-Length': buffer.length,
    ...securityHeaders(),
    ...extraHeaders
  });
  res.end(buffer);
}

export function readBody(req, limit = MAX_JSON_BYTES) {
  return new Promise((resolvePromise, rejectPromise) => {
    const chunks = [];
    let size = 0;
    req.on('data', chunk => {
      size += chunk.length;
      if (size > limit) {
        rejectPromise(new HttpError(413, `That is larger than the ${Math.round(limit / 1024)} KB limit for this endpoint.`));
        req.destroy();
        return;
      }
      chunks.push(chunk);
    });
    req.on('end', () => resolvePromise(Buffer.concat(chunks)));
    req.on('error', rejectPromise);
  });
}

export async function readJson(req) {
  const raw = await readBody(req, MAX_JSON_BYTES);
  if (!raw.length) return {};
  try {
    return JSON.parse(raw.toString('utf8'));
  } catch {
    throw new HttpError(400, 'The request body is not valid JSON.');
  }
}

export async function readText(req, limit = MAX_UPLOAD_BYTES) {
  const raw = await readBody(req, limit);
  return raw.toString('utf8').replace(/^/, '');
}

/** Tiny path-pattern matcher: '/api/students/:id/dashboard' -> params object. */
export function matchPattern(pattern, pathname) {
  const a = pattern.split('/').filter(Boolean);
  const b = pathname.split('/').filter(Boolean);
  if (a.length !== b.length) return null;
  const params = {};
  for (let i = 0; i < a.length; i++) {
    if (a[i].startsWith(':')) {
      params[a[i].slice(1)] = decodeURIComponent(b[i]);
    } else if (a[i] !== b[i]) {
      return null;
    }
  }
  return params;
}

export function clientIp(req) {
  return req.socket?.remoteAddress ?? null;
}

/** Static console files. Anything outside public/ is refused, so a crafted path cannot read the disk. */
export async function serveStatic(pathname, res) {
  const relative = pathname === '/' ? 'index.html' : pathname.replace(/^\/+/, '');
  const target = resolve(join(paths.public, relative));
  if (target !== resolve(paths.public) && !target.startsWith(resolve(paths.public) + sep)) {
    throw new HttpError(404, 'Not found.');
  }
  let data;
  try {
    data = await readFile(target);
  } catch {
    throw new HttpError(404, 'Not found.');
  }
  const type = MIME[extname(target).toLowerCase()] ?? 'application/octet-stream';
  const extension = extname(target).toLowerCase();
  res.writeHead(200, {
    'Content-Type': type,
    'Content-Length': data.length,
    ...securityHeaders(),
    // The console's own code is never cached. A browser holding an older app.js would keep
    // showing an older picture of what a role may see, which is a correctness and privacy risk
    // on a page full of student records - and these files are a few kilobytes, so there is
    // nothing worth saving. Only fonts and images get a cache lifetime.
    'Cache-Control': ['.html', '.css', '.js'].includes(extension) ? 'no-store' : 'public, max-age=3600'
  });
  res.end(data);
}
