import { Pool } from '@neondatabase/serverless';
import { createHash, randomUUID } from 'node:crypto';
import type {
  AdmissionApplication,
  AdmissionApplicationStatus,
  EducationInvoice,
  InstitutionProfile,
  ScholarshipOpportunity,
  StudentIdentity,
  GuardianChildSummary,
  EducationAuditLog,
  UniversityFaculty,
  AcademicDepartment,
  EducationProgramme
} from '../../../types/education';
import { normalizeCountryCode, matchesSubdivision } from '../../../data/countrySubdivisions';

type QueryResult<T = Record<string, unknown>> = { rows: T[] };
type Client = {
  query<T = Record<string, unknown>>(sql: string, values?: unknown[]): Promise<QueryResult<T>>;
  release(): void;
};
type PoolLike = { connect(): Promise<Client>; end(): Promise<void> };

function parseJson<T>(value: unknown): T {
  if (typeof value === 'string') return JSON.parse(value) as T;
  if (value && typeof value === 'object') return value as T;
  throw new Error('EDUCATION_NEON_INVALID_JSON_RECORD');
}

function requiredText(value: unknown, code: string): string {
  const result = String(value ?? '').trim();
  if (!result) throw new Error(code);
  return result;
}

function validAmount(value: unknown, code: string): number {
  const amount = Number(value);
  if (!Number.isFinite(amount) || amount < 0) throw new Error(code);
  return amount;
}

/**
 * Canonical Neon persistence for Education institutions, students and invoices.
 * Creates are insert-only: an existing canonical record is never silently
 * overwritten. Every write and its audit event share one PostgreSQL transaction.
 */
export class NeonEducationCoreRepository {
  private readonly poolFactory: (url: string) => PoolLike;

  constructor(poolFactory?: (url: string) => PoolLike) {
    this.poolFactory = poolFactory || ((url) => new Pool({ connectionString: url }) as unknown as PoolLike);
  }

  private async transaction<T>(work: (client: Client) => Promise<T>): Promise<T> {
    const url = String(process.env.DATABASE_URL || '').trim();
    if (!url) throw new Error('NEON_DATABASE_URL_UNAVAILABLE_OR_INVALID');
    const pool = this.poolFactory(url);
    let client: Client | null = null;
    let active = false;
    try {
      // Acquire the connection inside the guarded lifecycle so the pool is
      // closed even when connection establishment itself fails.
      client = await pool.connect();
      await client.query('BEGIN');
      active = true;
      const result = await work(client);
      await client.query('COMMIT');
      active = false;
      return result;
    } catch (error) {
      if (active && client) {
        try { await client.query('ROLLBACK'); } catch { /* retain original error */ }
      }
      throw error;
    } finally {
      try {
        client?.release();
      } finally {
        await pool.end();
      }
    }
  }

  private async audit(client: Client, entityType: string, entityId: string, action: string, actor: string, data: unknown): Promise<void> {
    const id = `AUD-EDU-${randomUUID()}`;
    const createdAt = new Date().toISOString();
    const payload = { actorRole: 'EDUCATION_OPERATOR', ...((data && typeof data === 'object') ? data as object : { details: data }) };
    // Keep the existing EducationAuditLog hash serialization contract so
    // historical verifiers can validate records after the Neon migration.
    const canonicalAuditPayload = [id, action, entityType, entityId, actor, createdAt].join('|');
    const hash = createHash('sha256').update(canonicalAuditPayload).digest('hex');
    await client.query(
      `INSERT INTO education_audit_logs
       (id, entity_type, entity_id, action, actor_username, audit_hash, data, created_at)
       VALUES ($1,$2,$3,$4,$5,$6,$7::jsonb,$8)`,
      [id, entityType, entityId, action, actor, hash, JSON.stringify({ ...payload, auditHash: hash }), createdAt]
    );
  }

  async createInstitution(record: InstitutionProfile, actorUsername: string): Promise<InstitutionProfile> {
    const actor = requiredText(actorUsername, 'EDUCATION_ACTOR_REQUIRED');
    const id = requiredText(record.id, 'EDUCATION_INSTITUTION_ID_REQUIRED');
    const countryCode = requiredText(record.countryCode, 'EDUCATION_COUNTRY_CODE_REQUIRED').toUpperCase();
    const institutionType = requiredText(record.institutionType, 'EDUCATION_INSTITUTION_TYPE_REQUIRED');
    // Registration input is never an authority decision. New institutions must
    // enter review as PENDING; only a separately authorized compliance workflow
    // may promote them to a verified state.
    const verificationStatus = 'PENDING' as const;
    const persistedRecord: InstitutionProfile = {
      ...record,
      countryCode,
      verificationStatus
    };
    const now = new Date().toISOString();
    return this.transaction(async (client) => {
      await client.query(
        `INSERT INTO education_institutions
         (id, country_code, institution_type, verification_status, data, created_at, updated_at)
         VALUES ($1,$2,$3,$4,$5::jsonb,$6,$6)`,
        [id, countryCode, institutionType, verificationStatus, JSON.stringify(persistedRecord), now]
      );
      await this.audit(client, 'INSTITUTION', id, 'CREATE_INSTITUTION', actor, { countryCode, institutionType, verificationStatus });
      return persistedRecord;
    });
  }

