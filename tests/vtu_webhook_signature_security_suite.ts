import crypto from 'crypto';
import { VtuNgAdapter } from '../src/server/integrations/vtuNgAdapter';

const ok = (value: boolean, name: string) => {
  if (!value) throw new Error('FAILED: ' + name);
  console.log('[PASS] ' + name);
};

async function run() {
  const previousPin = process.env.VTU_USER_PIN;
  const adapter = new VtuNgAdapter();
  const payload = JSON.stringify({ request_id: 'vtu-test-001', status: 'SUCCESS' });

  delete process.env.VTU_USER_PIN;
  adapter.refreshConfig();
  ok(!adapter.verifyWebhookSignature(payload), 'webhook is rejected when VTU_USER_PIN is missing');
  ok(!adapter.verifyWebhookSignature(payload, 'a'.repeat(64)), 'unsigned configuration rejects a supplied digest');

  process.env.VTU_USER_PIN = 'test-only-webhook-secret';
  adapter.refreshConfig();
  const signature = crypto.createHmac('sha256', process.env.VTU_USER_PIN).update(payload).digest('hex');
  ok(adapter.verifyWebhookSignature(payload, signature), 'valid HMAC signature is accepted');
  ok(!adapter.verifyWebhookSignature(payload, signature.slice(1)), 'truncated HMAC signature is rejected');
  ok(!adapter.verifyWebhookSignature(payload + ' ', signature), 'signature for altered payload is rejected');
  ok(!adapter.verifyWebhookSignature(payload), 'missing signature header is rejected');

  if (previousPin === undefined) delete process.env.VTU_USER_PIN;
  else process.env.VTU_USER_PIN = previousPin;
  adapter.refreshConfig();
}

run().catch((error) => {
  console.error(error);
  process.exitCode = 1;
});
