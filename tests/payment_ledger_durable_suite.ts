import assert from 'node:assert/strict';
import { PaymentLedgerRepository } from '../src/server/db/repositories/PaymentLedgerRepository';

type Row = Record<string, any>;

function fakeNeon() {
  const rows = new Map<string, Row>();
  const sql = async (strings: TemplateStringsArray, ...values: any[]) => {
    const query = strings.join('?').replace(/\s+/g, ' ').trim().toLowerCase();
    if (query.includes("to_regclass('public.payment_ledger')")) return [{ ledger: 'payment_ledger' }];
    if (query.startsWith('select * from payment_ledger where payment_id')) {
      const row = rows.get(String(values[0]));
      return row ? [{ ...row }] : [];
    }
    if (query.startsWith('select * from payment_ledger where txid')) {
      const row = [...rows.values()].find((value) => value.txid === values[0]);
      return row ? [{ ...row }] : [];
    }
    if (query.startsWith('select * from payment_ledger where order_id')) {
      const row = [...rows.values()].find((value) => value.order_id === values[0]);
      return row ? [{ ...row }] : [];
    }
    if (query.startsWith('select * from payment_ledger order by updated_at desc')) return [...rows.values()].map((row) => ({ ...row }));
    if (query.startsWith('select count(*)')) return [{ count: rows.size }];
    if (query.startsWith('insert into payment_ledger')) {
      const [payment_id, order_id, buyer_username, seller_name, amount_pi, txid, status,
        approval_status, completion_status, idempotency_key, verified_at, timestamp_ms,
        metadata, created_at, updated_at] = values;
      const existing = rows.get(String(payment_id));
      if (existing?.txid && txid && existing.txid !== txid) throw new Error('PAYMENT_LEDGER_CONFLICT');
      if (existing?.order_id && order_id && existing.order_id !== order_id) throw new Error('PAYMENT_LEDGER_CONFLICT');
      if (existing?.status === 'CANCELLED') throw new Error('PAYMENT_LEDGER_CONFLICT');
      if (txid && [...rows.values()].some((row) => row.txid === txid && row.payment_id !== payment_id)) {
        const error: any = new Error('duplicate txid');
        error.code = '23505';
        error.constraint = 'payment_ledger_txid_unique';
        throw error;
      }
      const parsedMetadata = typeof metadata === 'string' ? JSON.parse(metadata) : metadata;
      const row: Row = {
        payment_id, order_id: order_id ?? existing?.order_id ?? null,
        buyer_username: buyer_username ?? existing?.buyer_username ?? null,
        seller_name: seller_name ?? existing?.seller_name ?? null,
        amount_pi: amount_pi ?? existing?.amount_pi ?? null,
        txid: txid ?? existing?.txid ?? null,
        status: existing?.status === 'COMPLETED' || existing?.status === 'CANCELLED' ? existing.status : status,
        approval_status: existing?.approval_status === 'APPROVED' ? 'APPROVED' : approval_status,
        completion_status: existing?.completion_status === 'COMPLETED' ? 'COMPLETED' : completion_status,
        idempotency_key: idempotency_key ?? existing?.idempotency_key ?? null,
        verified_at: verified_at ?? existing?.verified_at ?? null,
        timestamp_ms: Math.max(Number(existing?.timestamp_ms || 0), Number(timestamp_ms)),
        metadata: { ...(existing?.metadata || {}), ...(parsedMetadata || {}) },
        created_at: existing?.created_at || created_at,
        updated_at
      };
      rows.set(String(payment_id), row);
      return [{ ...row }];
    }
    throw new Error('UNHANDLED_FAKE_SQL:' + query);
  };
  return { sql: sql as any, rows };
}

async function run() {
  const { sql, rows } = fakeNeon();
  const repository = new PaymentLedgerRepository(sql);

  const approved = await repository.recordApproval('pay-1', {
    orderId: 'order-1', buyerUsername: 'buyer', amountPi: 2.5, idempotencyKey: 'idem-1'
  });
  assert.equal(approved.status, 'APPROVED');
  assert.equal(rows.size, 1, 'Approval is persisted to the SQL adapter');

  const completed = await repository.recordCompletion('pay-1', 'tx-1');
  assert.equal(completed.status, 'COMPLETED');
  assert.equal(completed.txid, 'tx-1');
  assert.equal((await repository.findByTxid('tx-1'))?.paymentId, 'pay-1');
  assert.equal((await repository.findByOrderId('order-1'))?.paymentId, 'pay-1');

  const replay = await repository.recordApproval('pay-1');
  assert.equal(replay.status, 'COMPLETED', 'Approval replay cannot downgrade a completed payment');
  assert.equal(replay.txid, 'tx-1', 'Approval replay preserves the authoritative transaction id');

  await assert.rejects(
    () => repository.recordCompletion('pay-2', 'tx-1'),
    /PAYMENT_LEDGER_TXID_ALREADY_BOUND/
  );
  await assert.rejects(
    () => repository.recordCompletion('pay-1', 'different-tx'),
    /PAYMENT_LEDGER_TXID_MISMATCH/
  );
  await assert.rejects(
    () => repository.recordApproval('pay-1', { orderId: 'another-order' }),
    /PAYMENT_LEDGER_CONFLICT/
  );

  assert.equal((await repository.recordCancellation('pay-1'))?.status, 'COMPLETED', 'Cancellation cannot downgrade a completed payment');
  await repository.recordApproval('pay-3');
  const cancelled = await repository.recordCancellation('pay-3', 'test cancellation');
  assert.equal(cancelled?.status, 'CANCELLED');
  assert.equal((await repository.recordApproval('pay-3')).status, 'CANCELLED', 'Approval replay cannot revive a cancelled payment');
  await assert.rejects(() => repository.recordCompletion('pay-3', 'tx-3'), /PAYMENT_LEDGER_CANCELLED_CANNOT_COMPLETE/);
  assert.equal((await repository.count()), 2);
  assert.equal((await repository.getAll()).length, 2);

  const oldNodeEnv = process.env.NODE_ENV;
  const oldDatabaseUrl = process.env.DATABASE_URL;
  process.env.NODE_ENV = 'production';
  process.env.DATABASE_URL = '';
  const productionWithoutDatabase = new PaymentLedgerRepository();
  await assert.rejects(
    () => productionWithoutDatabase.findByPaymentId('pay-missing'),
    /PAYMENT_LEDGER_DURABLE_DATABASE_REQUIRED/
  );
  if (oldNodeEnv === undefined) delete process.env.NODE_ENV;
  else process.env.NODE_ENV = oldNodeEnv;
  if (oldDatabaseUrl === undefined) delete process.env.DATABASE_URL;
  else process.env.DATABASE_URL = oldDatabaseUrl;

  console.log('Durable Neon payment ledger suite passed.');
}

run().catch((error) => {
  console.error('Durable Neon payment ledger suite failed:', error);
  process.exitCode = 1;
});
