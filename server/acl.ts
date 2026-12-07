import type { Context, MiddlewareHandler } from 'hono';

function toInt(ip: string): number | null {
  const normalized = ip.startsWith('::ffff:') ? ip.slice(7) : ip;
  const octets = normalized.split('.');
  if (octets.length !== 4 || octets.some((part) => !/^\d{1,3}$/.test(part) || Number(part) > 255)) return null;
  return octets.reduce((acc, part) => ((acc << 8) | Number(part)) >>> 0, 0);
}

export function ipInCidr(ip: string, cidr: string): boolean {
  const [network, bitsText] = cidr.trim().split('/');
  const addressValue = toInt(ip); const networkValue = toInt(network);
  const bits = bitsText === undefined ? 32 : Number(bitsText);
  if (addressValue === null || networkValue === null || !Number.isInteger(bits) || bits < 0 || bits > 32) return false;
  const mask = bits === 0 ? 0 : (0xffffffff << (32 - bits)) >>> 0;
  return (addressValue & mask) === (networkValue & mask);
}

export function isAllowed(ip: string, csv: string | undefined): boolean {
  const ranges = (csv ?? '').split(',').map((item) => item.trim()).filter(Boolean);
  return ranges.some((range) => ipInCidr(ip, range));
}

export const clientWriteAcl: MiddlewareHandler = async (c, next) => {
  if (!isAllowed(clientIp(c), process.env.ALLOWED_CLIENT_CIDRS)) return c.json({ error: 'Writes are disabled until ALLOWED_CLIENT_CIDRS is explicitly configured.' }, 403);
  await next();
};

export const importAdminAcl: MiddlewareHandler = async (c, next) => {
  if (!isAllowed(clientIp(c), process.env.IMPORT_ADMIN_CIDRS)) return c.json({ error: 'Import cutover and rollback are disabled until IMPORT_ADMIN_CIDRS is explicitly configured.' }, 403);
  await next();
};

export function clientIp(c: Context): string {
  return c.env.incoming?.socket?.remoteAddress ?? 'unknown';
}
