import assert from 'node:assert/strict';
import { NeonIdempotencyRepository } from '../src/server/db/repositories/NeonIdempotencyRepository';

function makeSql(responses: unknown[][]) {
  const calls: Array<{ query: string; values: unknown[] }> = [];
  const sql = async (parts: TemplateStringsArray, ...values: unknown[]) => {
    calls.push({ query: parts.join('?'), values });
    return (responses.shift() ?? []) as any;
  };
  return { sql: sql as any, calls };
}

async function run() {
  {
    const mock = makeSql([[{ status: 'PENDING' }]]);
    const result = await new NeonIdempotencyRepository(mock.sql).reserve(
      'buyer:dispute:key-1', 'pstp-dispute-create:v1', 'sha256-request'
    );
    assert.equal(result.status, 'RESERVED');
    assert.ok(result.leaseToken);
    assert.match(mock.calls[0].query, /lease_expires_at <= now\(\)/);
    assert.equal(mock.calls.length, 1);
    assert.match(mock.calls[0].query, /ON CONFLICT \(idempotency_key\) DO UPDATE/);
    assert.match(mock.calls[0].query, /expires_at <= now\(\)/);
  }

  {
    const mock = makeSql([[], [{
      operation_fingerprint: 'pstp-dispute-create:v1',
      request_hash: 'sha256-request',
      status: 'RESOLVED',
      lease_token: 'lease-old',
      response: { success: true, dispute: { id: 'DSP-1' } }
    }]]);
    const result = await new NeonIdempotencyRepository(mock.sql).reserve(
      'buyer:dispute:key-1', 'pstp-dispute-create:v1', 'sha256-request'
    );
    assert.equal(result.status, 'RESOLVED');
    assert.deepEqual(result.cachedResult, { success: true, dispute: { id: 'DSP-1' } });
    assert.equal(mock.calls.length, 2);
  }

  {
    const mock = makeSql([[], [{
      operation_fingerprint: 'pstp-dispute-create:v1',
      request_hash: 'different-hash',
      status: 'PENDING',
      lease_token: 'lease-old',
      response: null
    }]]);
    const result = await new NeonIdempotencyRepository(mock.sql).reserve(
      'buyer:dispute:key-1', 'pstp-dispute-create:v1', 'sha256-request'
    );
    assert.equal(result.status, 'CONFLICT');
  }

  {
    const mock = makeSql([[], [{
      operation_fingerprint: 'pstp-dispute-create:v1',
      request_hash: 'sha256-request',
      status: 'PENDING',
      response: null
    }]]);
    const result = await new NeonIdempotencyRepository(mock.sql).reserve(
      'buyer:dispute:key-1', 'pstp-dispute-create:v1', 'sha256-request'
    );
    assert.equal(result.status, 'IN_PROGRESS');
  }

  {
    const mock = makeSql([[{ idempotency_key: 'buyer:dispute:key-1' }]]);
    await new NeonIdempotencyRepository(mock.sql).resolve('buyer:dispute:key-1', 'lease-current', { success: true });
    assert.match(mock.calls[0].query, /status = 'RESOLVED'/);
    assert.match(mock.calls[0].query, /status = 'PENDING'/);
    assert.ok(mock.calls[0].values.includes('lease-current'));
  }

  {
    const mock = makeSql([[]]);
    await new NeonIdempotencyRepository(mock.sql).release('buyer:dispute:key-1', 'lease-current');
    assert.match(mock.calls[0].query, /DELETE FROM pstp_idempotency_records/);
    assert.match(mock.calls[0].query, /status = 'PENDING'/);
  }

  console.log('Neon PSTP idempotency suite: all assertions passed');
}

run().catch((error) => {
  console.error(error);
  process.exitCode = 1;
});
