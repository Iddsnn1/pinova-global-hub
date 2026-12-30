import assert from 'node:assert/strict';
import { educationDocumentStorageEnabled } from '../src/server/services/EducationDocumentStorage';

const names = [
  'OBJECT_STORAGE_ENDPOINT',
  'OBJECT_STORAGE_REGION',
  'OBJECT_STORAGE_ACCESS_KEY_ID',
  'OBJECT_STORAGE_SECRET_ACCESS_KEY',
  'AWS_ENDPOINT_URL_S3',
  'AWS_REGION',
  'AWS_ACCESS_KEY_ID',
  'AWS_SECRET_ACCESS_KEY'
] as const;

const previous = Object.fromEntries(names.map((name) => [name, process.env[name]]));
function clear() {
  for (const name of names) delete process.env[name];
}

try {
  clear();
  assert.equal(educationDocumentStorageEnabled(), false, 'storage is disabled without endpoint and credentials');

  process.env.OBJECT_STORAGE_ENDPOINT = 'https://preview.storage.example';
  process.env.OBJECT_STORAGE_REGION = 'eu-central-1';
  process.env.OBJECT_STORAGE_ACCESS_KEY_ID = 'preview-access-key';
  process.env.OBJECT_STORAGE_SECRET_ACCESS_KEY = 'preview-secret-key';
  assert.equal(educationDocumentStorageEnabled(), true, 'Neon OBJECT_STORAGE_* aliases enable education document storage');

  clear();
  process.env.OBJECT_STORAGE_ENDPOINT = 'https://preview.storage.example';
  process.env.OBJECT_STORAGE_ACCESS_KEY_ID = 'preview-access-key';
  process.env.OBJECT_STORAGE_SECRET_ACCESS_KEY = 'preview-secret-key';
  assert.equal(educationDocumentStorageEnabled(), true, 'region defaults to auto for Neon-compatible storage');

  clear();
  process.env.AWS_ENDPOINT_URL_S3 = 'https://legacy-compatible.storage.example';
  process.env.AWS_REGION = 'eu-central-1';
  process.env.AWS_ACCESS_KEY_ID = 'legacy-access-key';
  process.env.AWS_SECRET_ACCESS_KEY = 'legacy-secret-key';
  assert.equal(educationDocumentStorageEnabled(), true, 'existing AWS-compatible configuration remains supported');

  clear();
  process.env.OBJECT_STORAGE_ENDPOINT = 'https://preview.storage.example';
  process.env.OBJECT_STORAGE_ACCESS_KEY_ID = 'preview-access-key';
  process.env.OBJECT_STORAGE_SECRET_ACCESS_KEY = 'preview-secret-key';
  delete process.env.OBJECT_STORAGE_REGION;
  assert.equal(educationDocumentStorageEnabled(), true, 'missing optional region uses the auto default');
  console.log('Education document storage config suite passed.');
} finally {
  clear();
  for (const name of names) {
    const value = previous[name];
    if (value !== undefined) process.env[name] = value;
  }
}
