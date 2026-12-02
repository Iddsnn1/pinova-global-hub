import type { IncomingMessage, ServerResponse } from 'node:http';

const BUILT_IN_ORIGINS = new Set([
  'https://iddsnn.com',
  'https://www.iddsnn.com',
  'https://preview.iddsnn.com'
]);

function isAllowedOrigin(origin: string): boolean {
  let parsed: URL;
  try {
    parsed = new URL(origin);
  } catch {
    return false;
  }

  if (parsed.origin !== origin) return false;
  const hostname = parsed.hostname.toLowerCase();
  const production = process.env.NODE_ENV === 'production';

  if (
    !production &&
    parsed.protocol === 'http:' &&
    (hostname === 'localhost' || hostname === '127.0.0.1')
  ) return true;
  if (parsed.protocol !== 'https:') return false;
  if (BUILT_IN_ORIGINS.has(origin)) return true;
  if (hostname === 'minepi.com' || hostname.endsWith('.minepi.com')) return true;

  const configured = String(process.env.PINOVA_ALLOWED_ORIGINS || '')
    .split(',')
    .map((value) => value.trim())
    .filter(Boolean);
  return configured.includes(origin);
}

/**
 * Apply a strict origin allowlist to the standalone Vercel API routes and
 * Express server. Requests without an Origin header remain available to
 * server-to-server clients; CORS is not an authentication mechanism.
 */
export function applyPiNovaCors(
  req: Pick<IncomingMessage, 'headers'>,
  res: Pick<ServerResponse, 'setHeader'>,
  methods = 'GET, POST, PUT, PATCH, DELETE, OPTIONS'
): boolean {
  const rawOrigin = req.headers.origin;
  const origin = Array.isArray(rawOrigin) ? rawOrigin[0] : rawOrigin;

  res.setHeader('Access-Control-Allow-Methods', methods);
  res.setHeader(
    'Access-Control-Allow-Headers',
    'Origin, X-Requested-With, Content-Type, Accept, Authorization, X-Admin-Key, X-Idempotency-Key, Idempotency-Key, X-Branding-Type, X-Filename, X-Pioneer-Username, X-Username, Range'
  );

  if (!origin) return true;

  res.setHeader('Vary', 'Origin');
  if (!isAllowedOrigin(origin)) return false;

  res.setHeader('Access-Control-Allow-Origin', origin);
  return true;
}
