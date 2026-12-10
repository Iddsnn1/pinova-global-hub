import assert from 'node:assert/strict';
import { NeonPstpWorkflowRepository } from '../src/server/db/repositories/NeonPstpWorkflowRepository';

function makeSql(response: unknown) {
  const calls: Array<{ query: string; values: unknown[] }> = [];
  const sql = async (parts: TemplateStringsArray, ...values: unknown[]) => {
    calls.push({ query: parts.join('?'), values });
    return response as any;
  };
  return { sql: sql as any, calls };
}

async function run() {
  const dispute = {
    id: 'DSP-ATOMIC-1', orderId: 'ORD-1', buyerUsername: 'buyer', sellerUsername: 'seller',
    reason: 'damaged', description: 'damaged parcel', amountPi: 12, status: 'open' as const,
    evidenceFiles: [], comments: [], createdAt: '2026-12-10T12:00:00.000Z', updatedAt: '2026-12-10T12:00:00.000Z'
  };
  const audit = {
    id: 'AUD-ATOMIC-1', orderId: 'ORD-1', actor: 'buyer', actorRole: 'buyer',
    action: 'DISPUTE_CREATED', details: 'dispute created', ipAddress: 'server',
    deviceInfo: 'test', timestamp: '2026-12-10T12:00:00.000Z'
  };

  {
    const mock = makeSql([{ data: dispute }]);
    const saved = await new NeonPstpWorkflowRepository(mock.sql).createDisputeWithAudit(dispute, audit);
    assert.deepEqual(saved, dispute);
    assert.equal(mock.calls.length, 1, 'dispute and audit must use one SQL statement');
    assert.match(mock.calls[0].query, /WITH inserted_dispute AS/);
    assert.match(mock.calls[0].query, /INSERT INTO pstp_disputes/);
    assert.match(mock.calls[0].query, /INSERT INTO pstp_audit_logs/);
    assert.match(mock.calls[0].query, /FROM inserted_dispute/);
    assert.ok(mock.calls[0].values.includes('DSP-ATOMIC-1'));
    assert.ok(mock.calls[0].values.includes('AUD-ATOMIC-1'));
  }

  {
    const mock = makeSql([{ data: dispute }]);
    const response = { success: true, dispute };
    const saved = await new NeonPstpWorkflowRepository(mock.sql).createDisputeWithAuditAndIdempotency(
      dispute,
      audit,
      {
        key: 'buyer:dispute:key-1',
        operationFingerprint: 'pstp-dispute-create:v1',
        requestHash: 'sha256-request',
        leaseToken: 'lease-current'
      },
      response
    );
    assert.deepEqual(saved, dispute);
    assert.equal(mock.calls.length, 1, 'idempotency resolution, dispute, and audit must share one SQL statement');
    assert.match(mock.calls[0].query, /UPDATE pstp_idempotency_records/);
    assert.match(mock.calls[0].query, /INSERT INTO pstp_disputes/);
    assert.match(mock.calls[0].query, /INSERT INTO pstp_audit_logs/);
    assert.match(mock.calls[0].query, /FROM resolved_idempotency/);
    assert.ok(mock.calls[0].values.includes('buyer:dispute:key-1'));
    assert.ok(mock.calls[0].values.includes('sha256-request'));
    assert.ok(mock.calls[0].values.includes('lease-current'));
    assert.match(mock.calls[0].query, /lease_expires_at > now\(\)/);
  }

  {
    const mock = makeSql([]);
    await assert.rejects(
      () => new NeonPstpWorkflowRepository(mock.sql).createDisputeWithAuditAndIdempotency(
        dispute,
        audit,
        { key: 'buyer:dispute:key-2', operationFingerprint: 'pstp-dispute-create:v1', requestHash: 'sha256-request', leaseToken: 'lease-current' },
        { success: true, dispute }
      ),
      /PSTP_IDEMPOTENCY_RESERVATION_NOT_FINALIZED/
    );
    assert.equal(mock.calls.length, 1);
  }

  {
    const comment = {
      id: 'C-ATOMIC-1', sender: 'seller', role: 'seller' as const,
      text: 'I have responded', timestamp: '2026-12-10T12:05:00.000Z'
    };
    const commentAudit = { ...audit, id: 'AUD-COMMENT-1', action: 'DISPUTE_COMMENT_ADDED' };
    const updated = { ...dispute, status: 'seller_responded' as const, comments: [comment] };
    const mock = makeSql([{ data: updated }]);
    const saved = await new NeonPstpWorkflowRepository(mock.sql).addCommentWithAudit('DSP-ATOMIC-1', comment, commentAudit);
    assert.deepEqual(saved, updated);
    assert.equal(mock.calls.length, 1, 'comment, status and audit must use one SQL statement');
    assert.match(mock.calls[0].query, /WITH updated_dispute AS/);
    assert.match(mock.calls[0].query, /UPDATE pstp_disputes/);
    assert.match(mock.calls[0].query, /INSERT INTO pstp_audit_logs/);
    assert.match(mock.calls[0].query, /FROM updated_dispute/);
  }

  {
    const mock = makeSql([]);
    const saved = await new NeonPstpWorkflowRepository(mock.sql).addCommentWithAudit(
      ' ', { id: 'C', sender: 'buyer', role: 'buyer', text: 'x', timestamp: '2026-12-10T12:00:00.000Z' }, audit
    );
    assert.equal(saved, null);
    assert.equal(mock.calls.length, 0);
  }

  console.log('Neon PSTP atomic workflow suite: all assertions passed');
}

run().catch((error) => {
  console.error(error);
  process.exitCode = 1;
});
