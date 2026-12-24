import { vendorDocumentStorageEnabled } from '../src/server/services/VendorDocumentStorage';

const names = [
  'OBJECT_STORAGE_ENDPOINT', 'OBJECT_STORAGE_REGION',
  'OBJECT_STORAGE_ACCESS_KEY_ID', 'OBJECT_STORAGE_SECRET_ACCESS_KEY',
  'AWS_ENDPOINT_URL_S3', 'AWS_REGION', 'AWS_ACCESS_KEY_ID', 'AWS_SECRET_ACCESS_KEY',
  'VENDOR_DOCUMENT_BUCKET'
] as const;
const previous = Object.fromEntries(names.map((name) => [name, process.env[name]]));
let passed = 0;
function assert(condition: boolean, message: string) {
  if (!condition) throw new Error(`FAIL: ${message}`);
  passed++;
  console.log(`[PASS] ${message}`);
}
function clear() { for (const name of names) delete process.env[name]; }

try {
  clear();
  assert(!vendorDocumentStorageEnabled(), 'KYC storage is disabled when no storage configuration exists');

  process.env.OBJECT_STORAGE_ENDPOINT = 'https://preview.storage.example';
  process.env.OBJECT_STORAGE_REGION = 'eu-central-1';
  process.env.OBJECT_STORAGE_ACCESS_KEY_ID = 'preview-access-key';
  process.env.OBJECT_STORAGE_SECRET_ACCESS_KEY = 'preview-secret-key';
  process.env.VENDOR_DOCUMENT_BUCKET = 'pinova-preview-vendor-kyc';
  assert(vendorDocumentStorageEnabled(), 'KYC storage accepts Neon OBJECT_STORAGE_* configuration aliases');
  delete process.env.VENDOR_DOCUMENT_BUCKET;
  assert(!vendorDocumentStorageEnabled(), 'KYC storage requires its own explicitly named private bucket');

  clear();
  process.env.AWS_ENDPOINT_URL_S3 = 'https://preview.storage.example';
  process.env.AWS_REGION = 'eu-central-1';
  process.env.AWS_ACCESS_KEY_ID = 'preview-access-key';
  process.env.AWS_SECRET_ACCESS_KEY = 'preview-secret-key';
  process.env.VENDOR_DOCUMENT_BUCKET = 'pinova-preview-vendor-kyc';
  assert(vendorDocumentStorageEnabled(), 'Existing AWS-compatible environment configuration remains supported');

  clear();
  process.env.OBJECT_STORAGE_ENDPOINT = 'https://preview.storage.example';
  process.env.OBJECT_STORAGE_ACCESS_KEY_ID = 'preview-access-key';
  process.env.OBJECT_STORAGE_SECRET_ACCESS_KEY = 'preview-secret-key';
  process.env.VENDOR_DOCUMENT_BUCKET = 'pinova-preview-vendor-kyc';
  assert(vendorDocumentStorageEnabled(), 'Region safely defaults to auto when Neon region override is omitted');
  console.log(`KYC OBJECT STORAGE CONFIG TEST: ${passed}/5 PASSED`);
} finally {
  clear();
  for (const name of names) {
    const value = previous[name];
    if (value !== undefined) process.env[name] = value;
  }
}
