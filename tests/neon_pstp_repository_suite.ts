import assert from 'node:assert/strict';
import { NeonPstpAuditRepository } from '../src/server/db/repositories/NeonPstpAuditRepository';
import { NeonPstpDisputeRepository } from '../src/server/db/repositories/NeonPstpDisputeRepository';

function makeSql(responses: unknown[]) {
  const calls: Array<{ query: string; values: unknown[] }> = [];
  const sql = async (parts: TemplateStringsArray, ...values: unknown[]) => {
    calls.push({ query: parts.join('?'), values });
    return (responses.shift() ?? []) as any;
  };
  return { sql: sql as any, calls };
}

async function run() {
  {
    const mock = makeSql([[{ disputes: 'pstp_disputes' }]]);
    await new NeonPstpDisputeRepository(mock.sql).assertSchemaReady();
    assert.match(mock.calls[0].query, /to_regclass/);
  }
  {
    const mock = makeSql([[{ disputes: null }]]);
    await assert.rejects(new NeonPstpDisputeRepository(mock.sql).assertSchemaReady(), /PSTP_DISPUTE_NEON_SCHEMA_NOT_READY/);
  }
  {
    const dispute = {
      id: 'DSP-1', orderId: 'ORD-1', buyerUsername: 'buyer', sellerUsername: 'seller',
      reason: 'damaged', description: 'package damaged', amountPi: 10, status: 'open' as const,
      evidenceFiles: [], comments: [], createdAt: '2026-12-10T10:00:00.000Z', updatedAt: '2026-12-10T10:00:00.000Z'
    };
    const mock = makeSql([[{ data: dispute }]]);
    const saved = await new NeonPstpDisputeRepository(mock.sql).createDispute(dispute);
    assert.deepEqual(saved, dispute);
    assert.ok(mock.calls[0].query.includes('INSERT INTO pstp_disputes'));
    assert.ok(mock.calls[0].values.includes('ORD-1'));
  }
  {
    const comment = { id: 'C-1', sender: 'seller', role: 'seller' as const, text: 'responded', timestamp: '2026-12-10T11:00:00.000Z' };
    const mock = makeSql([[{ data: { id: 'DSP-1', comments: [comment], status: 'seller_responded' } }]]);
    const updated = await new NeonPstpDisputeRepository(mock.sql).addComment('DSP-1', comment);
    assert.equal(updated?.status, 'seller_responded');
    assert.match(mock.calls[0].query, /jsonb_set/);
    assert.match(mock.calls[0].query, /UPDATE pstp_disputes/);
  }
  {
    const mock = makeSql([[{ audit: 'pstp_audit_logs' }]]);
    await new NeonPstpAuditRepository(mock.sql).assertSchemaReady();
    assert.match(mock.calls[0].query, /to_regclass/);
  }
  {
    const entry = {
      id: 'EVT-1', actor: 'admin', actorRole: 'PLATFORM_ADMIN', action: 'DISPUTE_FILED',
      details: 'filed', ipAddress: '127.0.0.1', deviceInfo: 'test',
      timestamp: '2026-12-10T10:00:00.000Z'
    };
    const mock = makeSql([[{ data: entry }]]);
    const saved = await new NeonPstpAuditRepository(mock.sql).appendLog(entry);
    assert.deepEqual(saved, entry);
    assert.ok(mock.calls[0].query.includes('INSERT INTO pstp_audit_logs'));
    assert.ok(!/UPDATE|DELETE/i.test(mock.calls[0].query));
  }
  {
    const mock = makeSql([[{ data: 'not-json' }]]);
    await assert.rejects(new NeonPstpAuditRepository(mock.sql).appendLog({
      id: 'EVT-2', actor: 'system', actorRole: 'system', action: 'TEST', details: 'test',
      ipAddress: 'server', deviceInfo: 'test', timestamp: '2026-12-10T10:00:00.000Z'
    }), /PSTP_AUDIT_NEON_ROW_INVALID/);
  }
  console.log('Neon PSTP repository suite: all assertions passed');
}

run().catch((error) => {
  console.error(error);
  process.exitCode = 1;
});
