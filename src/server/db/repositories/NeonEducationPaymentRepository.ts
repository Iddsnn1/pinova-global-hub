import { createHash, randomUUID } from 'node:crypto';
import { Pool } from '@neondatabase/serverless';
import { piDecimalForStorage } from '../../services/piDecimal';
import type {
  DigitalEducationReceipt,
  EducationAuditLog,
  EducationInvoice,
  EducationPaymentTransaction
} from '../../../types/education';

type PaymentInput = {
  invoiceId: string;
  amountPaid: number;
  currency: string;
  piAmount?: number;
  piPaymentId?: string;
  piTxid?: string;
  paymentMethod: 'PI_NETWORK' | 'FIAT_ESCROW' | 'SCHOLARSHIP_GRANT';
  payerUsername: string;
  idempotencyKey?: string;
};

type QueryResult = { rows: Array<Record<string, any>> };
type TransactionClient = {
  query(text: string, values?: unknown[]): Promise<QueryResult>;
  release(): void;
};
type TransactionPool = {
  connect(): Promise<TransactionClient>;
  end(): Promise<void>;
};

export type EducationPaymentResult = {
  success: true;
  payment: EducationPaymentTransaction;
  invoice: EducationInvoice;
  receipt: DigitalEducationReceipt;
};

function computeReceiptDigest(params: { receiptReference: string; invoiceReference: string; paymentId: string; studentId: string; institutionId: string; amount: number; currency: string; paymentTimestamp: string; settlementStatus: string }): string {
  const canonicalPayload = [
    params.receiptReference.trim().toUpperCase(), params.invoiceReference.trim(),
    params.paymentId.trim(), params.studentId.trim(), params.institutionId.trim(),
    piDecimalForStorage(params.amount), params.currency.trim().toUpperCase(),
    params.paymentTimestamp.trim(), params.settlementStatus.trim().toUpperCase()
  ].join('|');
  return createHash('sha256').update(canonicalPayload).digest('hex');
}

function asObject(value: unknown): Record<string, any> {
  if (typeof value === 'string') return JSON.parse(value);
  if (value && typeof value === 'object') return value as Record<string, any>;
  throw new Error('EDUCATION_NEON_INVALID_JSON_RECORD');
}

/**
 * Durable Education settlement repository.
 *
 * Uses one interactive PostgreSQL transaction for invoice lock/update,
 * payment, receipt and audit log. It is deliberately not wired into the
 * existing route until invoice/student/institution writes are migrated to
 * the same Neon repository; mixed file/Neon settlement is not safe.
 */
export class NeonEducationPaymentRepository {
  private readonly poolFactory: (connectionString: string) => TransactionPool;

  constructor(poolFactory?: (connectionString: string) => TransactionPool) {
    this.poolFactory = poolFactory || ((connectionString) => new Pool({ connectionString }) as unknown as TransactionPool);
  }

  private async readRecords<T>(sql: string, values: unknown[] = []): Promise<T[]> {
    const connectionString = String(process.env.DATABASE_URL || '').trim();
    if (!connectionString) throw new Error('NEON_DATABASE_URL_UNAVAILABLE_OR_INVALID');
    const pool = this.poolFactory(connectionString);
    let client: TransactionClient | null = null;
    try {
      client = await pool.connect();
      const result = await client.query(sql, values);
      return result.rows.map((row) => asObject(row.data) as T);
    } finally {
      try {
        client?.release();
      } finally {
        await pool.end();
      }
    }
  }

  async getPaymentsByInvoiceId(invoiceId: string): Promise<EducationPaymentTransaction[]> {
    const cleanId = String(invoiceId || '').trim();
    if (!cleanId) return [];
    return this.readRecords<EducationPaymentTransaction>(
      'SELECT data FROM education_payments WHERE invoice_id = $1 ORDER BY verified_at DESC, id ASC',
      [cleanId]
    );
  }

  async getPaymentById(paymentId: string): Promise<EducationPaymentTransaction | null> {
    const cleanId = String(paymentId || '').trim();
    if (!cleanId) return null;
    const rows = await this.readRecords<EducationPaymentTransaction>(
      'SELECT data FROM education_payments WHERE id = $1 LIMIT 1',
      [cleanId]
    );
    return rows[0] || null;
  }

  async getAllPayments(): Promise<EducationPaymentTransaction[]> {
    return this.readRecords<EducationPaymentTransaction>(
      'SELECT data FROM education_payments ORDER BY verified_at DESC, id ASC'
    );
  }

