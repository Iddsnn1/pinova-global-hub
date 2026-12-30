import { matchesSharedSecret } from '../src/server/security/sharedSecret';

const ok = (value: boolean, name: string) => {
  if (!value) throw new Error('FAILED: ' + name);
  console.log('[PASS] ' + name);
};

ok(matchesSharedSecret('dhl-test-secret-123', 'dhl-test-secret-123'), 'accepts an exact configured secret');
ok(!matchesSharedSecret('dhl-test-secret-124', 'dhl-test-secret-123'), 'rejects a same-length incorrect secret');
ok(!matchesSharedSecret('short', 'a-longer-configured-secret'), 'rejects a different-length secret');
ok(!matchesSharedSecret('', 'configured-secret'), 'rejects a missing supplied secret');
ok(!matchesSharedSecret('supplied-secret', ''), 'rejects a missing configured secret');
ok(matchesSharedSecret('秘密-🔐', '秘密-🔐'), 'compares UTF-8 secrets correctly');
