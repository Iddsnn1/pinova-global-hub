import assert from 'node:assert/strict';
import { SecurityEventRepository } from '../src/server/db/repositories/SecurityEventRepository';

async function run() {
  const persisted: any[] = [];
  const sqlProvider = () => async (parts: TemplateStringsArray, ...values: any[]) => {
    const query = parts.join('?').replace(/\\s+/g, ' ').trim();
    if (query.startsWith('INSERT INTO public.security_events')) {
      const keys = ['id','event_type','severity','username','actor_id','correlation_id','resource_type','resource_id','ip','device','location','details','metadata','resolved','created_at','updated_at'];
      const row = Object.fromEntries(keys.map((key, index) => [key, values[index]]));
      persisted.push(row);
      return [{ id: row.id }];
    }
    if (query.startsWith('SELECT * FROM public.security_events WHERE id')) {
      return persisted.filter((row) => row.id === values[0]);
    }
    if (query.startsWith('SELECT * FROM public.security_events ORDER BY')) {
      return [...persisted].sort((a,b) => String(b.created_at).localeCompare(String(a.created_at)));
    }
    throw new Error(`Unexpected SQL in security event test: ${query}`);
  };

  const first = new SecurityEventRepository(sqlProvider, () => true);
  const created = await first.recordEvent({
    eventType: 'suspicious_login',
    severity: 'high',
    username: 'verified-user',
    actorId: 'user-123',
    ip: '203.0.113.10',
    device: 'Pi Browser',
    details: 'Unusual login attempt',
    metadata: { source: 'unit-test' }
  });

  assert.equal(persisted.length, 1, 'event is written to durable provider');
  assert.equal(created.username, 'verified-user');
  assert.equal(created.resolved, false);

  const secondInstance = new SecurityEventRepository(sqlProvider, () => true);
  const all = await secondInstance.getAll();
  assert.equal(all.length, 1, 'a new repository instance reads the persisted event');
  assert.equal(all[0].eventType, 'suspicious_login');
  assert.equal(all[0].metadata?.source, 'unit-test');
  assert.equal((await secondInstance.findById(created.id))?.id, created.id);

  await assert.rejects(
    () => first.recordEvent({ eventType: 'made_up_event', severity: 'high', ip: 'x', device: 'y', details: 'bad' }),
    /INVALID_SECURITY_EVENT_TYPE/
  );
  await assert.rejects(
    () => first.recordEvent({ eventType: 'auth_failure', severity: 'impossible' as any, ip: 'x', device: 'y', details: 'bad' }),
    /INVALID_SECURITY_EVENT_SEVERITY/
  );
  await assert.rejects(() => new SecurityEventRepository(sqlProvider, () => false).getAll(), /SECURITY_EVENT_STORAGE_UNAVAILABLE/);

  console.log('Security event repository suite passed.');
}

run().catch((error) => {
  console.error(error);
  process.exitCode = 1;
});
