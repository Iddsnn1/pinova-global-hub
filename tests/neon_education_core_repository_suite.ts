import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { NeonEducationCoreRepository } from '../src/server/db/repositories/NeonEducationCoreRepository';

function harness(options: { verified?: boolean; studentExists?: boolean; admissionStatus?: string; admissionPayloadStatus?: string; guardianStudentRows?: unknown[]; guardianSummaryRows?: unknown[]; invoiceRows?: unknown[]; auditLogRows?: unknown[]; institutionRows?: unknown[]; institutionRecord?: unknown; analyticsRows?: unknown[]; scholarshipRows?: unknown[]; scholarshipRecord?: unknown; grantExists?: boolean; grantCount?: number } = {}) {
  const statements: string[] = [];
  const parameters: unknown[][] = [];
  const admissionFilterParameters: unknown[][] = [];
  const auditRows: unknown[][] = [];
  let committed = false;
  let rolledBack = false;
  const institution = {
    id: 'inst-1', name: 'Verified College', verificationStatus: 'VERIFIED'
  };
  const student = {
    id: 'stu-1', fullName: 'Test Student', institutionStudentId: 'REG-1'
  };
  const client = {
    async query(sql: string, values: unknown[] = []) {
      parameters.push(values);
      if (sql.startsWith('SELECT data FROM education_admissions')) admissionFilterParameters.push(values);
      if (sql.includes('INSERT INTO education_audit_logs')) auditRows.push(values);
      statements.push(sql.trim());
      if (sql.includes('AS total_students')) {
        return { rows: options.analyticsRows || [{ total_students: 0, total_admissions: 0, total_billed: '0', total_collected: '0', paid_invoices: 0, pending_invoices: 0 }] };
      }
      if (sql.includes('SELECT data FROM education_students WHERE guardian_id = $1')) {
        return { rows: options.guardianStudentRows || [] };
      }
      if (sql.includes('FROM education_guardian_children gc')) {
        return { rows: options.guardianSummaryRows || [] };
      }
      if (sql === 'SELECT data FROM education_institutions WHERE id = $1') {
        return options.institutionRecord ? { rows: [{ data: options.institutionRecord }] } : { rows: [] };
      }
      if (sql.startsWith('SELECT data FROM education_institutions') && sql.includes('ORDER BY created_at ASC, id ASC')) {
        return { rows: options.institutionRows || [] };
      }
      if (sql.includes('SELECT id FROM education_scholarship_grants WHERE scholarship_id = $1 AND invoice_id = $2')) {
        return { rows: options.grantExists ? [{ id: 'existing-grant' }] : [] };
      }
      if (sql.includes('SELECT COUNT(*)::int AS count FROM education_scholarship_grants')) {
        return { rows: [{ count: options.grantCount || 0 }] };
      }
      if (sql.includes('SELECT institution_id, student_id, total_amount, amount_paid, outstanding_balance, data FROM education_invoices')) {
        return { rows: options.invoiceRows || [] };
      }
      if (sql.includes('SELECT data FROM education_scholarships WHERE id = $1 FOR UPDATE')) {
        return options.scholarshipRecord ? { rows: [{ data: options.scholarshipRecord }] } : { rows: [] };
      }
      if (sql.startsWith('SELECT data FROM education_scholarships ORDER BY deadline ASC NULLS LAST')) {
        return { rows: options.scholarshipRows || [] };
      }
      if (sql.includes('FROM education_audit_logs')) {
        const rows = options.auditLogRows || [];
        return { rows: values.length ? rows.filter((row: any) => row.data.entityType === values[0]) : rows };
      }
      if (sql.startsWith('SELECT data FROM education_invoices')) {
        return { rows: options.invoiceRows || [] };
      }
      if (sql.includes('SELECT status, data FROM education_admissions WHERE id = $1 FOR UPDATE')) {
        return options.admissionStatus ? { rows: [{ status: options.admissionStatus, data: { id: 'adm-1', institutionId: 'inst-1', applicantEmail: 'applicant@example.test', status: options.admissionPayloadStatus || options.admissionStatus } }] } : { rows: [] };
      }
      if (sql.includes('SELECT verification_status FROM education_institutions')) {
        return { rows: options.verified === false ? [{ verification_status: 'PENDING' }] : [{ verification_status: 'VERIFIED' }] };
      }
      if (sql.includes('SELECT id, verification_status FROM education_institutions')) {
        return { rows: options.verified === false ? [{ id: 'inst-1', verification_status: 'PENDING' }] : [{ id: 'inst-1', verification_status: 'VERIFIED' }] };
      }
      if (sql.includes('SELECT data FROM education_institutions WHERE id = $1 FOR UPDATE')) {
        return { rows: [{ data: { id: 'inst-1', name: 'Verified College', verificationStatus: 'PENDING', accreditation: {} } }] };
      }
      if (sql.includes('SELECT data FROM education_students')) {
        return { rows: options.studentExists === false ? [] : [{ data: student }] };
      }
      if (sql.includes('SELECT verification_status, data FROM education_institutions')) {
        return { rows: [{ verification_status: options.verified === false ? 'PENDING' : 'VERIFIED', data: institution }] };
      }
      if (sql === 'COMMIT') committed = true;
      if (sql === 'ROLLBACK') rolledBack = true;
      return { rows: [] };
    },
    release() {}
  };
  const pool = { async connect() { return client; }, async end() {} };
  return { repository: new NeonEducationCoreRepository(() => pool as any), statements, parameters, admissionFilterParameters, auditRows, committed: () => committed, rolledBack: () => rolledBack };
}

