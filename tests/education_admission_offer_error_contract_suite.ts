import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

process.env.PINOVA_DATA_DIR = fs.mkdtempSync(path.join(os.tmpdir(), 'pinova-admission-offer-'));

const { StorageEngine } = await import('../src/server/db/StorageEngine');
const { EducationRepository } = await import('../src/server/db/repositories/EducationRepository');

const repository = new EducationRepository();
const application = repository.submitAdmissionApplication({
  institutionId: 'institution-offer-test',
  institutionName: 'Offer Test Institution',
  programmeId: 'programme-offer-test',
  programmeName: 'Offer Test Programme',
  applicantFullName: 'Offer Test Applicant',
  applicantEmail: 'offer-test@example.invalid',
  educationTier: 'tertiary',
  dateOfBirth: '2000-01-01',
  applicationFeeFiat: 0,
  applicationFeePaid: false
});
repository.updateAdmissionStatus(application.id, 'UNDER_REVIEW', 'admissions-officer');
repository.updateAdmissionStatus(application.id, 'OFFERED', 'admissions-officer');

const originalSet = StorageEngine.prototype.set;
(StorageEngine.prototype as any).set = () => false;
try {
  assert.throws(
    () => repository.acceptAdmissionOffer(application.id, 'student-test'),
    /EDUCATION_ADMISSIONS_PERSISTENCE_FAILED/,
    'persistence errors must propagate rather than being hidden by a fallback transition'
  );
} finally {
  StorageEngine.prototype.set = originalSet;
}

const accepted = repository.acceptAdmissionOffer(application.id, 'student-test');
assert.equal(accepted?.status, 'OFFER_ACCEPTED', 'an issued offer can be accepted');
const auditCountAfterFirstAcceptance = repository.getAuditLogs('ADMISSION').length;
const repeatedAcceptance = repository.acceptAdmissionOffer(application.id, 'student-test');
assert.equal(repeatedAcceptance?.status, 'OFFER_ACCEPTED', 'repeated acceptance remains successful');
assert.equal(
  repository.getAuditLogs('ADMISSION').length,
  auditCountAfterFirstAcceptance,
  'repeated acceptance must not add duplicate audit entries'
);

console.log('Education admission offer error propagation contract: GREEN');