  async getReceiptByNumber(receiptNumber: string): Promise<DigitalEducationReceipt | null> {
    const cleanNumber = String(receiptNumber || '').trim().toUpperCase();
    if (!cleanNumber) return null;
    const rows = await this.readRecords<DigitalEducationReceipt>(
      'SELECT data FROM education_receipts WHERE receipt_number = $1 LIMIT 1',
      [cleanNumber]
    );
    return rows[0] || null;
  }

  async verifyReceipt(receiptNumber: string): Promise<{
    valid: boolean;
    found: boolean;
    status: 'VERIFIED' | 'TAMPERED' | 'NOT_FOUND';
    receiptReference: string;
    algorithm: string;
    digest?: string;
    receipt?: DigitalEducationReceipt;
    error?: string;
  }> {
    const cleanNumber = String(receiptNumber || '').trim().toUpperCase();
    if (!cleanNumber) {
      return { valid: false, found: false, status: 'NOT_FOUND', receiptReference: cleanNumber,
        algorithm: 'SHA-256', error: 'Receipt reference not found in verified registry' };
    }
    const receipt = await this.getReceiptByNumber(cleanNumber);
    if (!receipt) {
      return { valid: false, found: false, status: 'NOT_FOUND', receiptReference: cleanNumber,
        algorithm: 'SHA-256', error: 'Receipt reference not found in verified registry' };
    }
    const expectedDigest = computeReceiptDigest({
      receiptReference: receipt.receiptNumber,
      invoiceReference: receipt.invoiceNumber || receipt.invoiceId,
      paymentId: receipt.paymentId || receipt.piPaymentId || '',
      studentId: receipt.studentId || '',
      institutionId: receipt.institutionId,
      amount: receipt.amountPaid,
      currency: receipt.currency,
      paymentTimestamp: receipt.paymentDate,
      settlementStatus: receipt.settlementStatus || 'SETTLED'
    });
    if (expectedDigest !== receipt.verificationHash) {
      return { valid: false, found: true, status: 'TAMPERED', receiptReference: receipt.receiptNumber,
        algorithm: 'SHA-256', digest: receipt.verificationHash,
        error: 'Cryptographic digest mismatch: protected receipt payload has been tampered with or modified.' };
    }
    return {
      valid: true, found: true, status: 'VERIFIED', receiptReference: receipt.receiptNumber,
      algorithm: 'SHA-256', digest: receipt.verificationHash,
      receipt: { ...receipt, publicSafeSummary: { ...receipt.publicSafeSummary, isAuthentic: true } }
    };
  }