async function run() {
  process.env.DATABASE_URL = 'postgresql://test:test@localhost/test';

  let poolClosedAfterConnectFailure = false;
  const unavailablePool = {
    async connect() { throw new Error('simulated connection failure'); },
    async end() { poolClosedAfterConnectFailure = true; }
  };
  const unavailableRepository = new NeonEducationCoreRepository(() => unavailablePool as any);
  await assert.rejects(() => unavailableRepository.getInstitutionById('missing'), /simulated connection failure/);
  assert.equal(poolClosedAfterConnectFailure, true, 'Neon pool must close when connection setup fails');
  const institution = {
    id: 'inst-1', name: 'Verified College', legalName: 'Verified College Ltd',
    institutionCode: 'VC-001', institutionType: 'university', supportedTiers: ['tertiary'],
    country: 'Nigeria', countryCode: 'NG', state: 'Kano', city: 'Kano', address: 'Kano',
    contactEmail: 'admin@example.test', contactPhone: '000', website: '', logoUrl: '',
    isPublic: false, curriculum: [], instructionLanguage: ['en'], isBoarding: false,
    hasDayOption: true, accreditation: {}, verificationStatus: 'VERIFIED',
    acceptedCurrencies: ['PI'], supportsPiPayment: true, supportsInstallments: true,
    activeSessions: [], overviewDescription: ''
  } as any;
  const student = {
    id: 'stu-1', institutionStudentId: 'REG-1', admissionNumber: 'ADM-1',
    fullName: 'Test Student', currentInstitutionId: 'inst-1',
    currentInstitutionName: 'Verified College', tier: 'tertiary', programmeName: 'Computing',
    currentLevel: '100 Level', academicSession: '2026/2027', currentTermOrSemester: 'First Semester',
    guardianId: 'guardian-1', guardianName: 'Parent', guardianRelationship: 'father',
    enrollmentDate: '2026-09-01', status: 'active'
  } as any;
  const invoice = {
    id: 'inv-1', invoiceNumber: 'INV-1', institutionId: 'inst-1',
    institutionName: 'Verified College', studentId: 'stu-1', studentName: 'Test Student',
    studentMatricOrReg: 'REG-1', educationTier: 'tertiary', programmeOrClass: 'Computing',
    academicSession: '2026/2027', termOrSemester: 'First Semester', items: [{ id: 'fee-1', category: 'tuition', description: 'Tuition', amount: 10, isCompulsory: true }],
    subtotal: 10, discountAmount: 0, taxAmount: 0, totalAmount: 10, amountPaid: 0,
    outstandingBalance: 10, currency: 'PI', dueDate: '2027-01-01', status: 'UNPAID',
    allowedInstallments: 1, installmentsPaidCount: 0,
    createdAt: new Date().toISOString(), updatedAt: new Date().toISOString()
  } as any;

  const deniedVerification = harness();
  await assert.rejects(
    () => deniedVerification.repository.updateInstitutionVerification('inst-1', 'VERIFIED', 'operator', 'INSTITUTION_ADMIN', {
      provider: 'NBTE', registryNumber: 'NBTE-001', verifiedAt: new Date().toISOString()
    }),
    /EDUCATION_COMPLIANCE_ROLE_REQUIRED/
  );
  assert.equal(deniedVerification.committed(), false);
  const missingEvidence = harness();
  await assert.rejects(
    () => missingEvidence.repository.updateInstitutionVerification('inst-1', 'VERIFIED', 'compliance', 'COMPLIANCE_ADMIN'),
    /EDUCATION_AUTHORITATIVE_VERIFICATION_EVIDENCE_REQUIRED/
  );
  assert.equal(missingEvidence.committed(), false);
  const verifiedInstitutionHarness = harness();
  const verificationEvidence = {
    provider: 'NBTE_PUBLIC_REGISTER', registryNumber: 'NBTE-001', verifiedAt: '2026-12-26T12:00:00.000Z'
  };
  const verifiedInstitution = await verifiedInstitutionHarness.repository.updateInstitutionVerification(
    'inst-1', 'VERIFIED', 'compliance', 'COMPLIANCE_ADMIN', verificationEvidence, 'Registry matched'
  );
  assert.equal(verifiedInstitution.verificationStatus, 'VERIFIED');
  assert.equal(verifiedInstitution.accreditation.registrationNumber, 'NBTE-001');
  assert.ok(verifiedInstitutionHarness.statements.some((sql) => sql.startsWith('UPDATE education_institutions')));
  assert.equal(verifiedInstitutionHarness.auditRows.length, 1);
  assert.equal(verifiedInstitutionHarness.committed(), true);

  const good = harness();
  const createdInstitution = await good.repository.createInstitution(institution, 'operator');
  assert.equal(createdInstitution.verificationStatus, 'PENDING');
  const institutionInsert = good.parameters.find((values) => values.length === 6 && values[0] === 'inst-1');
  assert.ok(institutionInsert);
  assert.equal(institutionInsert?.[3], 'PENDING');
  assert.equal(JSON.parse(String(institutionInsert?.[4])).verificationStatus, 'PENDING');
  await good.repository.createStudent(student, 'operator');
  await good.repository.createInvoice(invoice, 'operator');
  assert.equal(good.committed(), true);
  assert.ok(good.statements.some((sql) => sql.startsWith('INSERT INTO education_institutions')));
  assert.ok(good.statements.some((sql) => sql.startsWith('INSERT INTO education_students')));
  assert.ok(good.statements.some((sql) => sql.startsWith('INSERT INTO education_invoices')));
  assert.equal(good.statements.filter((sql) => sql.startsWith('INSERT INTO education_audit_logs')).length, 3);
  for (const row of good.auditRows) {
    const canonical = [row[0], row[3], row[1], row[2], row[4], row[7]].join('|');
    const expectedHash = createHash('sha256').update(canonical).digest('hex');
    assert.equal(row[5], expectedHash, 'Neon audit hash must preserve the legacy EducationAuditLog serialization');
    assert.equal(JSON.parse(String(row[6])).auditHash, expectedHash);
  }


  const admissionHarness = harness();
  const application = {
    id: 'adm-1', applicationNumber: 'APP-2027-001', institutionId: 'inst-1',
    institutionName: 'Verified College', programmeId: 'prog-1', programmeName: 'Computing',
    educationTier: 'tertiary', applicantFullName: 'Applicant One',
    applicantEmail: 'APPLICANT@EXAMPLE.TEST', applicantPhone: '000',
    dateOfBirth: '2005-01-01', status: 'DRAFT', applicationFeeFiat: 0,
    applicationFeePaid: false, submittedAt: '', updatedAt: '', documents: []
  } as any;
  const submitted = await admissionHarness.repository.submitAdmissionApplication(application, 'applicant');
  assert.equal(submitted.status, 'SUBMITTED');
  assert.equal(submitted.applicantEmail, 'applicant@example.test');
  assert.ok(admissionHarness.statements.some((sql) => sql.startsWith('INSERT INTO education_admissions')));
  assert.equal(admissionHarness.auditRows.length, 1);

  const invalidEmailHarness = harness();
  await assert.rejects(
    () => invalidEmailHarness.repository.submitAdmissionApplication({ ...application, applicantEmail: 'not-an-email' }, 'applicant'),
    /EDUCATION_APPLICANT_EMAIL_INVALID/
  );
  assert.equal(invalidEmailHarness.committed(), false);
  assert.equal(invalidEmailHarness.auditRows.length, 0);
  const invalidDobHarness = harness();
  await assert.rejects(
    () => invalidDobHarness.repository.submitAdmissionApplication({ ...application, dateOfBirth: '2026-02-30' }, 'applicant'),
    /EDUCATION_APPLICANT_DOB_INVALID/
  );
  assert.equal(invalidDobHarness.committed(), false);
  assert.equal(invalidDobHarness.auditRows.length, 0);

  const pendingInstitution = harness({ verified: false });
  await assert.rejects(
    () => pendingInstitution.repository.submitAdmissionApplication(application, 'applicant'),
    /EDUCATION_INSTITUTION_NOT_VERIFIED/
  );

  const transitionHarness = harness({ admissionStatus: 'SUBMITTED' });
  const movedAdmission = await transitionHarness.repository.updateAdmissionStatus('adm-1', 'UNDER_REVIEW', 'reviewer', 'Documents checked');
  assert.equal(movedAdmission.status, 'UNDER_REVIEW');
  assert.ok(transitionHarness.statements.some((sql) => sql.startsWith('UPDATE education_admissions')));
  assert.equal(transitionHarness.auditRows.length, 1, 'admission status changes must be audited');
  const invalidTransitionHarness = harness({ admissionStatus: 'REJECTED' });
  await assert.rejects(
    () => invalidTransitionHarness.repository.updateAdmissionStatus('adm-1', 'UNDER_REVIEW', 'reviewer'),
    /EDUCATION_ADMISSION_INVALID_STATUS_TRANSITION/
  );
  assert.equal(invalidTransitionHarness.committed(), false);
  assert.equal(invalidTransitionHarness.auditRows.length, 0);
  const invalidTargetStatusHarness = harness({ admissionStatus: 'SUBMITTED' });
  await assert.rejects(
    () => invalidTargetStatusHarness.repository.updateAdmissionStatus('adm-1', 'UNRECOGNIZED' as any, 'reviewer'),
    /EDUCATION_ADMISSION_TARGET_STATUS_INVALID/
  );
  assert.equal(invalidTargetStatusHarness.committed(), false);
  assert.equal(invalidTargetStatusHarness.auditRows.length, 0);
  const staleAdmissionPayloadHarness = harness({ admissionStatus: 'REJECTED', admissionPayloadStatus: 'SUBMITTED' });
  await assert.rejects(
    () => staleAdmissionPayloadHarness.repository.updateAdmissionStatus('adm-1', 'UNDER_REVIEW', 'reviewer'),
    /EDUCATION_ADMISSION_INVALID_STATUS_TRANSITION/
  );
  assert.equal(staleAdmissionPayloadHarness.committed(), false);
  assert.equal(staleAdmissionPayloadHarness.auditRows.length, 0);
  const acceptOfferHarness = harness({ admissionStatus: 'OFFERED' });
  const acceptedOffer = await acceptOfferHarness.repository.acceptAdmissionOffer('adm-1', 'applicant');
  assert.equal(acceptedOffer?.status, 'OFFER_ACCEPTED');
  assert.equal(acceptedOffer?.decisionNotes, 'Candidate accepted offer');
  assert.ok(acceptOfferHarness.statements.some((sql) => sql.startsWith('UPDATE education_admissions')));
  assert.equal(acceptOfferHarness.auditRows.length, 1, 'accepting an offer must write one audit event');
  assert.equal(acceptOfferHarness.committed(), true);

  const alreadyAcceptedOfferHarness = harness({ admissionStatus: 'OFFER_ACCEPTED' });
  const alreadyAcceptedOffer = await alreadyAcceptedOfferHarness.repository.acceptAdmissionOffer('adm-1', 'applicant');
  assert.equal(alreadyAcceptedOffer?.status, 'OFFER_ACCEPTED');
  assert.equal(alreadyAcceptedOfferHarness.statements.some((sql) => sql.startsWith('UPDATE education_admissions')), false);
  assert.equal(alreadyAcceptedOfferHarness.auditRows.length, 0, 'idempotent offer acceptance must not duplicate audit events');
  assert.equal(alreadyAcceptedOfferHarness.committed(), true);

  const invalidOfferStatusHarness = harness({ admissionStatus: 'SUBMITTED' });
  assert.equal(await invalidOfferStatusHarness.repository.acceptAdmissionOffer('adm-1', 'applicant'), null);
  assert.equal(invalidOfferStatusHarness.statements.some((sql) => sql.startsWith('UPDATE education_admissions')), false);
  assert.equal(invalidOfferStatusHarness.auditRows.length, 0);
  assert.equal(invalidOfferStatusHarness.committed(), true);

  const missingOfferHarness = harness();
  assert.equal(await missingOfferHarness.repository.acceptAdmissionOffer('missing-admission', 'applicant'), null);
  assert.equal(missingOfferHarness.auditRows.length, 0);
  assert.equal(missingOfferHarness.committed(), true);

  const scholarshipHarness = harness();
  const scholarship = {
    id: 'sch-1', title: 'Merit Grant', sponsorName: 'PiNova Foundation',
    sponsorType: 'ngo', badge: 'Merit', description: 'Support',
    coverageType: 'Full Tuition', amountValue: 'Full Tuition Covered',
    coverageAmountUsd: 100, applicableTiers: ['tertiary'], eligibleCountries: ['NG'],
    deadline: '2027-06-30T00:00:00.000Z', eligibilityCriteria: ['Merit'],
    numberOfAwards: 5, applicationCount: 0
  } as any;
  await scholarshipHarness.repository.createScholarship(scholarship, 'sponsor');
  assert.ok(scholarshipHarness.statements.some((sql) => sql.startsWith('INSERT INTO education_scholarships')));
  assert.equal(scholarshipHarness.auditRows.length, 1);

  const updateScholarshipHarness = harness({ scholarshipRecord: scholarship });
  const updatedScholarship = await updateScholarshipHarness.repository.updateScholarship(
    'sch-1', { title: 'Updated Merit Grant', numberOfAwards: 8 }, 'sponsor'
  );
  assert.equal(updatedScholarship.title, 'Updated Merit Grant');
  assert.equal(updatedScholarship.numberOfAwards, 8);
  assert.ok(updateScholarshipHarness.statements.some((sql) => sql.startsWith('UPDATE education_scholarships')));
  assert.equal(updateScholarshipHarness.auditRows.length, 1);
  assert.equal(updateScholarshipHarness.committed(), true);
  const missingScholarshipHarness = harness();
  await assert.rejects(
    () => missingScholarshipHarness.repository.updateScholarship('missing', { title: 'No record' }, 'sponsor'),
    /EDUCATION_SCHOLARSHIP_NOT_FOUND/
  );
  assert.equal(missingScholarshipHarness.committed(), false);
  const invalidScholarshipPatchHarness = harness({ scholarshipRecord: scholarship });
  await assert.rejects(
    () => invalidScholarshipPatchHarness.repository.updateScholarship('sch-1', { numberOfAwards: -1 }, 'sponsor'),
    /EDUCATION_SCHOLARSHIP_COUNTS_INVALID/
  );
  assert.equal(invalidScholarshipPatchHarness.committed(), false);
  const invalidScholarshipDateHarness = harness({ scholarshipRecord: scholarship });
  await assert.rejects(
    () => invalidScholarshipDateHarness.repository.updateScholarship('sch-1', { deadline: '2027-02-30' }, 'sponsor'),
    /EDUCATION_SCHOLARSHIP_DEADLINE_INVALID/
  );
  assert.equal(invalidScholarshipDateHarness.committed(), false);
  const blankScholarshipTitleHarness = harness({ scholarshipRecord: scholarship });
  await assert.rejects(
    () => blankScholarshipTitleHarness.repository.updateScholarship('sch-1', { title: '   ' }, 'sponsor'),
    /EDUCATION_SCHOLARSHIP_TITLE_REQUIRED/
  );
  assert.equal(blankScholarshipTitleHarness.committed(), false);
  const immutableScholarshipHarness = harness({ scholarshipRecord: scholarship });
  await assert.rejects(
    () => immutableScholarshipHarness.repository.updateScholarship('sch-1', { id: 'sch-2' } as any, 'sponsor'),
    /EDUCATION_SCHOLARSHIP_FIELD_NOT_UPDATABLE/
  );
  assert.equal(immutableScholarshipHarness.committed(), false);

  const scholarshipInvoice = {
    ...invoice, countryCode: 'NG', amountPaid: 0, outstandingBalance: 10, totalAmount: 10, status: 'UNPAID'
  };
  const grantHarness = harness({
    scholarshipRecord: scholarship,
    invoiceRows: [{ institution_id: 'inst-1', student_id: 'stu-1', total_amount: '10', amount_paid: '0', outstanding_balance: '10', data: scholarshipInvoice }]
  });
  const grantResult = await grantHarness.repository.applyScholarshipToInvoice('inv-1', 'sch-1', 'bursar');
  assert.equal(grantResult.amountApplied, 10);
  assert.equal(grantResult.invoice.status, 'PAID');
  assert.ok(grantHarness.statements.some((sql) => sql.startsWith('INSERT INTO education_scholarship_grants')));
  assert.ok(grantHarness.statements.some((sql) => sql.startsWith('UPDATE education_invoices')));
  assert.equal(grantHarness.auditRows.length, 1);
  assert.equal(grantHarness.committed(), true);

  const partialGrantHarness = harness({
    scholarshipRecord: { ...scholarship, coverageAmountUsd: 4 },
    invoiceRows: [{ institution_id: 'inst-1', student_id: 'stu-1', total_amount: '10', amount_paid: '0', outstanding_balance: '10', data: scholarshipInvoice }]
  });
  const partialGrant = await partialGrantHarness.repository.applyScholarshipToInvoice('inv-1', 'sch-1', 'bursar');
  assert.equal(partialGrant.amountApplied, 4);
  assert.equal(partialGrant.invoice.outstandingBalance, 6, 'partial scholarship must subtract from the persisted balance');
  assert.equal(partialGrant.invoice.status, 'PARTIALLY_PAID');

  const missingCountryHarness = harness({
    scholarshipRecord: scholarship,
    invoiceRows: [{ institution_id: 'inst-1', student_id: 'stu-1', total_amount: '10', amount_paid: '0', outstanding_balance: '10', data: { ...scholarshipInvoice, countryCode: undefined } }]
  });
  await assert.rejects(
    () => missingCountryHarness.repository.applyScholarshipToInvoice('inv-1', 'sch-1', 'bursar'),
    /SCHOLARSHIP_INVOICE_COUNTRY_REQUIRED/
  );
  assert.equal(missingCountryHarness.committed(), false);
  assert.equal(missingCountryHarness.auditRows.length, 0);

  const mismatchedScopeHarness = harness({
    scholarshipRecord: scholarship,
    invoiceRows: [{ institution_id: 'inst-other', student_id: 'stu-1', total_amount: '10', amount_paid: '0', outstanding_balance: '10', data: scholarshipInvoice }]
  });
  await assert.rejects(
    () => mismatchedScopeHarness.repository.applyScholarshipToInvoice('inv-1', 'sch-1', 'bursar'),
    /EDUCATION_INVOICE_SCOPE_MISMATCH/
  );
  assert.equal(mismatchedScopeHarness.committed(), false);
  assert.equal(mismatchedScopeHarness.auditRows.length, 0);

  const inconsistentBalanceHarness = harness({
    scholarshipRecord: scholarship,
    invoiceRows: [{ institution_id: 'inst-1', student_id: 'stu-1', total_amount: '10', amount_paid: '2', outstanding_balance: '10', data: scholarshipInvoice }]
  });
  await assert.rejects(
    () => inconsistentBalanceHarness.repository.applyScholarshipToInvoice('inv-1', 'sch-1', 'bursar'),
    /EDUCATION_INVOICE_BALANCE_INCONSISTENT/
  );
  assert.equal(inconsistentBalanceHarness.committed(), false);
  assert.equal(inconsistentBalanceHarness.auditRows.length, 0);

  const awardLimitHarness = harness({
    scholarshipRecord: scholarship, grantCount: 5,
    invoiceRows: [{ institution_id: 'inst-1', student_id: 'stu-1', total_amount: '10', amount_paid: '0', outstanding_balance: '10', data: scholarshipInvoice }]
  });
  await assert.rejects(
    () => awardLimitHarness.repository.applyScholarshipToInvoice('inv-1', 'sch-1', 'bursar'),
    /SCHOLARSHIP_AWARD_LIMIT_REACHED/
  );
  assert.equal(awardLimitHarness.committed(), false);
  assert.equal(awardLimitHarness.auditRows.length, 0);

  const duplicateGrantHarness = harness({
    scholarshipRecord: scholarship, grantExists: true,
    invoiceRows: [{ institution_id: 'inst-1', student_id: 'stu-1', total_amount: '10', amount_paid: '0', outstanding_balance: '10', data: scholarshipInvoice }]
  });
  await assert.rejects(
    () => duplicateGrantHarness.repository.applyScholarshipToInvoice('inv-1', 'sch-1', 'bursar'),
    /SCHOLARSHIP_ALREADY_APPLIED_TO_INVOICE/
  );
  assert.equal(duplicateGrantHarness.committed(), false);
  assert.equal(duplicateGrantHarness.auditRows.length, 0);

  const invalidScholarshipDeadlineHarness = harness();
  await assert.rejects(
    () => invalidScholarshipDeadlineHarness.repository.createScholarship(
      { ...scholarship, deadline: '2027-02-30' }, 'sponsor'
    ),
    /EDUCATION_SCHOLARSHIP_DEADLINE_INVALID/
  );
  assert.equal(invalidScholarshipDeadlineHarness.committed(), false);
  assert.equal(invalidScholarshipDeadlineHarness.auditRows.length, 0);


  const guardianStudentsHarness = harness({
    guardianStudentRows: [{ data: { id: 'stu-guardian', fullName: 'Guardian Child', guardianId: 'guardian-1' } }]
  });
  const guardianStudents = await guardianStudentsHarness.repository.getStudentsByGuardian('guardian-1');
  assert.equal(guardianStudents.length, 1);
  assert.equal(guardianStudents[0].id, 'stu-guardian');
  assert.ok(guardianStudentsHarness.parameters.some((values) => values.length === 1 && values[0] === 'guardian-1'), 'guardian student query must be scoped to the requested guardian');
  assert.ok(guardianStudentsHarness.statements.some((sql) => sql.startsWith('SELECT data FROM education_students')));

  const guardianSummaryHarness = harness({
    guardianSummaryRows: [{
      data: { guardianId: 'guardian-1', studentId: 'stu-guardian', fullName: 'Guardian Child', institutionId: 'inst-1', institutionName: 'Verified College', tier: 'tertiary', currentLevel: '100 Level', academicSession: '2026/2027', currentTermOrSemester: 'First Semester' },
      total_billed: '100', total_paid: '25', outstanding_balance: '75',
      active_invoice_count: 1, next_due_date: '2027-01-01', recent_receipt_id: 'RCT-001'
    }]
  });
  const guardianSummaries = await guardianSummaryHarness.repository.getGuardianChildrenSummaries('guardian-1');
  assert.equal(guardianSummaries[0].totalBilledFiat, 100);
  assert.equal(guardianSummaries[0].totalPaidFiat, 25);
  assert.equal(guardianSummaries[0].outstandingBalanceFiat, 75);
  assert.ok(guardianSummaryHarness.statements.some((sql) => sql.includes('GREATEST(0, COALESCE(SUM(i.total_amount), 0) - COALESCE(SUM(i.amount_paid), 0))')), 'guardian outstanding balance must match legacy total-billed minus total-paid semantics, including cancelled invoices');
  assert.equal(guardianSummaries[0].activeInvoiceCount, 1);
  assert.equal(guardianSummaries[0].currency, 'PI');
  assert.equal(guardianSummaries[0].nextDueDate, '2027-01-01');
  assert.equal(guardianSummaries[0].recentReceiptId, 'RCT-001');
  assert.ok(guardianSummaryHarness.parameters.some((values) => values.length === 1 && values[0] === 'guardian-1'), 'guardian summary query must be scoped to the requested guardian');


  const invoiceListHarness = harness({
    invoiceRows: [{ data: { id: 'inv-guardian', studentId: 'stu-guardian', institutionId: 'inst-1', guardianId: 'guardian-1', status: 'UNPAID' } }]
  });
  const guardianInvoices = await invoiceListHarness.repository.getInvoices({
    studentId: 'stu-guardian', institutionId: 'inst-1', status: 'UNPAID', guardianId: 'guardian-1'
  });
  assert.equal(guardianInvoices.length, 1);
  assert.equal(guardianInvoices[0].id, 'inv-guardian');
  assert.ok(invoiceListHarness.parameters.some((values) => JSON.stringify(values) === JSON.stringify(['stu-guardian', 'inst-1', 'UNPAID', 'guardian-1'])), 'invoice query must bind all requested scope filters');
  assert.ok(invoiceListHarness.statements.some((sql) => sql.startsWith('SELECT data FROM education_invoices')));

  const institutionListHarness = harness({
    institutionRows: [
      { data: institution },
      { data: { ...institution, id: 'inst-2', name: 'Private College', legalName: 'Private College Ltd', institutionCode: 'PC-002', state: 'Lagos', city: 'Lagos', isPublic: true, supportedTiers: ['secondary'], verificationStatus: 'PENDING' } }
    ]
  });
  const filteredInstitutions = await institutionListHarness.repository.getInstitutions({
    country: 'Nigeria', state: 'Kano', tier: 'tertiary', institutionType: 'university',
    isPublic: false, verificationStatus: 'VERIFIED', search: 'VC-001'
  });
  assert.equal(filteredInstitutions.length, 1);
  assert.equal(filteredInstitutions[0].id, 'inst-1');
  assert.ok(institutionListHarness.parameters.some((values) => JSON.stringify(values) === JSON.stringify(['NG', 'university', 'VERIFIED'])), 'institution country/type/verification filters must be parameterized');
  assert.ok(institutionListHarness.statements.some((sql) => sql.startsWith('SELECT data FROM education_institutions')));

  const globalInstitutionsHarness = harness({ institutionRows: [{ data: institution }] });
  const globalInstitutions = await globalInstitutionsHarness.repository.getInstitutions({ countryCode: 'GLOBAL' });
  assert.equal(globalInstitutions.length, 1, 'GLOBAL institution filter must not restrict results');
  assert.deepEqual(globalInstitutionsHarness.parameters.at(-1), [], 'GLOBAL country must omit country predicate');

  const analyticsHarness = harness({
    institutionRecord: institution,
    analyticsRows: [{ total_students: 12, total_admissions: 7, total_billed: '1000', total_collected: '650', paid_invoices: 4, pending_invoices: 3 }]
  });
  const analytics = await analyticsHarness.repository.getInstitutionAnalytics('inst-1');
  assert.equal(analytics.institution?.id, 'inst-1');
  assert.equal(analytics.totalStudentsEnrolled, 12);
  assert.equal(analytics.totalAdmissionsApplications, 7);
  assert.equal(analytics.financials.totalBilledUsd, 1000);
  assert.equal(analytics.financials.totalCollectedUsd, 650);
  assert.equal(analytics.financials.outstandingBalanceUsd, 350);
  assert.equal(analytics.financials.collectionRatePercent, 65);
  assert.equal(analytics.financials.paidInvoicesCount, 4);
  assert.equal(analytics.financials.pendingInvoicesCount, 3);
  assert.ok(analyticsHarness.parameters.some((values) => values.length === 1 && values[0] === 'inst-1'));
  assert.equal(analyticsHarness.committed(), true);
  const blankAnalyticsHarness = harness();
  await assert.rejects(() => blankAnalyticsHarness.repository.getInstitutionAnalytics('  '), /EDUCATION_INSTITUTION_ID_REQUIRED/);
  assert.equal(blankAnalyticsHarness.committed(), false);

  const auditLogsHarness = harness({
    auditLogRows: [
      { data: { id: 'audit-1', entityType: 'INSTITUTION', action: 'CREATE_INSTITUTION', timestamp: '2026-12-25T10:00:00.000Z' } },
      { data: { id: 'audit-2', entityType: 'PAYMENT', action: 'SETTLE_FEE_PAYMENT', timestamp: '2026-12-24T10:00:00.000Z' } }
    ]
  });
  const institutionAuditLogs = await auditLogsHarness.repository.getAuditLogs(' institution ');
  assert.equal(institutionAuditLogs.length, 1);
  assert.equal(institutionAuditLogs[0].id, 'audit-1');
  assert.ok(auditLogsHarness.parameters.some((values) => JSON.stringify(values) === JSON.stringify(['INSTITUTION'])), 'audit query must normalize and bind entity type');
  assert.ok(auditLogsHarness.statements.some((sql) => sql.startsWith('SELECT data FROM education_audit_logs')));

  const allInvoiceStatusesHarness = harness();
  await allInvoiceStatusesHarness.repository.getInvoices({ status: 'ALL' });
  assert.deepEqual(allInvoiceStatusesHarness.parameters.at(-1), []);
  const admissionListHarness = harness();
  const admissionList = await admissionListHarness.repository.listAdmissions({ institutionId: 'inst-1', applicantEmail: 'APPLICANT@EXAMPLE.TEST', status: 'SUBMITTED' });
  assert.deepEqual(admissionList, []);
  const admissionSelect = admissionListHarness.parameters.find((values) => values.length === 3);
  assert.deepEqual(admissionSelect, ['inst-1', 'applicant@example.test', 'SUBMITTED']);
  assert.ok(admissionListHarness.statements.some((sql) => sql.startsWith('SELECT data FROM education_admissions')));
  const legacyAdmissionAliasHarness = harness();
  await legacyAdmissionAliasHarness.repository.getAdmissions({ status: 'ALL' });
  assert.deepEqual(legacyAdmissionAliasHarness.admissionFilterParameters.at(-1), [], 'legacy getAdmissions alias must preserve ALL status semantics');

  const allAdmissionStatusesHarness = harness();
  await allAdmissionStatusesHarness.repository.listAdmissions({ status: 'ALL' as any });
  assert.deepEqual(allAdmissionStatusesHarness.parameters.at(-1), [], 'ALL admissions status must omit the status predicate');
  const lowercaseAllAdmissionsHarness = harness();
  await lowercaseAllAdmissionsHarness.repository.listAdmissions({ status: 'all' as any });
  assert.deepEqual(lowercaseAllAdmissionsHarness.admissionFilterParameters.at(-1), ['all'], 'only the exact legacy ALL sentinel must omit the status predicate');
  assert.ok(
    allAdmissionStatusesHarness.statements.some((sql) => sql.startsWith('SELECT data FROM education_admissions') && !sql.includes('status =')),
    'ALL admissions query must return every status'
  );

  const scholarshipFilterHarness = harness({
    scholarshipRows: [
      { data: { id: 'sch-ng', title: 'Nigeria Grant', applicableTiers: ['tertiary'], eligibleCountries: ['NG'] } },
      { data: { id: 'sch-ke', title: 'Kenya Grant', applicableTiers: ['secondary'], eligibleCountries: ['KE'] } }
    ]
  });
  const filteredScholarships = await scholarshipFilterHarness.repository.getScholarships('tertiary', 'Nigeria');
  assert.deepEqual(filteredScholarships.map((item) => item.id), ['sch-ng']);
  assert.ok(scholarshipFilterHarness.statements.some((sql) => sql.startsWith('SELECT data FROM education_scholarships')));

  const scholarshipListHarness = harness();
  await scholarshipListHarness.repository.listScholarships({ sponsorType: 'ngo' });
  assert.deepEqual(scholarshipListHarness.parameters.find((values) => values.length === 1), ['ngo']);
  assert.ok(scholarshipListHarness.statements.some((sql) => sql.startsWith('SELECT data FROM education_scholarships')));
  const unverified = harness({ verified: false });
  await assert.rejects(() => unverified.repository.createStudent(student, 'operator'), /EDUCATION_INSTITUTION_NOT_VERIFIED/);
  assert.equal(unverified.committed(), false);
  assert.equal(unverified.rolledBack(), true);

  const badBalance = harness();
  await assert.rejects(
    () => badBalance.repository.createInvoice({ ...invoice, outstandingBalance: 8 }, 'operator'),
    /EDUCATION_INVOICE_BALANCE_INCONSISTENT/
  );
  assert.equal(badBalance.committed(), false);
  assert.equal(badBalance.rolledBack(), false);
  assert.equal(badBalance.statements.length, 0);

  const hierarchyInstitution = {
    id: 'inst-hierarchy',
    faculties: [{ id: 'fac-1', name: 'Science', departments: [{ id: 'dep-1', name: 'Computing', programmes: [{ id: 'prog-1', name: 'Computer Science' }] }] }]
  } as any;
  const hierarchyHarness = harness({ institutionRecord: hierarchyInstitution });
  assert.equal((await hierarchyHarness.repository.getFacultiesByInstitution('inst-hierarchy')).length, 1);
  assert.equal((await hierarchyHarness.repository.getFacultyById('inst-hierarchy', 'fac-1'))?.name, 'Science');
  assert.equal((await hierarchyHarness.repository.getDepartmentsByFaculty('inst-hierarchy', 'fac-1'))[0].id, 'dep-1');
  assert.equal((await hierarchyHarness.repository.getDepartmentById('inst-hierarchy', 'fac-1', 'dep-1'))?.name, 'Computing');
  assert.equal((await hierarchyHarness.repository.getProgrammesByDepartment('inst-hierarchy', 'fac-1', 'dep-1'))[0].id, 'prog-1');
  assert.equal((await hierarchyHarness.repository.getAllProgrammesByInstitution('inst-hierarchy'))[0].id, 'prog-1');
  const directProgrammesHarness = harness({ institutionRecord: { ...hierarchyInstitution, programmes: [{ id: 'direct-1', name: 'Direct Programme' }] } as any });
  assert.equal((await directProgrammesHarness.repository.getAllProgrammesByInstitution('inst-hierarchy'))[0].id, 'direct-1', 'direct institution programmes take precedence over nested hierarchy');
  const missingHierarchyHarness = harness();
  assert.deepEqual(await missingHierarchyHarness.repository.getFacultiesByInstitution('missing'), []);
  assert.equal(await missingHierarchyHarness.repository.getFacultyById('missing', 'fac-1'), null);

  console.log('Neon Education core repository contract: GREEN');
}

run().catch((error) => {
  console.error(error);
  process.exit(1);
});
