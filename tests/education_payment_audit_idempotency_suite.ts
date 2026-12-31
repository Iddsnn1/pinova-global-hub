import { AuditService } from '../src/server/services/AuditService';
import { PstpAuditRepository } from '../src/server/db/repositories/PstpAuditRepository';

const assert = (condition: boolean, label: string) => {
  if (!condition) throw new Error('FAILED: ' + label);
  console.log('[PASS] ' + label);
};

async function run() {
  const persisted = new Map<string, any>();
  const fakeSql = async (strings: TemplateStringsArray, ...values: any[]) => {
    const statement = strings.join(' ');
    if (statement.includes('INSERT INTO public.pstp_audit_logs')) {
      const id = String(values[0]);
      const eventId = String(values[1]);
      if ([...persisted.values()].some((row) => row.id === id || row.event_id === eventId)) return [];
      const row = {
        id,
        event_id: String(values[1]),
        order_id: values[2],
        payment_id: values[3],
        actor: values[4],
        actor_role: values[6],
        action: values[7],
        details: values[12],
        ip_address: values[13],
        device_info: values[14],
        event_timestamp: values[15]
      };
      persisted.set(id, row);
      return [{ id }];
    }
    if (statement.includes('SELECT * FROM public.pstp_audit_logs') && statement.includes('WHERE id')) {
      const row = [...persisted.values()].find((item) => item.id === String(values[0]) || item.event_id === String(values[1]));
      return row ? [row] : [];
    }
    throw new Error('Unexpected SQL in audit idempotency test');
  };

  const repository = new PstpAuditRepository(() => fakeSql, () => true);
  const audit = new AuditService(repository);
  const params = {
    orderId: 'invoice-edu-1',
    paymentId: 'pi-payment-immutable-1',
    actor: 'pioneer-one',
    actorRole: 'payer',
    action: 'EDUCATION_FEE_PAID',
    details: 'Settled education invoice'
  };

  const first = await audit.recordPstpAudit(params);
  const retry = await audit.recordPstpAudit({ ...params, details: 'Retry after client timeout' });
  assert(first.id === retry.id, 'retry resolves to the original stable education payment audit ID');
  assert(persisted.size === 1, 'duplicate payment retry persists exactly one audit row');

  await audit.recordPstpAudit({ ...params, paymentId: 'pi-payment-immutable-2' });
  assert(persisted.size === 2, 'different Pi payment references receive distinct audit rows');

  await audit.recordPstpAudit({ ...params, action: 'EDUCATION_PAYMENT_REFUNDED' });
  assert(persisted.size === 3, 'other audit actions retain independent event identities');

  console.log('Education payment audit retry idempotency suite: GREEN');
}

run().catch((error) => {
  console.error(error);
  process.exit(1);
});