  async updateInstitutionVerification(
    institutionId: string,
    status: 'VERIFIED' | 'VERIFIED_WITH_LIMITATIONS' | 'SUSPENDED' | 'REJECTED',
    actorUsername: string,
    actorRole: string,
    evidence?: { provider: string; registryNumber: string; verifiedAt: string },
    notes?: string
  ): Promise<InstitutionProfile> {
    const actor = requiredText(actorUsername, 'EDUCATION_ACTOR_REQUIRED');
    const role = requiredText(actorRole, 'EDUCATION_COMPLIANCE_ROLE_REQUIRED').toUpperCase();
    if (!['PLATFORM_ADMIN', 'COMPLIANCE_OFFICER', 'COMPLIANCE_ADMIN'].includes(role)) {
      throw new Error('EDUCATION_COMPLIANCE_ROLE_REQUIRED');
    }
    const id = requiredText(institutionId, 'EDUCATION_INSTITUTION_ID_REQUIRED');
    if (!['VERIFIED', 'VERIFIED_WITH_LIMITATIONS', 'SUSPENDED', 'REJECTED'].includes(status)) {
      throw new Error('EDUCATION_VERIFICATION_STATUS_INVALID');
    }
    if (status === 'VERIFIED' || status === 'VERIFIED_WITH_LIMITATIONS') {
      if (!evidence || !requiredText(evidence.provider, 'EDUCATION_VERIFICATION_PROVIDER_REQUIRED') ||
          !requiredText(evidence.registryNumber, 'EDUCATION_VERIFICATION_REGISTRY_NUMBER_REQUIRED') ||
          !requiredText(evidence.verifiedAt, 'EDUCATION_VERIFICATION_EVIDENCE_REQUIRED') ||
          Number.isNaN(new Date(evidence.verifiedAt).getTime())) {
        throw new Error('EDUCATION_AUTHORITATIVE_VERIFICATION_EVIDENCE_REQUIRED');
      }
    }
    const now = new Date().toISOString();
    return this.transaction(async (client) => {
      const result = await client.query(
        'SELECT data FROM education_institutions WHERE id = $1 FOR UPDATE', [id]
      );
      if (!result.rows.length) throw new Error('EDUCATION_INSTITUTION_NOT_FOUND');
      const current = parseJson<InstitutionProfile>(result.rows[0].data);
      const updated: InstitutionProfile = {
        ...current,
        verificationStatus: status,
        verificationDate: status === 'VERIFIED' || status === 'VERIFIED_WITH_LIMITATIONS'
          ? evidence!.verifiedAt
          : now,
        accreditation: {
          ...current.accreditation,
          registrationNumber: evidence?.registryNumber || current.accreditation?.registrationNumber,
          verifiedAt: evidence?.verifiedAt || current.accreditation?.verifiedAt,
          authority: evidence?.provider || current.accreditation?.authority,
          officialNotes: notes || current.accreditation?.officialNotes
        }
      };
      await client.query(
        'UPDATE education_institutions SET verification_status = $2, data = $3::jsonb, updated_at = $4 WHERE id = $1',
        [id, status, JSON.stringify(updated), now]
      );
      await this.audit(client, 'INSTITUTION', id, 'UPDATE_INSTITUTION_VERIFICATION', actor, {
        previousStatus: current.verificationStatus,
        targetStatus: status,
        actorRole: role,
        provider: evidence?.provider,
        registryNumber: evidence?.registryNumber,
        verifiedAt: evidence?.verifiedAt,
        notes
      });
      return updated;
    });
  }

  async createStudent(record: StudentIdentity, actorUsername: string): Promise<StudentIdentity> {
    const actor = requiredText(actorUsername, 'EDUCATION_ACTOR_REQUIRED');
    const id = requiredText(record.id, 'EDUCATION_STUDENT_ID_REQUIRED');
    const institutionId = requiredText(record.currentInstitutionId, 'EDUCATION_INSTITUTION_ID_REQUIRED');
    const status = requiredText(record.status, 'EDUCATION_STUDENT_STATUS_REQUIRED');
    const now = new Date().toISOString();
    return this.transaction(async (client) => {
      const institution = await client.query('SELECT id, verification_status FROM education_institutions WHERE id = $1 FOR KEY SHARE', [institutionId]);
      if (!institution.rows.length) throw new Error('EDUCATION_INSTITUTION_NOT_FOUND');
      if (!['VERIFIED', 'VERIFIED_WITH_LIMITATIONS'].includes(String(institution.rows[0].verification_status).toUpperCase())) {
        throw new Error('EDUCATION_INSTITUTION_NOT_VERIFIED');
      }
      await client.query(
        `INSERT INTO education_students
         (id, institution_id, guardian_id, status, data, created_at, updated_at)
         VALUES ($1,$2,$3,$4,$5::jsonb,$6,$6)`,
        [id, institutionId, record.guardianId || null, status, JSON.stringify(record), now]
      );
      if (record.guardianId) {
        await client.query(
          `INSERT INTO education_guardian_children (student_id, guardian_id, institution_id, data, updated_at)
           VALUES ($1,$2,$3,$4::jsonb,$5)`,
          [id, record.guardianId, institutionId, JSON.stringify({
            guardianId: record.guardianId, studentId: id, fullName: record.fullName,
            institutionId, institutionName: record.currentInstitutionName, tier: record.tier,
            currentLevel: record.currentLevel, academicSession: record.academicSession,
            currentTermOrSemester: record.currentTermOrSemester
          }), now]
        );
      }
      await this.audit(client, 'STUDENT', id, 'CREATE_STUDENT', actor, { institutionId, status });
      return record;
    });
  }

  async createInvoice(record: EducationInvoice, actorUsername: string): Promise<EducationInvoice> {
    const actor = requiredText(actorUsername, 'EDUCATION_ACTOR_REQUIRED');
    const id = requiredText(record.id, 'EDUCATION_INVOICE_ID_REQUIRED');
    const institutionId = requiredText(record.institutionId, 'EDUCATION_INSTITUTION_ID_REQUIRED');
    const studentId = requiredText(record.studentId, 'EDUCATION_STUDENT_ID_REQUIRED');
    if (String(record.currency || '').trim().toUpperCase() !== 'PI') throw new Error('PI_NATIVE_INVOICE_REQUIRED');
    const total = validAmount(record.totalAmount, 'EDUCATION_INVOICE_TOTAL_INVALID');
    const paid = validAmount(record.amountPaid, 'EDUCATION_INVOICE_PAID_INVALID');
    const balance = validAmount(record.outstandingBalance, 'EDUCATION_INVOICE_BALANCE_INVALID');
    if (paid > total + 1e-12 || Math.abs((total - paid) - balance) > 1e-9) {
      throw new Error('EDUCATION_INVOICE_BALANCE_INCONSISTENT');
    }
    if (!Array.isArray(record.items) || !record.items.length) throw new Error('EDUCATION_INVOICE_ITEMS_REQUIRED');
    const now = new Date().toISOString();
    return this.transaction(async (client) => {
      const student = await client.query(
        'SELECT data FROM education_students WHERE id = $1 AND institution_id = $2 FOR KEY SHARE',
        [studentId, institutionId]
      );
      if (!student.rows.length) throw new Error('EDUCATION_STUDENT_INSTITUTION_MISMATCH');
      const studentRecord = parseJson<StudentIdentity>(student.rows[0].data);
      if (record.studentName !== studentRecord.fullName ||
          record.studentMatricOrReg !== studentRecord.institutionStudentId) {
        throw new Error('EDUCATION_INVOICE_STUDENT_IDENTITY_MISMATCH');
      }
      const institution = await client.query('SELECT verification_status, data FROM education_institutions WHERE id = $1 FOR KEY SHARE', [institutionId]);
      if (!institution.rows.length) throw new Error('EDUCATION_INSTITUTION_NOT_FOUND');
      if (!['VERIFIED', 'VERIFIED_WITH_LIMITATIONS'].includes(String(institution.rows[0].verification_status).toUpperCase())) {
        throw new Error('EDUCATION_INSTITUTION_NOT_VERIFIED');
      }
      const institutionRecord = parseJson<InstitutionProfile>(institution.rows[0].data);
      if (record.institutionName !== institutionRecord.name) throw new Error('EDUCATION_INVOICE_INSTITUTION_IDENTITY_MISMATCH');
      await client.query(
        `INSERT INTO education_invoices
         (id, institution_id, student_id, status, currency, total_amount, amount_paid, outstanding_balance, data, created_at, updated_at)
         VALUES ($1,$2,$3,$4,'PI',$5,$6,$7,$8::jsonb,$9,$9)`,
        [id, institutionId, studentId, record.status, total, paid, balance, JSON.stringify(record), now]
      );
      await this.audit(client, 'INVOICE', id, 'CREATE_INVOICE', actor, {
        institutionId, studentId, totalAmount: total, currency: 'PI'
      });
      return record;
    });
  }

