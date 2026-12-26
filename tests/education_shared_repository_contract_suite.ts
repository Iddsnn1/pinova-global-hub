import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const here = path.dirname(fileURLToPath(import.meta.url));
const server = fs.readFileSync(path.join(here, '..', 'server.ts'), 'utf8');
const service = fs.readFileSync(
  path.join(here, '..', 'src', 'server', 'services', 'StudentVerificationService.ts'),
  'utf8'
);

assert.match(
  server,
  /import\s*\{[\s\S]*?educationRepo[\s\S]*?\}\s*from\s*['"]\.\/src\/server\/db['"]/,
  'server imports the canonical Education repository singleton'
);
assert.match(
  server,
  /StudentVerificationService\.getInstance\(educationRepo\)/,
  'server injects the canonical repository into StudentVerificationService'
);
assert.doesNotMatch(
  server,
  /StudentVerificationService\.getInstance\(\s*\)/,
  'server must not initialize a second process-local Education repository'
);
assert.match(
  service,
  /educationRepo\s*\|\|\s*new EducationRepository\(\)/,
  'standalone repository construction remains available to isolated unit tests'
);

assert.match(
  service,
  /export interface EducationInstitutionLookup[\\s\\S]*?Promise<InstitutionProfile \\| null>/,
  'verification service accepts asynchronous canonical institution lookups'
);
assert.match(
  service,
  /await this\\.educationRepo\\.getInstitutionById\\(institutionId\\)/,
  'verification service awaits the institution lookup before enriching verified student data'
);

console.log('Education shared repository contract: GREEN');
