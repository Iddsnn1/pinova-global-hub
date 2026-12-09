export type ProductModerationRoute =
  | { kind: 'collection' }
  | { kind: 'item'; id: string }
  | { kind: 'invalid' };

const ITEM_PATH = /^\/api\/admin\/products\/([^/]+)\/moderation$/;
const SAFE_PRODUCT_ID = /^[A-Za-z0-9_-]{1,160}$/;

export function resolveProductModerationRoute(reqUrl: string): ProductModerationRoute | null {
  const parsedUrl = new URL(reqUrl || '/', 'http://localhost');
  let pathname = parsedUrl.searchParams.get('__path') || parsedUrl.pathname;
  if (!pathname.startsWith('/api/')) {
    pathname = '/api' + (pathname.startsWith('/') ? pathname : '/' + pathname);
  }

  if (pathname === '/api/admin/products/moderation') return { kind: 'collection' };
  const match = pathname.match(ITEM_PATH);
  if (!match) return null;

  let id: string;
  try {
    id = decodeURIComponent(match[1]);
  } catch {
    return { kind: 'invalid' };
  }
  if (!SAFE_PRODUCT_ID.test(id)) return { kind: 'invalid' };
  return { kind: 'item', id };
}

const MODERATION_ROLES = new Set([
  'PLATFORM_ADMIN',
  'COMPLIANCE_OFFICER',
  'COMPLIANCE_ADMIN'
]);

export function hasProductModerationRole(roles: unknown): boolean {
  return Array.isArray(roles) && roles.some(
    (role) => typeof role === 'string' && MODERATION_ROLES.has(role)
  );
}
