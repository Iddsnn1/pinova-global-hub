import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { NeonEducationPaymentRepository } from '../src/server/db/repositories/NeonEducationPaymentRepository';
import type { EducationInvoice } from '../src/types/education';

const invoice: EducationInvoice = {
  id: 'inv-1', invoiceNumber: 'INV-1', institutionId: 'inst-1', institutionName: 'Verified College',
  studentId: 'stu-1', studentName: 'Test Student', studentMatricOrReg: 'REG-1',
  educationTier: 'tertiary', programmeOrClass: 'Computer Science', academicSession: '2026/2027',
  termOrSemester: 'First Semester', items: [], subtotal: 10, discountAmount: 0, taxAmount: 0,
  totalAmount: 10, amountPaid: 0, outstandingBalance: 10, currency: 'PI', dueDate: '2027-01-01',
  status: 'UNPAID', allowedInstallments: 2, installmentsPaidCount: 0,
  createdAt: new Date().toISOString(), updatedAt: new Date().toISOString()
};

function harness(failAt?: string, replayRows: Array<Record<string, unknown>> = []) {
  const statements: string[] = [];
  const persisted: Record<string, any> = {};
  let committed = false;
  let rolledBack = false;
  const client = {
    async query(text: string, values: unknown[] = []) {
      statements.push(text.trim().split(/\\s+/).slice(0, 4).join(' '));
      if (text.includes('SELECT p.data AS payment_data')) return { rows: replayRows };
      if (text.includes('SELECT id, institution_id, student_id')) return {
        rows: [{
          id: invoice.id, institution_id: invoice.institutionId, student_id: invoice.studentId,
          status: 'UNPAID', currency: 'PI', total_amount: '10', amount_paid: '0',
          outstanding_balance: '10', data: invoice
        }]
      };
      if (text.includes('UPDATE education_invoices')) return { rows: [{ id: invoice.id }] };
      if (failAt && text.includes(failAt)) throw new Error('SIMULATED_WRITE_FAILURE');
      if (text.includes('INSERT INTO education_payments')) persisted.payment = JSON.parse(String(values[8]));
      if (text.includes('INSERT INTO education_receipts')) persisted.receipt = JSON.parse(String(values[4]));
      if (text.includes('INSERT INTO education_audit_logs')) persisted.audit = JSON.parse(String(values[5]));
      if (text === 'COMMIT') committed = true;
      if (text === 'ROLLBACK') rolledBack = true;
      return { rows: [] };
    },
    release() {}
  };
  const pool = {
    async connect() { return client; },
    async end() {}
  };
  return {
    repository: new NeonEducationPaymentRepository(() => pool),
    statements, persisted,
    committed: () => committed,
    rolledBack: () => rolledBack
  };
}

function readHarness() {
  const payment = { id: 'pay-1', invoiceId: 'inv-1', amountPaid: 4, currency: 'PI' };
  const receipt = { receiptNumber: 'EDU-RCPT-1', paymentId: 'pay-1', invoiceId: 'inv-1', invoiceNumber: 'INV-1', studentId: 'stu-1', institutionId: 'inst-1', amountPaid: 4, currency: 'PI', paymentDate: '2026-12-26T00:00:00.000Z', settlementStatus: 'SETTLED', verificationHash: createHash('sha256').update(['EDU-RCPT-1','INV-1','pay-1','stu-1','inst-1','4.000000000000','PI','2026-12-26T00:00:00.000Z','SETTLED'].join('|')).digest('hex'), publicSafeSummary: { isAuthentic: false } };
  const queries: Array<{ sql: string; values: unknown[] }> = [];
  const client = {
    async query(sql: string, values: unknown[] = []) {
      queries.push({ sql, values });
      if (sql.includes('FROM education_payments WHERE invoice_id')) return { rows: [{ data: payment }] };
      if (sql.includes('FROM education_payments WHERE id')) return { rows: [{ data: payment }] };
      if (sql.includes('FROM education_payments ORDER BY')) return { rows: [{ data: payment }] };
      if (sql.includes('FROM education_receipts WHERE receipt_number')) return { rows: String(values[0] || '') === 'EDU-RCPT-1' ? [{ data: receipt }] : [] };
      return { rows: [] };
    },
    release() {}
  };
  const pool = { async connect() { return client; }, async end() {} };
  return { repository: new NeonEducationPaymentRepository(() => pool), queries };
}