  async submitAdmissionApplication(record: AdmissionApplication, actorUsername: string): Promise<AdmissionApplication> {
    const actor = requiredText(actorUsername, 'EDUCATION_ACTOR_REQUIRED');
    const id = requiredText(record.id, 'EDUCATION_ADMISSION_ID_REQUIRED');
    const institutionId = requiredText(record.institutionId, 'EDUCATION_INSTITUTION_ID_REQUIRED');
    const applicantEmail = requiredText(record.applicantEmail, 'EDUCATION_APPLICANT_EMAIL_REQUIRED').toLowerCase();
    if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(applicantEmail)) {
      throw new Error('EDUCATION_APPLICANT_EMAIL_INVALID');
    }
    requiredText(record.applicantFullName, 'EDUCATION_APPLICANT_NAME_REQUIRED');
    requiredText(record.programmeId, 'EDUCATION_PROGRAMME_REQUIRED');
    const dateOfBirth = requiredText(record.dateOfBirth, 'EDUCATION_APPLICANT_DOB_REQUIRED');
    const parsedDateOfBirth = new Date(dateOfBirth + 'T00:00:00.000Z');
    if (!/^\d{4}-\d{2}-\d{2}$/.test(dateOfBirth) ||
        Number.isNaN(parsedDateOfBirth.getTime()) ||
        parsedDateOfBirth.toISOString().slice(0, 10) !== dateOfBirth ||
        parsedDateOfBirth.getTime() > Date.now()) {
      throw new Error('EDUCATION_APPLICANT_DOB_INVALID');
    }
    if (!Number.isFinite(record.applicationFeeFiat) || record.applicationFeeFiat < 0) {
      throw new Error('EDUCATION_APPLICATION_FEE_INVALID');
    }
    const now = new Date().toISOString();
    const persisted: AdmissionApplication = {
      ...record,
      applicantEmail,
      dateOfBirth,
      status: 'SUBMITTED',
      submittedAt: record.submittedAt || now,
      updatedAt: now
    };
    return this.transaction(async (client) => {
      const institution = await client.query(
        'SELECT verification_status FROM education_institutions WHERE id = $1 FOR KEY SHARE',
        [institutionId]
      );
      if (!institution.rows.length) throw new Error('EDUCATION_INSTITUTION_NOT_FOUND');
      if (!['VERIFIED', 'VERIFIED_WITH_LIMITATIONS'].includes(String(institution.rows[0].verification_status).toUpperCase())) {
        throw new Error('EDUCATION_INSTITUTION_NOT_VERIFIED');
      }
      await client.query(
        `INSERT INTO education_admissions
         (id, institution_id, status, applicant_email, data, created_at, updated_at)
         VALUES ($1,$2,'SUBMITTED',$3,$4::jsonb,$5,$5)`,
        [id, institutionId, applicantEmail, JSON.stringify(persisted), now]
      );
      await this.audit(client, 'ADMISSION', id, 'SUBMIT_ADMISSION_APPLICATION', actor, {
        institutionId, applicantEmail, applicationNumber: persisted.applicationNumber
      });
      return persisted;
    });
  }

  async updateAdmissionStatus(
    applicationId: string,
    targetStatus: AdmissionApplicationStatus,
    actorUsername: string,
    notes = ''
  ): Promise<AdmissionApplication> {
    const actor = requiredText(actorUsername, 'EDUCATION_ACTOR_REQUIRED');
    const id = requiredText(applicationId, 'EDUCATION_ADMISSION_ID_REQUIRED');
    const validStatuses = new Set<AdmissionApplicationStatus>([
      'DRAFT', 'SUBMITTED', 'UNDER_REVIEW', 'ADDITIONAL_INFO_REQUIRED',
      'DOCUMENTS_REQUIRED', 'ACCEPTED', 'OFFER_ISSUED', 'OFFERED',
      'OFFER_ACCEPTED', 'REGISTRATION_COMPLETED', 'ENROLLED', 'REJECTED',
      'WITHDRAWN', 'EXPIRED'
    ]);
    if (!validStatuses.has(targetStatus)) throw new Error('EDUCATION_ADMISSION_TARGET_STATUS_INVALID');
    const transitions: Record<string, string[]> = {
      DRAFT: ['SUBMITTED', 'WITHDRAWN'],
      SUBMITTED: ['UNDER_REVIEW', 'REJECTED', 'WITHDRAWN'],
      UNDER_REVIEW: ['DOCUMENTS_REQUIRED', 'ADDITIONAL_INFO_REQUIRED', 'ACCEPTED', 'OFFERED', 'OFFER_ISSUED', 'REJECTED', 'WITHDRAWN'],
      DOCUMENTS_REQUIRED: ['UNDER_REVIEW', 'WITHDRAWN', 'EXPIRED'],
      ADDITIONAL_INFO_REQUIRED: ['UNDER_REVIEW', 'WITHDRAWN', 'EXPIRED'],
      OFFERED: ['ACCEPTED', 'OFFER_ACCEPTED', 'REJECTED', 'WITHDRAWN', 'EXPIRED'],
      OFFER_ISSUED: ['ACCEPTED', 'OFFER_ACCEPTED', 'REJECTED', 'WITHDRAWN', 'EXPIRED'],
      ACCEPTED: ['OFFER_ISSUED', 'OFFER_ACCEPTED', 'ENROLLED', 'WITHDRAWN'],
      OFFER_ACCEPTED: ['ENROLLED', 'REGISTRATION_COMPLETED', 'WITHDRAWN'],
      REGISTRATION_COMPLETED: ['ENROLLED'],
      ENROLLED: [], REJECTED: [], WITHDRAWN: [], EXPIRED: []
    };
    const now = new Date().toISOString();
    return this.transaction(async (client) => {
      const result = await client.query(
        'SELECT status, data FROM education_admissions WHERE id = $1 FOR UPDATE', [id]
      );
      if (!result.rows.length) throw new Error('EDUCATION_ADMISSION_NOT_FOUND');
      // The indexed status column is the transition authority. Keep the JSON
      // snapshot aligned with it so stale/corrupt payload status cannot bypass
      // the database workflow state.
      const current = {
        ...parseJson<AdmissionApplication>(result.rows[0].data),
        status: String(result.rows[0].status) as AdmissionApplicationStatus
      };
      if (!(transitions[current.status] || []).includes(targetStatus)) {
        throw new Error('EDUCATION_ADMISSION_INVALID_STATUS_TRANSITION');
      }
      const updated: AdmissionApplication = {
        ...current, status: targetStatus, updatedAt: now,
        decisionNotes: notes || current.decisionNotes
      };
      await client.query(
        'UPDATE education_admissions SET status = $2, data = $3::jsonb, updated_at = $4 WHERE id = $1',
        [id, targetStatus, JSON.stringify(updated), now]
      );
      await this.audit(client, 'ADMISSION', id, 'UPDATE_ADMISSION_STATUS', actor, {
        previousStatus: current.status, targetStatus, notes
      });
      return updated;
    });
  }

  async acceptAdmissionOffer(applicationId: string, actorUsername = 'student'): Promise<AdmissionApplication | null> {
    const actor = requiredText(actorUsername, 'EDUCATION_ACTOR_REQUIRED');
    const id = requiredText(applicationId, 'EDUCATION_ADMISSION_ID_REQUIRED');
    const now = new Date().toISOString();
    return this.transaction(async (client) => {
      const result = await client.query(
        'SELECT status, data FROM education_admissions WHERE id = $1 FOR UPDATE', [id]
      );
      if (!result.rows.length) return null;
      const current = {
        ...parseJson<AdmissionApplication>(result.rows[0].data),
        status: String(result.rows[0].status) as AdmissionApplicationStatus
      };
      if (current.status === 'OFFER_ACCEPTED') return current;
      if (!['OFFERED', 'OFFER_ISSUED', 'ACCEPTED'].includes(current.status)) return null;
      const updated: AdmissionApplication = {
        ...current,
        status: 'OFFER_ACCEPTED',
        updatedAt: now,
        decisionNotes: 'Candidate accepted offer'
      };
      await client.query(
        'UPDATE education_admissions SET status = $2, data = $3::jsonb, updated_at = $4 WHERE id = $1',
        [id, 'OFFER_ACCEPTED', JSON.stringify(updated), now]
      );
      await this.audit(client, 'ADMISSION', id, 'UPDATE_ADMISSION_STATUS', actor, {
        previousStatus: current.status,
        targetStatus: 'OFFER_ACCEPTED',
        notes: 'Candidate accepted offer'
      });
      return updated;
    });
  }

  async getAdmissionById(id: string): Promise<AdmissionApplication | null> {
    return this.transaction(async (client) => {
      const result = await client.query('SELECT data FROM education_admissions WHERE id = $1', [id]);
      return result.rows.length ? parseJson<AdmissionApplication>(result.rows[0].data) : null;
    });
  }

  async createScholarship(record: ScholarshipOpportunity, actorUsername: string): Promise<ScholarshipOpportunity> {
    const actor = requiredText(actorUsername, 'EDUCATION_ACTOR_REQUIRED');
    const id = requiredText(record.id, 'EDUCATION_SCHOLARSHIP_ID_REQUIRED');
    requiredText(record.title, 'EDUCATION_SCHOLARSHIP_TITLE_REQUIRED');
    requiredText(record.sponsorName, 'EDUCATION_SCHOLARSHIP_SPONSOR_REQUIRED');
    if (!['government', 'ngo', 'corporate', 'institution'].includes(record.sponsorType)) {
      throw new Error('EDUCATION_SCHOLARSHIP_SPONSOR_TYPE_INVALID');
    }
    if (record.coverageAmountUsd !== undefined &&
        (!Number.isFinite(record.coverageAmountUsd) || record.coverageAmountUsd < 0)) {
      throw new Error('EDUCATION_SCHOLARSHIP_AMOUNT_INVALID');
    }
    const deadline = record.deadline ? new Date(record.deadline) : null;
    if (record.deadline) {
      const deadlineValue = String(record.deadline).trim();
      const dateOnly = /^\d{4}-\d{2}-\d{2}$/.test(deadlineValue);
      const invalidDateOnly = dateOnly && deadline?.toISOString().slice(0, 10) !== deadlineValue;
      if (!deadline || Number.isNaN(deadline.getTime()) || invalidDateOnly) {
        throw new Error('EDUCATION_SCHOLARSHIP_DEADLINE_INVALID');
      }
    }
    const now = new Date().toISOString();
    return this.transaction(async (client) => {
      await client.query(
        `INSERT INTO education_scholarships (id, sponsor_type, deadline, data, created_at, updated_at)
         VALUES ($1,$2,$3,$4::jsonb,$5,$5)`,
        [id, record.sponsorType, deadline?.toISOString() || null, JSON.stringify(record), now]
      );
      await this.audit(client, 'SCHOLARSHIP', id, 'CREATE_SCHOLARSHIP', actor, {
        sponsorType: record.sponsorType, title: record.title
      });
      return record;
    });
  }

  async updateScholarship(
    scholarshipId: string,
    patch: Partial<Omit<ScholarshipOpportunity, 'id'>>,
    actorUsername: string
  ): Promise<ScholarshipOpportunity> {
    const actor = requiredText(actorUsername, 'EDUCATION_ACTOR_REQUIRED');
    const id = requiredText(scholarshipId, 'EDUCATION_SCHOLARSHIP_ID_REQUIRED');
    const allowedFields = new Set([
      'title', 'sponsorName', 'sponsorType', 'badge', 'description', 'coverageType',
      'amountValue', 'coverageAmountUsd', 'applicableTiers', 'eligibleCountries',
      'deadline', 'eligibilityCriteria', 'numberOfAwards', 'applicationCount'
    ]);
    for (const key of Object.keys(patch)) {
      if (!allowedFields.has(key)) throw new Error('EDUCATION_SCHOLARSHIP_FIELD_NOT_UPDATABLE');
    }
    const now = new Date().toISOString();
    return this.transaction(async (client) => {
      const result = await client.query(
        'SELECT data FROM education_scholarships WHERE id = $1 FOR UPDATE', [id]
      );
      if (!result.rows.length) throw new Error('EDUCATION_SCHOLARSHIP_NOT_FOUND');
      const current = parseJson<ScholarshipOpportunity>(result.rows[0].data);
      const updated: ScholarshipOpportunity = { ...current, ...patch, id };
      requiredText(updated.title, 'EDUCATION_SCHOLARSHIP_TITLE_REQUIRED');
      requiredText(updated.sponsorName, 'EDUCATION_SCHOLARSHIP_SPONSOR_REQUIRED');
      if (!['government', 'ngo', 'corporate', 'institution'].includes(updated.sponsorType)) {
        throw new Error('EDUCATION_SCHOLARSHIP_SPONSOR_TYPE_INVALID');
      }
      if (updated.coverageAmountUsd !== undefined &&
          (!Number.isFinite(updated.coverageAmountUsd) || updated.coverageAmountUsd < 0)) {
        throw new Error('EDUCATION_SCHOLARSHIP_AMOUNT_INVALID');
      }
      if (!Number.isInteger(updated.numberOfAwards) || updated.numberOfAwards < 0 ||
          !Number.isInteger(updated.applicationCount) || updated.applicationCount < 0) {
        throw new Error('EDUCATION_SCHOLARSHIP_COUNTS_INVALID');
      }
      if (!Array.isArray(updated.applicableTiers) || !Array.isArray(updated.eligibleCountries) ||
          !Array.isArray(updated.eligibilityCriteria)) {
        throw new Error('EDUCATION_SCHOLARSHIP_CRITERIA_INVALID');
      }
      const deadline = updated.deadline ? new Date(updated.deadline) : null;
      if (updated.deadline) {
        const deadlineValue = String(updated.deadline).trim();
        const dateOnly = /^\d{4}-\d{2}-\d{2}$/.test(deadlineValue);
        const invalidDateOnly = dateOnly && deadline?.toISOString().slice(0, 10) !== deadlineValue;
        if (!deadline || Number.isNaN(deadline.getTime()) || invalidDateOnly) {
          throw new Error('EDUCATION_SCHOLARSHIP_DEADLINE_INVALID');
        }
      }
      await client.query(
        'UPDATE education_scholarships SET sponsor_type = $2, deadline = $3, data = $4::jsonb, updated_at = $5 WHERE id = $1',
        [id, updated.sponsorType, deadline?.toISOString() || null, JSON.stringify(updated), now]
      );
      await this.audit(client, 'SCHOLARSHIP', id, 'UPDATE_SCHOLARSHIP', actor, {
        changedFields: Object.keys(patch), sponsorType: updated.sponsorType, title: updated.title
      });
      return updated;
    });
  }

  /**
   * Applies a scholarship once per invoice. The grant ledger, invoice balance,
   * and audit event commit atomically; row locks serialize competing grants.
   */
  async applyScholarshipToInvoice(
    invoiceId: string,
    scholarshipId: string,
    actorUsername: string
  ): Promise<{ success: true; invoice: EducationInvoice; grantId: string; amountApplied: number }> {
    const actor = requiredText(actorUsername, 'EDUCATION_ACTOR_REQUIRED');
    const invoiceKey = requiredText(invoiceId, 'EDUCATION_INVOICE_ID_REQUIRED');
    const scholarshipKey = requiredText(scholarshipId, 'EDUCATION_SCHOLARSHIP_ID_REQUIRED');
    const now = new Date().toISOString();
    return this.transaction(async (client) => {
      // Lock scholarship first for consistent lock ordering and award-cap checks.
      const scholarshipResult = await client.query(
        'SELECT data FROM education_scholarships WHERE id = $1 FOR UPDATE', [scholarshipKey]
      );
      if (!scholarshipResult.rows.length) throw new Error('EDUCATION_SCHOLARSHIP_NOT_FOUND');
      const scholarship = parseJson<ScholarshipOpportunity>(scholarshipResult.rows[0].data);
      const coverage = Number(scholarship.coverageAmountUsd);
      if (!Number.isFinite(coverage) || coverage <= 0) throw new Error('INVALID_SCHOLARSHIP_AMOUNT');
      const invoiceResult = await client.query(
        'SELECT institution_id, student_id, total_amount, amount_paid, outstanding_balance, data FROM education_invoices WHERE id = $1 FOR UPDATE',
        [invoiceKey]
      );
      if (!invoiceResult.rows.length) throw new Error('EDUCATION_INVOICE_NOT_FOUND');
      const invoiceRow = invoiceResult.rows[0];
      const invoice = parseJson<EducationInvoice>(invoiceRow.data);
      const institutionId = String(invoiceRow.institution_id);
      const studentId = String(invoiceRow.student_id);
      const totalAmount = Number(invoiceRow.total_amount);
      const persistedPaid = Number(invoiceRow.amount_paid);
      const balance = Number(invoiceRow.outstanding_balance);
      if (invoice.institutionId !== institutionId || invoice.studentId !== studentId) {
        throw new Error('EDUCATION_INVOICE_SCOPE_MISMATCH');
      }
      if (String(invoice.currency || '').toUpperCase() !== 'PI' ||
          !Number.isFinite(totalAmount) || !Number.isFinite(persistedPaid) ||
          !Number.isFinite(balance) || totalAmount < 0 || persistedPaid < 0 || balance < 0 ||
          Math.abs(totalAmount - persistedPaid - balance) > 1e-9 ||
          Math.abs(Number(invoice.totalAmount) - totalAmount) > 1e-9 ||
          Math.abs(Number(invoice.amountPaid) - persistedPaid) > 1e-9 ||
          Math.abs(Number(invoice.outstandingBalance) - balance) > 1e-9) {
        throw new Error('EDUCATION_INVOICE_BALANCE_INCONSISTENT');
      }
      if (balance <= 0) throw new Error('INVOICE_ALREADY_SETTLED');
      if (invoice.educationTier && Array.isArray(scholarship.applicableTiers) &&
          scholarship.applicableTiers.length && !scholarship.applicableTiers.includes(invoice.educationTier)) {
        throw new Error('SCHOLARSHIP_TIER_NOT_ELIGIBLE');
      }
      if (Array.isArray(scholarship.eligibleCountries) && scholarship.eligibleCountries.length) {
        const invoiceCountry = normalizeCountryCode(invoice.countryCode || '');
        if (!invoiceCountry) throw new Error('SCHOLARSHIP_INVOICE_COUNTRY_REQUIRED');
        if (!scholarship.eligibleCountries.some((country) =>
          normalizeCountryCode(country) === invoiceCountry)) {
          throw new Error('SCHOLARSHIP_COUNTRY_NOT_ELIGIBLE');
        }
      }
      const existing = await client.query(
        'SELECT id FROM education_scholarship_grants WHERE scholarship_id = $1 AND invoice_id = $2',
        [scholarshipKey, invoiceKey]
      );
      if (existing.rows.length) throw new Error('SCHOLARSHIP_ALREADY_APPLIED_TO_INVOICE');
      const awarded = await client.query(
        'SELECT COUNT(*)::int AS count FROM education_scholarship_grants WHERE scholarship_id = $1',
        [scholarshipKey]
      );
      const awardCount = Number(awarded.rows[0]?.count || 0);
      if (Number.isInteger(scholarship.numberOfAwards) && scholarship.numberOfAwards > 0 &&
          awardCount >= scholarship.numberOfAwards) throw new Error('SCHOLARSHIP_AWARD_LIMIT_REACHED');
      const deduction = Math.min(coverage, balance);
      const amountPaid = persistedPaid + deduction;
      const outstandingBalance = Math.max(0, balance - deduction);
      const status = outstandingBalance <= 0.000000001 ? 'PAID' : 'PARTIALLY_PAID';
      const updated: EducationInvoice = { ...invoice, amountPaid, outstandingBalance, status, updatedAt: now };
      const grantId = `schgrant-${randomUUID()}`;
      await client.query(
        'UPDATE education_invoices SET amount_paid = $2, outstanding_balance = $3, status = $4, data = $5::jsonb, updated_at = $6 WHERE id = $1',
        [invoiceKey, amountPaid, outstandingBalance, status, JSON.stringify(updated), now]
      );
      await client.query(
        `INSERT INTO education_scholarship_grants
         (id, scholarship_id, invoice_id, institution_id, student_id, amount_applied, actor_username, data, created_at)
         VALUES ($1,$2,$3,$4,$5,$6,$7,$8::jsonb,$9)`,
        [grantId, scholarshipKey, invoiceKey, institutionId, studentId, deduction, actor,
          JSON.stringify({ scholarshipTitle: scholarship.title, invoiceNumber: invoice.invoiceNumber, amountApplied: deduction }), now]
      );
      await this.audit(client, 'INVOICE', invoiceKey, 'APPLY_SCHOLARSHIP', actor, {
        scholarshipId: scholarshipKey, scholarshipTitle: scholarship.title, grantId, amountApplied: deduction,
        actorRole: 'FINANCE_OFFICER'
      });
      return { success: true, invoice: updated, grantId, amountApplied: deduction };
    });
  }

  async getScholarships(tier?: string, countryCode?: string): Promise<ScholarshipOpportunity[]> {
    const normalizedCountry = countryCode ? normalizeCountryCode(countryCode) : undefined;
    return this.transaction(async (client) => {
      const result = await client.query(
        'SELECT data FROM education_scholarships ORDER BY deadline ASC NULLS LAST, created_at DESC'
      );
      let scholarships = result.rows.map((row) => parseJson<ScholarshipOpportunity>(row.data));
      if (tier && tier !== 'all') {
        scholarships = scholarships.filter((item) =>
          Array.isArray(item.applicableTiers) && item.applicableTiers.includes(tier as any)
        );
      }
      if (normalizedCountry && normalizedCountry !== 'ALL' && normalizedCountry !== 'GLOBAL') {
        scholarships = scholarships.filter((item) =>
          Array.isArray(item.eligibleCountries) && item.eligibleCountries.some((country) =>
            normalizeCountryCode(country) === normalizedCountry
          )
        );
      }
      return scholarships;
    });
  }

  async getScholarshipById(id: string): Promise<ScholarshipOpportunity | null> {
    return this.transaction(async (client) => {
      const result = await client.query('SELECT data FROM education_scholarships WHERE id = $1', [id]);
      return result.rows.length ? parseJson<ScholarshipOpportunity>(result.rows[0].data) : null;
    });
  }


  async getStudentsByGuardian(guardianId: string): Promise<StudentIdentity[]> {
    const id = requiredText(guardianId, 'EDUCATION_GUARDIAN_ID_REQUIRED');
    return this.transaction(async (client) => {
      const result = await client.query(
        'SELECT data FROM education_students WHERE guardian_id = $1 ORDER BY created_at DESC, id ASC',
        [id]
      );
      return result.rows.map((row) => parseJson<StudentIdentity>(row.data));
    });
  }

  async getGuardianChildrenSummaries(guardianId: string): Promise<GuardianChildSummary[]> {
    const id = requiredText(guardianId, 'EDUCATION_GUARDIAN_ID_REQUIRED');
    return this.transaction(async (client) => {
      const result = await client.query(
        `SELECT gc.data,
                COALESCE(SUM(i.total_amount), 0)::text AS total_billed,
                COALESCE(SUM(i.amount_paid), 0)::text AS total_paid,
                COALESCE(SUM(i.outstanding_balance) FILTER (WHERE i.status NOT IN ('PAID', 'CANCELLED')), 0)::text AS outstanding_balance,
                COUNT(i.id) FILTER (WHERE i.status NOT IN ('PAID', 'CANCELLED'))::int AS active_invoice_count,
                MIN(i.data->>'dueDate') FILTER (WHERE i.status NOT IN ('PAID', 'CANCELLED')) AS next_due_date,
                (SELECT r.receipt_number
                   FROM education_receipts r
                   JOIN education_invoices ri ON ri.id = r.invoice_id
                  WHERE ri.student_id = gc.student_id
                  ORDER BY r.created_at DESC
                  LIMIT 1) AS recent_receipt_id
           FROM education_guardian_children gc
           LEFT JOIN education_invoices i ON i.student_id = gc.student_id
          WHERE gc.guardian_id = $1
          GROUP BY gc.student_id, gc.data
          ORDER BY gc.student_id ASC`,
        [id]
      );
      return result.rows.map((row) => ({
        ...parseJson<GuardianChildSummary>(row.data),
        totalBilledFiat: Number(row.total_billed || 0),
        totalPaidFiat: Number(row.total_paid || 0),
        outstandingBalanceFiat: Number(row.outstanding_balance || 0),
        currency: 'PI',
        activeInvoiceCount: Number(row.active_invoice_count || 0),
        ...(row.next_due_date ? { nextDueDate: String(row.next_due_date) } : {}),
        ...(row.recent_receipt_id ? { recentReceiptId: String(row.recent_receipt_id) } : {})
      }));
    });
  }

  async getInstitutionAnalytics(institutionId: string): Promise<{
    institution: InstitutionProfile | null;
    totalStudentsEnrolled: number;
    totalAdmissionsApplications: number;
    financials: {
      totalBilledUsd: number;
      totalCollectedUsd: number;
      outstandingBalanceUsd: number;
      collectionRatePercent: number;
      paidInvoicesCount: number;
      pendingInvoicesCount: number;
    };
  }> {
    const id = String(institutionId || '').trim();
    if (!id) throw new Error('EDUCATION_INSTITUTION_ID_REQUIRED');
    return this.transaction(async (client) => {
      const [institutionResult, analyticsResult] = await Promise.all([
        client.query('SELECT data FROM education_institutions WHERE id = $1', [id]),
        client.query(
          `SELECT
             (SELECT COUNT(*)::int FROM education_students WHERE institution_id = $1) AS total_students,
             (SELECT COUNT(*)::int FROM education_admissions WHERE institution_id = $1) AS total_admissions,
             COALESCE((SELECT SUM(total_amount) FROM education_invoices WHERE institution_id = $1), 0)::text AS total_billed,
             COALESCE((SELECT SUM(amount_paid) FROM education_invoices WHERE institution_id = $1), 0)::text AS total_collected,
             (SELECT COUNT(*)::int FROM education_invoices WHERE institution_id = $1 AND status = 'PAID') AS paid_invoices,
             (SELECT COUNT(*)::int FROM education_invoices WHERE institution_id = $1 AND status <> 'PAID') AS pending_invoices`,
          [id]
        )
      ]);
      const institution = institutionResult.rows.length
        ? parseJson<InstitutionProfile>(institutionResult.rows[0].data)
        : null;
      const row = analyticsResult.rows[0] || {};
      const totalBilled = Number(row.total_billed || 0);
      const totalCollected = Number(row.total_collected || 0);
      const outstanding = Math.max(0, totalBilled - totalCollected);
      return {
        institution,
        totalStudentsEnrolled: Number(row.total_students || 0),
        totalAdmissionsApplications: Number(row.total_admissions || 0),
        financials: {
          totalBilledUsd: totalBilled,
          totalCollectedUsd: totalCollected,
          outstandingBalanceUsd: outstanding,
          collectionRatePercent: totalBilled > 0 ? Math.round((totalCollected / totalBilled) * 100) : 100,
          paidInvoicesCount: Number(row.paid_invoices || 0),
          pendingInvoicesCount: Number(row.pending_invoices || 0)
        }
      };
    });
  }

  async getAuditLogs(entityType?: string): Promise<EducationAuditLog[]> {
    const normalizedType = String(entityType || '').trim().toUpperCase();
    return this.transaction(async (client) => {
      const result = normalizedType
        ? await client.query(
            'SELECT data FROM education_audit_logs WHERE entity_type = $1 ORDER BY created_at DESC, id ASC',
            [normalizedType]
          )
        : await client.query(
            'SELECT data FROM education_audit_logs ORDER BY created_at DESC, id ASC'
          );
      return result.rows.map((row) => parseJson<EducationAuditLog>(row.data));
    });
  }


  async getInstitutions(filter?: {
    countryCode?: string;
    country?: string;
    state?: string;
    tier?: string;
    institutionType?: string;
    isPublic?: boolean;
    verificationStatus?: string;
    search?: string;
  }): Promise<InstitutionProfile[]> {
    const rawCountry = filter?.countryCode || filter?.country;
    const normalizedCountry = rawCountry ? normalizeCountryCode(rawCountry) : undefined;
    return this.transaction(async (client) => {
      const conditions: string[] = [];
      const values: unknown[] = [];
      const addCondition = (column: string, value: string) => {
        values.push(value);
        conditions.push(`${column} = $${values.length}`);
      };
      if (normalizedCountry && normalizedCountry !== 'ALL') addCondition('country_code', normalizedCountry);
      if (filter?.institutionType && filter.institutionType !== 'all') addCondition('institution_type', filter.institutionType);
      if (filter?.verificationStatus && filter.verificationStatus !== 'ALL') addCondition('verification_status', filter.verificationStatus);
      const where = conditions.length ? ` WHERE ${conditions.join(' AND ')}` : '';
      const result = await client.query(`SELECT data FROM education_institutions${where} ORDER BY created_at ASC, id ASC`, values);
      let institutions = result.rows.map((row) => parseJson<InstitutionProfile>(row.data));
      if (filter?.state && filter.state !== 'all') institutions = institutions.filter((item) => matchesSubdivision(item.countryCode, item.state, filter.state));
      if (filter?.tier && filter.tier !== 'all') institutions = institutions.filter((item) => Array.isArray(item.supportedTiers) && item.supportedTiers.includes(filter.tier as any));
      if (filter?.isPublic !== undefined) institutions = institutions.filter((item) => item.isPublic === filter.isPublic);
      if (filter?.search?.trim()) {
        const query = filter.search.trim().toLowerCase();
        institutions = institutions.filter((item) => [item.name, item.institutionCode, item.city, item.state, item.legalName].some((value) => String(value || '').toLowerCase().includes(query)));
      }
      return institutions;
    });
  }

  async getInstitutionById(id: string): Promise<InstitutionProfile | null> {
    return this.transaction(async (client) => {
      const result = await client.query('SELECT data FROM education_institutions WHERE id = $1', [id]);
      return result.rows.length ? parseJson<InstitutionProfile>(result.rows[0].data) : null;
    });
  }

  /** Academic hierarchy is stored in the institution's canonical JSON document. */
  async getFacultiesByInstitution(institutionId: string): Promise<UniversityFaculty[]> {
    const institution = await this.getInstitutionById(institutionId);
    return institution && Array.isArray(institution.faculties) ? institution.faculties : [];
  }

  async getFacultyById(institutionId: string, facultyId: string): Promise<UniversityFaculty | null> {
    const faculties = await this.getFacultiesByInstitution(institutionId);
    return faculties.find((faculty) => faculty.id === facultyId) || null;
  }

  async getDepartmentsByFaculty(institutionId: string, facultyId: string): Promise<AcademicDepartment[]> {
    const faculty = await this.getFacultyById(institutionId, facultyId);
    return faculty && Array.isArray(faculty.departments) ? faculty.departments : [];
  }

  async getDepartmentById(institutionId: string, facultyId: string, departmentId: string): Promise<AcademicDepartment | null> {
    const departments = await this.getDepartmentsByFaculty(institutionId, facultyId);
    return departments.find((department) => department.id === departmentId) || null;
  }

  async getProgrammesByDepartment(institutionId: string, facultyId: string, departmentId: string): Promise<EducationProgramme[]> {
    const department = await this.getDepartmentById(institutionId, facultyId, departmentId);
    return department && Array.isArray(department.programmes) ? department.programmes : [];
  }

  async getAllProgrammesByInstitution(institutionId: string): Promise<EducationProgramme[]> {
    const institution = await this.getInstitutionById(institutionId);
    if (!institution) return [];
    if (Array.isArray(institution.programmes) && institution.programmes.length) return institution.programmes;
    const programmes: EducationProgramme[] = [];
    for (const faculty of institution.faculties || []) {
      for (const department of faculty.departments || []) programmes.push(...(department.programmes || []));
    }
    return programmes;
  }

  async getStudentById(id: string): Promise<StudentIdentity | null> {
    return this.transaction(async (client) => {
      const result = await client.query('SELECT data FROM education_students WHERE id = $1', [id]);
      return result.rows.length ? parseJson<StudentIdentity>(result.rows[0].data) : null;
    });
  }

  async getInvoiceById(id: string): Promise<EducationInvoice | null> {
    return this.transaction(async (client) => {
      const result = await client.query('SELECT data FROM education_invoices WHERE id = $1', [id]);
      return result.rows.length ? parseJson<EducationInvoice>(result.rows[0].data) : null;
    });
  }

  async getInvoices(filter: {
    studentId?: string;
    institutionId?: string;
    status?: string;
    guardianId?: string;
  } = {}): Promise<EducationInvoice[]> {
    return this.transaction(async (client) => {
      const conditions: string[] = [];
      const values: unknown[] = [];
      const addCondition = (column: string, value: string) => {
        values.push(value);
        conditions.push(column + ' = $' + values.length);
      };
      if (filter.studentId?.trim()) addCondition('student_id', filter.studentId.trim());
      if (filter.institutionId?.trim()) addCondition('institution_id', filter.institutionId.trim());
      if (filter.status?.trim() && filter.status.trim().toUpperCase() !== 'ALL') {
        addCondition('status', filter.status.trim());
      }
      if (filter.guardianId?.trim()) addCondition("data->>'guardianId'", filter.guardianId.trim());
      const where = conditions.length ? ' WHERE ' + conditions.join(' AND ') : '';
      const result = await client.query(
        'SELECT data FROM education_invoices' + where + ' ORDER BY created_at DESC, id ASC',
        values
      );
      return result.rows.map((row) => parseJson<EducationInvoice>(row.data));
    });
  }
  async listAdmissions(filter: { institutionId?: string; applicantEmail?: string; status?: AdmissionApplicationStatus } = {}): Promise<AdmissionApplication[]> {
    return this.transaction(async (client) => {
      const conditions: string[] = [];
      const values: unknown[] = [];
      if (filter.institutionId) {
        values.push(filter.institutionId);
        conditions.push('institution_id = $' + values.length);
      }
      if (filter.applicantEmail) {
        values.push(filter.applicantEmail.trim().toLowerCase());
        conditions.push('applicant_email = $' + values.length);
      }
      // Match the legacy repository contract: ALL means no status filter.
      if (filter.status && filter.status.trim().toUpperCase() !== 'ALL') {
        values.push(filter.status);
        conditions.push('status = 
      const where = conditions.length ? ' WHERE ' + conditions.join(' AND ') : '';
      const result = await client.query(
        'SELECT data FROM education_admissions' + where + ' ORDER BY created_at DESC',
        values
      );
      return result.rows.map((row) => parseJson<AdmissionApplication>(row.data));
    });
  }

  async listScholarships(filter: { sponsorType?: ScholarshipOpportunity['sponsorType'] } = {}): Promise<ScholarshipOpportunity[]> {
    return this.transaction(async (client) => {
      const values: unknown[] = [];
      const where = filter.sponsorType ? ' WHERE sponsor_type = $1' : '';
      if (filter.sponsorType) values.push(filter.sponsorType);
      const result = await client.query(
        'SELECT data FROM education_scholarships' + where + ' ORDER BY deadline ASC NULLS LAST, created_at DESC',
        values
      );
      return result.rows.map((row) => parseJson<ScholarshipOpportunity>(row.data));
    });
  }



} + values.length);
      }
      const where = conditions.length ? ' WHERE ' + conditions.join(' AND ') : '';
      const result = await client.query(
        'SELECT data FROM education_admissions' + where + ' ORDER BY created_at DESC',
        values
      );
      return result.rows.map((row) => parseJson<AdmissionApplication>(row.data));
    });
  }

  async listScholarships(filter: { sponsorType?: ScholarshipOpportunity['sponsorType'] } = {}): Promise<ScholarshipOpportunity[]> {
    return this.transaction(async (client) => {
      const values: unknown[] = [];
      const where = filter.sponsorType ? ' WHERE sponsor_type = $1' : '';
      if (filter.sponsorType) values.push(filter.sponsorType);
      const result = await client.query(
        'SELECT data FROM education_scholarships' + where + ' ORDER BY deadline ASC NULLS LAST, created_at DESC',
        values
      );
      return result.rows.map((row) => parseJson<ScholarshipOpportunity>(row.data));
    });
  }



}