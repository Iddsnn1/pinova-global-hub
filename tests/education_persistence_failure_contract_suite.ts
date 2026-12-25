import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

process.env.PINOVA_DATA_DIR = fs.mkdtempSync(path.join(os.tmpdir(), 'pinova-education-persistence-'));

const { StorageEngine } = await import('../src/server/db/StorageEngine');
const { EducationRepository } = await import('../src/server/db/repositories/EducationRepository');

const originalSet = StorageEngine.prototype.set;
(StorageEngine.prototype as any).set = () => false;

try {
  const repository = new EducationRepository();
  assert.throws(
    () => repository.submitAdmissionApplication({
      institutionId: 'institution-test',
      institutionName: 'Persistence Test Institution',
      programmeId: 'programme-test',
      programmeName: 'Persistence Test Programme',
      applicantFullName: 'Test Applicant',
      applicantEmail: 'test@example.invalid',
      educationTier: 'tertiary',
      dateOfBirth: '2000-01-01',
      applicationFeeFiat: 0,
      applicationFeePaid: false
    }),
    /EDUCATION_ADMISSIONS_PERSISTENCE_FAILED/,
    'repository must reject a mutation when StorageEngine reports a failed write'
  );
} finally {
  StorageEngine.prototype.set = originalSet;
}

console.log('Education persistence failure contract: GREEN');
