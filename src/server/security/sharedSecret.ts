import { timingSafeEqual } from 'crypto';

/**
 * Compare configured webhook secrets without a content-dependent string
 * comparison. Length mismatches are rejected before timingSafeEqual because
 * Node requires equal-length buffers.
 */
export function matchesSharedSecret(supplied: string, configured: string): boolean {
  if (!supplied || !configured) return false;
  const suppliedBytes = Buffer.from(supplied, 'utf8');
  const configuredBytes = Buffer.from(configured, 'utf8');
  if (suppliedBytes.length !== configuredBytes.length) return false;
  return timingSafeEqual(suppliedBytes, configuredBytes);
}