async function run() {
  process.env.DATABASE_URL = 'postgresql://test:test@localhost/test';
  const input = {
    invoiceId: 'inv-1', amountPaid: 4, currency: 'PI', piAmount: 4,
    piPaymentId: 'pi-pay-1', piTxid: 'tx-1', paymentMethod: 'PI_NETWORK' as const,
    payerUsername: 'pioneer', idempotencyKey: 'idem-1'
  };

  let poolClosedAfterConnectFailure = false;
  const unavailablePool = {
    async connect() { throw new Error('simulated payment connection failure'); },
    async end() { poolClosedAfterConnectFailure = true; }
  };
  const unavailableRepository = new NeonEducationPaymentRepository(() => unavailablePool as any);
  await assert.rejects(
    () => unavailableRepository.recordPayment(input),
    /simulated payment connection failure/
  );
  assert.equal(poolClosedAfterConnectFailure, true, 'payment Neon pool must close when connection setup fails');

  const success = harness();
  const result = await success.repository.recordPayment(input);
  assert.equal(result.success, true);
  assert.equal(result.invoice.amountPaid, 4);
  assert.equal(result.invoice.outstandingBalance, 6);
  assert.equal(result.payment.status, 'VERIFIED_COMPLETED');
  assert.equal(result.receipt.paymentId, result.payment.id);
  const canonicalReceiptPayload = [
    result.receipt.receiptNumber.trim().toUpperCase(),
    result.receipt.invoiceNumber.trim(),
    result.payment.id.trim(),
    result.receipt.studentId!.trim(),
    result.receipt.institutionId.trim(),
    '4.000000000000',
    result.receipt.currency.trim().toUpperCase(),
    result.receipt.paymentDate.trim(),
    'SETTLED'
  ].join('|');
  assert.equal(
    result.receipt.verificationHash,
    createHash('sha256').update(canonicalReceiptPayload).digest('hex'),
    'Neon receipt digest must preserve the legacy public-verification contract'
  );
  assert.equal(success.committed(), true);
  assert.equal(success.rolledBack(), false);
  assert.ok(success.statements.some((s) => s.startsWith('INSERT INTO education_payments')));
  assert.ok(success.statements.some((s) => s.startsWith('INSERT INTO education_receipts')));
  assert.ok(success.statements.some((s) => s.startsWith('INSERT INTO education_audit_logs')));

  const failed = harness('INSERT INTO education_receipts');
  await assert.rejects(() => failed.repository.recordPayment(input), /SIMULATED_WRITE_FAILURE/);
  assert.equal(failed.committed(), false);
  assert.equal(failed.rolledBack(), true);

  const conflictingReplay = harness(undefined, [
    { payment_data: {}, receipt_data: {}, invoice_data: {} },
    { payment_data: {}, receipt_data: {}, invoice_data: {} }
  ]);
  await assert.rejects(
    () => conflictingReplay.repository.recordPayment(input),
    /PAYMENT_REPLAY_IDENTITY_CONFLICT/
  );
  assert.equal(conflictingReplay.committed(), false);
  assert.equal(conflictingReplay.rolledBack(), true);

  const invalid = harness();
  await assert.rejects(
    () => invalid.repository.recordPayment({ ...input, amountPaid: 11, piAmount: 11 }),
    /PAYMENT_EXCEEDS_OUTSTANDING_BALANCE/
  );
  assert.equal(invalid.committed(), false);
  assert.equal(invalid.rolledBack(), true);

  const readers = readHarness();
  const invoicePayments = await readers.repository.getPaymentsByInvoiceId(' inv-1 ');
  assert.equal(invoicePayments.length, 1);
  assert.equal(invoicePayments[0].id, 'pay-1');
  assert.ok(readers.queries.some((q) => q.sql.includes('WHERE invoice_id = $1') && q.values[0] === 'inv-1'));
  assert.equal((await readers.repository.getPaymentById('pay-1'))?.id, 'pay-1');
  assert.equal((await readers.repository.getAllPayments()).length, 1);
  assert.equal((await readers.repository.getReceiptByNumber(' edu-rcpt-1 '))?.receiptNumber, 'EDU-RCPT-1');
  const verifiedReceipt = await readers.repository.verifyReceipt(' edu-rcpt-1 ');
  assert.equal(verifiedReceipt.status, 'VERIFIED');
  assert.equal(verifiedReceipt.valid, true);
  assert.equal(verifiedReceipt.receipt?.publicSafeSummary?.isAuthentic, true);
  assert.equal((await readers.repository.verifyReceipt('missing')).status, 'NOT_FOUND');
  assert.ok(readers.queries.some((q) => q.sql.includes('WHERE receipt_number = $1') && q.values[0] === 'EDU-RCPT-1'));
  assert.deepEqual(await readers.repository.getPaymentsByInvoiceId('   '), []);
  assert.equal(await readers.repository.getPaymentById('   '), null);
  assert.equal(await readers.repository.getReceiptByNumber('   '), null);
  assert.equal((await readers.repository.verifyReceipt('   ')).status, 'NOT_FOUND');

  console.log('Neon Education atomic payment repository contract: GREEN');
}

run().catch((error) => {
  console.error(error);
  process.exit(1);
});
