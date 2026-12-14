import crypto from 'crypto';

export interface VendorDocumentIntegrityMetadata {
  integrityVersion?: unknown;
  id?: unknown;
  owner?: unknown;
  iv?: unknown;
  authTag?: unknown;
  encryptedByteLength?: unknown;
  originalSize?: unknown;
  documentType?: unknown;
}

/**
 * Verifies ownership metadata and AES-256-GCM authenticity for an encrypted KYC object.
 * Returns false for malformed metadata, mismatched ownership, truncated data, or tampering.
 */
export function verifyVendorDocumentIntegrity(input: {
  id: string;
  owner: string;
  metadata: VendorDocumentIntegrityMetadata;
  encryptedBytes: Uint8Array;
  encryptionKey: Buffer;
}): boolean {
  const id = String(input.id || '').trim().toLowerCase();
  const owner = String(input.owner || '').trim().toLowerCase();
  const metadata = input.metadata;
  const ciphertext = Buffer.from(input.encryptedBytes || []);
  const key = input.encryptionKey;

  if (!/^[a-f0-9]{32}$/.test(id) || !owner || !Buffer.isBuffer(key) || key.length !== 32) return false;
  if (Number(metadata?.integrityVersion) !== 3) return false;
  if (String(metadata?.id || '').toLowerCase() !== id) return false;
  if (String(metadata?.owner || '').trim().toLowerCase() !== owner) return false;
  if (!/^[a-f0-9]{24}$/i.test(String(metadata?.iv || ''))) return false;
  if (!/^[a-f0-9]{32}$/i.test(String(metadata?.authTag || ''))) return false;
  const documentType = String(metadata?.documentType || '').trim().toLowerCase();
  if (!['national_id', 'passport', 'business_cert', 'utility_bill', 'identity_proof', 'address_proof', 'business_registration', 'tax_cert', 'store_license'].includes(documentType)) return false;
  if (Number(metadata?.encryptedByteLength) !== ciphertext.length || ciphertext.length === 0) return false;

  try {
    const decipher = crypto.createDecipheriv('aes-256-gcm', key, Buffer.from(String(metadata.iv), 'hex'));
    decipher.setAAD(Buffer.from(`pinova-vendor-document:${id}:${owner}:${documentType}`));
    decipher.setAuthTag(Buffer.from(String(metadata.authTag), 'hex'));
    const plaintext = Buffer.concat([decipher.update(ciphertext), decipher.final()]);
    return plaintext.length > 0 && Number(metadata?.originalSize) === plaintext.length;
  } catch {
    return false;
  }
}