  async recordPayment(params: PaymentInput): Promise<EducationPaymentResult> {
    const connectionString = String(process.env.DATABASE_URL || '').trim();
    if (!connectionString) throw new Error('NEON_DATABASE_URL_UNAVAILABLE_OR_INVALID');
    if (!params.invoiceId?.trim()) throw new Error('EDUCATION_INVOICE_ID_REQUIRED');
    if (!Number.isFinite(params.amountPaid) || params.amountPaid <= 0) throw new Error('PAYMENT_AMOUNT_REQUIRED');
    if (!params.payerUsername?.trim()) throw new Error('PAYMENT_PAYER_REQUIRED');

    const currency = String(params.currency || '').trim().toUpperCase();
    if (currency !== 'PI') throw new Error('EDUCATION_PI_CURRENCY_REQUIRED');
    if (params.paymentMethod !== 'PI_NETWORK') throw new Error('EDUCATION_PAYMENT_METHOD_NOT_ENABLED');
    if (!params.piPaymentId?.trim()) throw new Error('PI_PAYMENT_ID_REQUIRED');
    if (!Number.isFinite(params.piAmount) || Number(params.piAmount) <= 0) throw new Error('PI_AMOUNT_REQUIRED');
    if (Math.abs(Number(params.piAmount) - params.amountPaid) > 1e-12) throw new Error('PI_AMOUNT_MISMATCH');

    const idempotencyKey = String(params.idempotencyKey || params.piPaymentId).trim();
    if (!idempotencyKey) throw new Error('PAYMENT_IDEMPOTENCY_KEY_REQUIRED');

    const pool = this.poolFactory(connectionString);
    let client: TransactionClient | null = null;
    let inTransaction = false;
    try {
      // Keep connection acquisition inside the guarded lifecycle. Neon can
      // reject connect() before a client exists; the pool must still be closed.
      client = await pool.connect();
      await client.query('BEGIN');
      inTransaction = true;

      const replay = await client.query(
        `SELECT p.data AS payment_data, r.data AS receipt_data, i.data AS invoice_data
         FROM education_payments p
         LEFT JOIN education_receipts r ON r.payment_id = p.id
         LEFT JOIN education_invoices i ON i.id = p.invoice_id
         WHERE p.idempotency_key = $1 OR p.pi_payment_id = $2 OR ($3 <> '' AND p.pi_txid = $3)
         FOR UPDATE OF p`,
        [idempotencyKey, params.piPaymentId, params.piTxid || '']
      );

      if (replay.rows.length > 1) {
        // The idempotency key, Pi payment ID and chain txid must all resolve
        // to the same persisted settlement. Separate matches indicate identity
        // collision or inconsistent historical data; never guess which receipt to replay.
        throw new Error('PAYMENT_REPLAY_IDENTITY_CONFLICT');
      }
      if (replay.rows.length) {
        const row = replay.rows[0];
        if (!row.receipt_data || !row.invoice_data) throw new Error('PAYMENT_REPLAY_RECORD_INCOMPLETE');
        const payment = asObject(row.payment_data) as unknown as EducationPaymentTransaction;
        const receipt = asObject(row.receipt_data) as unknown as DigitalEducationReceipt;
        const invoice = asObject(row.invoice_data) as unknown as EducationInvoice;
        const same = payment.invoiceId === params.invoiceId &&
          payment.currency.toUpperCase() === currency &&
          Math.abs(payment.amountPaid - params.amountPaid) <= 1e-12 &&
          Math.abs(payment.piAmount - Number(params.piAmount)) <= 1e-12 &&
          (payment.piPaymentId || '') === (params.piPaymentId || '') &&
          (payment.piTxid || '') === (params.piTxid || '') &&
          payment.paymentMethod === params.paymentMethod &&
          payment.payerUsername.trim().toLowerCase() === params.payerUsername.trim().toLowerCase();
        if (!same) throw new Error('PAYMENT_REPLAY_BINDING_MISMATCH');
        await client.query('COMMIT');
        inTransaction = false;
        return { success: true, payment, invoice, receipt };
      }

      const invoiceResult = await client.query(
        'SELECT id, institution_id, student_id, status, currency, total_amount, amount_paid, outstanding_balance, data FROM education_invoices WHERE id = $1 FOR UPDATE',
        [params.invoiceId]
      );
      if (!invoiceResult.rows.length) throw new Error('EDUCATION_INVOICE_NOT_FOUND');
      const row = invoiceResult.rows[0];
      const invoice = asObject(row.data) as unknown as EducationInvoice;
      if (String(row.currency).toUpperCase() !== 'PI' || String(invoice.currency).toUpperCase() !== 'PI') {
        throw new Error('PI_NATIVE_INVOICE_REQUIRED');
      }
      const outstanding = Number(row.outstanding_balance);
      if (!Number.isFinite(outstanding) || params.amountPaid > outstanding + 1e-12) {
        throw new Error('PAYMENT_EXCEEDS_OUTSTANDING_BALANCE');
      }
      if (String(row.status).toUpperCase() === 'PAID' || outstanding <= 1e-12) {
        throw new Error('INVOICE_ALREADY_PAID');
      }
      if (invoice.institutionId !== row.institution_id || invoice.studentId !== row.student_id) {
        throw new Error('EDUCATION_INVOICE_SCOPE_MISMATCH');
      }

      const timestamp = new Date().toISOString();
      const suffix = randomUUID().replace(/-/g, '').slice(0, 10).toUpperCase();
      const paymentId = `PAY-EDU-${Date.now()}-${suffix}`;
      const receiptNumber = `RCP-EDU-${String(invoice.institutionId).slice(-3).toUpperCase()}-${Date.now().toString().slice(-6)}-${suffix}`;
      const verificationReference = `VER-EDU-${suffix}`;
      const newAmountPaid = Number(row.amount_paid) + params.amountPaid;
      const newOutstanding = Math.max(0, Number(row.total_amount) - newAmountPaid);
      const newStatus = newOutstanding <= 1e-12 ? 'PAID' : 'PARTIALLY_PAID';
      const updatedInvoice: EducationInvoice = {
        ...invoice,
        amountPaid: newAmountPaid,
        outstandingBalance: newOutstanding,
        status: newStatus,
        installmentsPaidCount: Number(invoice.installmentsPaidCount || 0) + 1,
        updatedAt: timestamp
      };
      const auditHash = computeReceiptDigest({
        receiptReference: receiptNumber, invoiceReference: invoice.invoiceNumber, paymentId,
        studentId: invoice.studentId, institutionId: invoice.institutionId,
        amount: params.amountPaid, currency, paymentTimestamp: timestamp, settlementStatus: 'SETTLED'
      });;
      const payment: EducationPaymentTransaction = {
        id: paymentId,
        invoiceId: invoice.id,
        institutionId: invoice.institutionId,
        studentId: invoice.studentId,
        amountPaid: params.amountPaid,
        currency,
        piAmount: Number(params.piAmount),
        piPaymentId: params.piPaymentId,
        piTxid: params.piTxid,
        paymentMethod: 'PI_NETWORK',
        status: 'VERIFIED_COMPLETED',
        receiptNumber,
        payerUsername: params.payerUsername.trim(),
        idempotencyKey,
        verifiedAt: timestamp,
        auditHash
      };
      const receipt: DigitalEducationReceipt = {
        receiptNumber,
        verificationReference,
        verificationHash: auditHash,
        algorithm: 'SHA-256',
        invoiceId: invoice.id,
        invoiceNumber: invoice.invoiceNumber,
        paymentId,
        institutionId: invoice.institutionId,
        institutionName: invoice.institutionName,
        studentId: invoice.studentId,
        studentName: invoice.studentName,
        studentMatricOrReg: invoice.studentMatricOrReg,
        educationLevel: invoice.programmeOrClass || invoice.educationLevel || 'Undergraduate',
        academicSession: invoice.academicSession,
        termOrSemester: invoice.termOrSemester,
        chargeDescription: (invoice.items || invoice.lineItems || []).map((item) => item.description || (item as any).title || 'Fee item').join(', ') || 'School Fee Payment',
        amountPaid: params.amountPaid,
        currency,
        piAmount: Number(params.piAmount),
        piPaymentId: params.piPaymentId,
        piTxid: params.piTxid,
        paymentMethod: 'PI_NETWORK',
        paymentDate: timestamp,
        settlementStatus: 'SETTLED',
        verifiedByServer: true,
        publicSafeSummary: {
          receiptNumber,
          institutionName: invoice.institutionName,
          academicSession: invoice.academicSession,
          termOrSemester: invoice.termOrSemester,
          amountPaidFormatted: `${Number(params.piAmount).toFixed(12)} π`,
          verifiedAt: timestamp,
          isAuthentic: true
        }
      };
      const audit: EducationAuditLog = {
        id: `EDU-AUDIT-${suffix}`,
        action: 'SETTLE_FEE_PAYMENT',
        entityType: 'PAYMENT',
        entityId: paymentId,
        actorUsername: params.payerUsername.trim(),
        actorRole: 'PARENT',
        details: `Paid ${params.amountPaid} π for Invoice ${invoice.invoiceNumber}. Receipt ${receiptNumber} generated.`,
        timestamp,
        auditHash
      };

      const update = await client.query(
        `UPDATE education_invoices
         SET amount_paid = $2, outstanding_balance = $3, status = $4, data = $5::jsonb, updated_at = $6
         WHERE id = $1 AND outstanding_balance >= $7
         RETURNING id`,
        [invoice.id, newAmountPaid, newOutstanding, newStatus, JSON.stringify(updatedInvoice), timestamp, params.amountPaid]
      );
      if (!update.rows.length) throw new Error('EDUCATION_INVOICE_BALANCE_CHANGED');

      await client.query(
        `INSERT INTO education_payments
         (id, invoice_id, institution_id, student_id, pi_payment_id, pi_txid, idempotency_key, amount_paid, currency, status, data, verified_at)
         VALUES ($1,$2,$3,$4,$5,$6,$7,$8,'PI','VERIFIED_COMPLETED',$9::jsonb,$10)`,
        [payment.id, payment.invoiceId, payment.institutionId, payment.studentId, payment.piPaymentId, payment.piTxid || null, payment.idempotencyKey, payment.amountPaid, JSON.stringify(payment), timestamp]
      );
      await client.query(
        `INSERT INTO education_receipts (receipt_number, payment_id, invoice_id, verification_hash, data, created_at)
         VALUES ($1,$2,$3,$4,$5::jsonb,$6)`,
        [receipt.receiptNumber, payment.id, invoice.id, auditHash, JSON.stringify(receipt), timestamp]
      );
      await client.query(
        `INSERT INTO education_audit_logs (id, entity_type, entity_id, action, actor_username, audit_hash, data, created_at)
         VALUES ($1,'PAYMENT',$2,$3,$4,$5,$6::jsonb,$7)`,
        [audit.id, paymentId, audit.action, audit.actorUsername, auditHash, JSON.stringify(audit), timestamp]
      );

      await client.query('COMMIT');
      inTransaction = false;
      return { success: true, payment, invoice: updatedInvoice, receipt };
    } catch (error) {
      if (inTransaction && client) {
        try { await client.query('ROLLBACK'); } catch { /* preserve original failure */ }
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
}
