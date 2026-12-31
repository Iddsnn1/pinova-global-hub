/**
 * PiNova Global Hub — Audit V2 P0/P1 Remediation Test Suite
 * Comprehensive verification of all security and education remediations.
 */

import os from 'os';
import path from 'path';
import fs from 'fs';
import { StorageEngine } from '../src/server/db/StorageEngine';
process.env.PINOVA_DATA_DIR = path.join(os.tmpdir(), `pinova_audit_test_${Date.now()}`);

import crypto from 'crypto';
import { AuthorizationService } from '../src/server/auth/AuthorizationService';
import { createRateLimiter } from '../src/server/auth/rateLimit';
import { EducationRepository } from '../src/server/db/repositories/EducationRepository';
import { EducationClassificationEngine } from '../src/server/services/EducationClassificationEngine';
import { StudentVerificationService } from '../src/server/services/StudentVerificationService';
import { SecurityEventRepository, ALLOWED_SECURITY_EVENT_TYPES } from '../src/server/db/repositories/SecurityEventRepository';
import { PstpDisputeRepository } from '../src/server/db/repositories/PstpDisputeRepository';
import { PstpAuditRepository } from '../src/server/db/repositories/PstpAuditRepository';
import { AuditService } from '../src/server/services/AuditService';
import { getAuthorizedDisputeOrderContext } from '../src/server/security/pstpDisputeAccess';

let passedTests = 0;
let failedTests = 0;

function assert(condition: boolean, testName: string, errorDetail?: string) {
  if (condition) {
    console.log(`  [PASS] ${testName}`);
    passedTests++;
  } else {
    console.error(`  [FAIL] ${testName} ${errorDetail ? `— ${errorDetail}` : ''}`);
    failedTests++;
  }
}

async function runTestSuite() {
  console.log('================================================================');
  console.log('PINOVA GLOBAL HUB — AUDIT V2 REMEDIATION TEST SUITE');
  console.log('================================================================\n');

  // --- 0. STORAGE ENGINE ATOMIC ROLLBACK CONTRACT ---
  console.log('--- SECTION 0: STORAGE ENGINE ATOMIC ROLLBACK ---');
  const rollbackStore = new StorageEngine<{ id: string; value: string }>(
    'storage-rollback-contract',
    'id',
    [{ id: 'existing', value: 'before' }]
  );
  const originalRenameSync = fs.renameSync;
  (fs as any).renameSync = () => { throw new Error('simulated disk rename failure'); };
  try {
    assert(!rollbackStore.set('existing', { id: 'existing', value: 'after' }) &&
      rollbackStore.get('existing')?.value === 'before',
      'Scenario 0.1: Failed update restores the previous cached record');
    assert(!rollbackStore.set('new-record', { id: 'new-record', value: 'new' }) &&
      rollbackStore.get('new-record') === null,
      'Scenario 0.2: Failed insert removes the unpersisted cached record');
    assert(!rollbackStore.setMany([
      ['batch-one', { id: 'batch-one', value: 'one' }],
      ['batch-two', { id: 'batch-two', value: 'two' }]
    ]) && rollbackStore.get('batch-one') === null && rollbackStore.get('batch-two') === null,
    'Scenario 0.3: Failed multi-record write rolls back the entire batch');
    assert(!rollbackStore.unshift({ id: 'front-record', value: 'front' }) &&
      rollbackStore.get('front-record') === null && rollbackStore.get('existing')?.value === 'before',
      'Scenario 0.4: Failed prepend restores the prior collection');
    assert(!rollbackStore.delete('existing') && rollbackStore.get('existing')?.value === 'before',
      'Scenario 0.5: Failed delete restores the removed cached record');
  } finally {
    (fs as any).renameSync = originalRenameSync;
  }


  // --- 1. AUTHENTICATION & SERVER-SIDE AUTHORIZATION ---
  console.log('--- SECTION 1: SERVER-SIDE AUTHORIZATION & SESSION AUDIT ---');

  process.env.SESSION_SECRET = process.env.SESSION_SECRET || 'test-only-session-secret-32-characters-min';
  const identities = new Map<string, any>();
  const sessions = new Map<string, { userId: string; expiresAt: number }>();
  const fakeNeonRepository = {
    async findUserByUsername(username: string) {
      return identities.get(username.trim().replace(/^@/, '').toLowerCase()) || null;
    },
    async findActiveSession(token: string) {
      const session = sessions.get(token);
      if (!session || session.expiresAt <= Date.now()) return null;
      const user = [...identities.values()].find((candidate) => candidate.id === session.userId);
      return user ? { user: { ...user }, expiresAt: session.expiresAt } : null;
    },
    async createSession(token: string, userId: string, expiresAt: number) {
      sessions.set(token, { userId, expiresAt });
    },
    async revokeSession(token: string) {
      sessions.delete(token);
    },
    async setAuthoritativeRoles(userId: string, roles: any[]) {
      const user = [...identities.values()].find((candidate) => candidate.id === userId);
      if (!user) return null;
      user.roles = [...roles];
      return { ...user };
    },
    async upsertVerifiedPiIdentity({ username, piUid }: { username: string; piUid: string }) {
      const key = username.trim().replace(/^@/, '').toLowerCase();
      const existing = identities.get(key);
      const user = existing || {
        id: `test-${key}`, username, piUid, roles: ['PIONEER'], status: 'ACTIVE',
        createdAt: new Date().toISOString(), updatedAt: new Date().toISOString()
      };
      if (existing && existing.piUid !== piUid) throw new Error('AUTH_PI_UID_MISMATCH');
      identities.set(key, user);
      return { ...user };
    }
  };
  identities.set('pioneer_alice', {
    id: 'test-alice', username: 'pioneer_alice', piUid: 'pi-uid-alice-123',
    roles: ['PIONEER', 'STUDENT'], status: 'ACTIVE',
    createdAt: new Date().toISOString(), updatedAt: new Date().toISOString()
  });
  identities.set('admin_bob', {
    id: 'test-bob', username: 'admin_bob', piUid: 'pi-uid-bob-admin',
    roles: ['PIONEER'], status: 'ACTIVE',
    createdAt: new Date().toISOString(), updatedAt: new Date().toISOString()
  });
  const authService = new AuthorizationService(fakeNeonRepository as any);

  // 1.1 Session Creation & Identity Binding
  const pioneerSession = await authService.createSession({
    username: 'pioneer_alice',
    uid: 'pi-uid-alice-123',
    roles: ['PLATFORM_ADMIN']
  });
  assert(Boolean(pioneerSession.token), 'Scenario 1.1: Auth service issues a signed durable-session token');
  assert(pioneerSession.user.username === 'pioneer_alice', 'Scenario 1.2: Authenticated user profile bound to Neon identity');
  assert(pioneerSession.user.roles.includes('PIONEER'), 'Scenario 1.3: Roles are read from authoritative identity');

  // 1.2 Role Checking
  const isAliceAdmin = authService.hasRole(pioneerSession.user, 'PLATFORM_ADMIN');
  assert(!isAliceAdmin, 'Scenario 1.4: Regular Pioneer lacks PLATFORM_ADMIN role');
  const isAliceStudent = authService.hasRole(pioneerSession.user, 'STUDENT');
  assert(isAliceStudent, 'Scenario 1.5: Existing authoritative STUDENT role is retained');

  // 1.3 Server-authorized admin role assignment
  const adminSession = await authService.createSession({
    username: 'admin_bob',
    uid: 'pi-uid-bob-admin',
    roles: ['PLATFORM_ADMIN'],
    isAuthorizedAdmin: true
  });
  assert(authService.hasRole(adminSession.user, 'PLATFORM_ADMIN'), 'Scenario 1.6: Explicit server-authorized admin receives PLATFORM_ADMIN role');
  assert(authService.hasPermission(adminSession.user, 'pstp:dispute:resolve'), 'Scenario 1.7: Platform admin possesses dispute resolution permission');

  // 1.4 Token cannot elevate roles beyond the authoritative identity
  const tokenUser = await authService.authenticateToken(pioneerSession.token);
  assert(tokenUser !== null && !tokenUser.roles.includes('PLATFORM_ADMIN'), 'Scenario 1.9: Signed token roles cannot elevate privileges');

  // 1.5 Logout waits for durable revocation
  await authService.invalidateSession(pioneerSession.token);
  const invalidatedUser = await authService.authenticateToken(pioneerSession.token);
  assert(invalidatedUser === null, 'Scenario 1.10: Revoked session rejected on subsequent authentication');

  // 1.6 Education API BOLA/BFLA source-level regression guards
  // These guards ensure the fail-closed authorization contracts remain present in server.ts.
  const serverSource = await import('fs/promises').then((fs) => fs.readFile(path.join(process.cwd(), 'server.ts'), 'utf8'));
  const authTypeSource = await import('fs/promises').then((fs) => fs.readFile(path.join(process.cwd(), 'src/server/auth/types.ts'), 'utf8'));
  const authorizationServiceSource = await import('fs/promises').then((fs) => fs.readFile(path.join(process.cwd(), 'src/server/auth/AuthorizationService.ts'), 'utf8'));
  const auditRepositorySource = await import('fs/promises').then((fs) => fs.readFile(path.join(process.cwd(), 'src/server/db/repositories/PstpAuditRepository.ts'), 'utf8'));
  const auditSchemaSource = await import('fs/promises').then((fs) => fs.readFile(path.join(process.cwd(), 'scripts/neon-pstp-audit-schema.sql'), 'utf8'));
  assert(serverSource.includes("const adminSecret = String(process.env.ADMIN_API_KEY || '').trim();"), 'Scenario 1.10a: Admin machine authentication uses ADMIN_API_KEY only');
  assert(!serverSource.includes('process.env.ADMIN_API_KEY || process.env.PI_API_KEY || process.env.PI_SERVER_KEY'), 'Scenario 1.10b: Pi platform credentials cannot fall back into server admin authentication');
  assert(serverSource.includes("const piApiKey = (process.env.PI_API_KEY || process.env.PI_SERVER_KEY || '').trim();"), 'Scenario 1.10c: Pi platform credentials remain available for Pi payment verification only');
  assert(authorizationServiceSource.includes("const machineSecret = String(process.env.ADMIN_API_KEY || '').trim();"), 'Scenario 1.10d: AuthorizationService machine authentication uses ADMIN_API_KEY only');
  assert(authTypeSource.includes('institutionId?: string'), 'Scenario 1.11: Authenticated user carries institution binding');
  assert(serverSource.includes('DOCUMENT_SCOPE_UNAVAILABLE'), 'Scenario 1.12: Institution document access fails closed when scoped listing is unavailable');
  assert(serverSource.includes("to_regclass('public.user_identities')") && serverSource.includes("res.status(503)") && serverSource.includes('durablePersistence: false'), 'Scenario 1.12a: Health endpoint fails closed when Neon durable auth persistence is unavailable');
  assert(serverSource.includes('INSTITUTION_ADMIN') && serverSource.includes('req.user.institutionId !== admission.institutionId') && serverSource.includes('DOCUMENT_SCOPE_UNAVAILABLE'), 'Scenario 1.13: Institution admin document access is institution-scoped and fails closed');
  assert(serverSource.includes('INSTITUTION_ADMIN') && serverSource.includes('Institution administrators cannot upload academic documents on behalf of applicants.'), 'Scenario 1.14: Institution admin cannot impersonate applicant document uploads');
  assert(serverSource.includes('req.user?.institutionId !== requestedInstitution'), 'Scenario 1.15: Institution invoice access rejects cross-institution requests');
  assert(serverSource.includes('requestedGuardianId') && serverSource.includes('scopedChildren'), 'Scenario 1.16: Guardian children endpoint enforces caller ownership/institution scope');
  assert(serverSource.includes('req.user.institutionId === admission.institutionId') && serverSource.includes('/api/education/admissions/:id/offer/accept'), 'Scenario 1.17: Admission offer acceptance enforces institution scope');
  assert(serverSource.includes('req.user.institutionId !== admissionForAuthorization.institutionId') && serverSource.includes('/api/education/admissions/:id/status'), 'Scenario 1.18: Admission status mutation enforces institution scope');
  assert(serverSource.includes("String(req.authenticatedUser?.username || '').trim()"), 'Scenario 1.19: PSTP dispute comments derive sender only from authenticated session');
  assert(serverSource.includes("requirePermission('pstp.dispute.resolve')"), 'Scenario 1.23: PSTP dispute resolution requires the explicit resolve permission');
  assert(serverSource.includes('getAuthorizedDisputeOrderContext(order, buyerUsername, sellerId)'), 'Scenario 1.24: PSTP dispute creation validates authenticated buyer, paid order, and seller ownership');
  assert(!serverSource.includes("req.user?.username || req.body.buyerUsername || 'Pioneer_User'"), 'Scenario 1.25: PSTP dispute creation cannot fall back to a fabricated buyer identity');
  assert(serverSource.includes("reservation.status === 'CONFLICT'") && serverSource.includes("reservation.status === 'IN_PROGRESS'"), 'Scenario 1.26: PSTP dispute creation rejects idempotency conflicts and in-progress duplicates');
  assert(serverSource.includes("crypto.createHash('sha256').update(JSON.stringify({"), 'Scenario 1.27: PSTP dispute idempotency keys are bound to a canonical request fingerprint');
  assert(serverSource.includes("String(req.authenticatedUser?.username || '').trim()"), 'Scenario 1.24: PSTP dispute resolver identity is derived from the authenticated session');
  assert(!serverSource.includes("req.user?.username || 'Platform_Admin'"), 'Scenario 1.25: PSTP dispute resolution cannot fall back to a fabricated admin identity');
  assert(serverSource.includes('A valid authenticated session is required to comment on a dispute.'), 'Scenario 1.20: PSTP dispute comments reject unauthenticated callers');
  assert(!serverSource.includes("req.user?.username || req.body.sender || 'User'"), 'Scenario 1.21: PSTP dispute comments cannot trust client-supplied sender identity');
  assert(serverSource.includes("r === 'COMPLIANCE_ADMIN'") && serverSource.includes("normalizeSellerUsername(dispute.buyerUsername) === callerUsername") && serverSource.includes("normalizeSellerUsername(dispute.sellerUsername) === callerUsername"), 'Scenario 1.22: PSTP dispute comment authorization includes compliance admins and normalized party matching');
  assert(serverSource.includes("Administrative privileges are required to post PSTP audit events.") && serverSource.includes("if (!auth.authorized)"), 'Scenario 1.26: PSTP audit-log ingestion rejects authenticated non-admin users');
  assert(serverSource.includes("ipAddress: cleanAuditText(req.ip, 128) || 'server'") && serverSource.includes("deviceInfo: cleanAuditText(req.headers['user-agent'], 256)"), 'Scenario 1.26a: PSTP audit provenance is derived from server-observed request metadata');
  assert(serverSource.includes("cleanAuditText(req.body?.details, 2000)") && serverSource.includes("cleanAuditText(req.body?.action, 96)"), 'Scenario 1.26b: PSTP audit action/details are bounded and control-character sanitized');
  assert(!serverSource.includes("const { orderId, paymentId, action, details, ipAddress, deviceInfo } = req.body;"), 'Scenario 1.26c: PSTP audit ingestion does not trust client-supplied IP/device provenance');
  assert(auditRepositorySource.includes("from '../NeonDatabase'") && !auditRepositorySource.includes("from '../StorageEngine'"), 'Scenario 1.29: PSTP audit repository uses Neon rather than ephemeral local files');
  assert(auditSchemaSource.includes('BEFORE UPDATE OR DELETE') && auditSchemaSource.includes('BEFORE TRUNCATE') && auditSchemaSource.includes('reject_pstp_audit_mutation'), 'Scenario 1.30: PSTP audit schema installs append-only triggers that reject update, delete, and truncate operations');
  assert(!auditRepositorySource.includes('CREATE TABLE') && !auditRepositorySource.includes('CREATE TRIGGER') && auditRepositorySource.includes('Apply scripts/neon-pstp-audit-schema.sql'), 'Scenario 1.30a: Runtime audit repository never creates or mutates database schema');
  assert(serverSource.includes("if (!isAdmin) {") && serverSource.includes("A verified user identity is required to view disputes."), 'Scenario 1.27: PSTP dispute lists are party-scoped in every environment');
  assert(serverSource.includes("if (!isAdmin && !isParty)"), 'Scenario 1.28: Individual PSTP disputes are party/admin-only in every environment');

  // --- 2. PSTP DISPUTE RESOLUTION & SECURITY ---
  console.log('\n--- SECTION 2: PSTP DISPUTE SECURITY & STATE MACHINE AUDIT ---');

  const fakeDisputeRows: any[] = [];
  const fakeDisputeSql = async (parts: TemplateStringsArray, ...values: any[]) => {
    const query = parts.join(' ? ').replace(/\\s+/g, ' ').trim();
    if (query.startsWith('INSERT INTO public.pstp_disputes')) {
      const row = {
        id: values[0], order_id: values[1], buyer_username: values[2], seller_username: values[3],
        reason: values[4], description: values[5], amount_pi: values[6], status: values[7],
        evidence_files: JSON.parse(values[8]), comments: JSON.parse(values[9]),
        created_at: values[10], updated_at: values[11], admin_resolution: null
      };
      fakeDisputeRows.push(row);
      return [row];
    }
    if (query.startsWith('UPDATE public.pstp_disputes') && query.includes('jsonb_build_array')) {
      const row = fakeDisputeRows.find((item) => item.id === values[3]);
      if (!row || ['refund_approved_pending','resolved_refunded','resolved_rejected','closed'].includes(row.status)) return [];
      row.comments.push(JSON.parse(values[0]));
      if (values[1] === 'seller' && row.status === 'open') row.status = 'seller_responded';
      row.updated_at = values[2];
      return [row];
    }
    if (query.startsWith('UPDATE public.pstp_disputes')) {
      const row = fakeDisputeRows.find((item) => item.id === values[3]);
      if (!row || ['refund_approved_pending','resolved_refunded','resolved_rejected','closed'].includes(row.status)) return [];
      const resolution = JSON.parse(values[0]);
      const amount = Number(row.amount_pi);
      const refund = Number(values[4]);
      const valid = resolution.decision === 'full_refund' ? refund === amount
        : resolution.decision === 'partial_refund' ? refund > 0 && refund < amount
        : ['release_seller','dismiss'].includes(resolution.decision) && refund === 0;
      if (!valid) return [];
      row.admin_resolution = resolution;
      row.status = ['full_refund','partial_refund'].includes(resolution.decision) ? 'refund_approved_pending' : 'resolved_rejected';
      row.updated_at = values[2];
      return [row];
    }
    if (query.includes('WHERE id =') && query.startsWith('SELECT')) return fakeDisputeRows.filter(row => row.id === values[0]);
    if (query.includes('WHERE order_id =')) return fakeDisputeRows.filter(row => row.order_id === values[0]);
    if (query.startsWith('SELECT COUNT(*)')) return [{ total: fakeDisputeRows.length }];
    if (query.startsWith('SELECT * FROM public.pstp_disputes')) return [...fakeDisputeRows];
    return [];
  };
  const pstpDisputeRepo = new PstpDisputeRepository(() => fakeDisputeSql as any, () => true);
  const disabledDisputeRepo = new PstpDisputeRepository(() => fakeDisputeSql as any, () => false);
  let failedClosed = false;
  try { await disabledDisputeRepo.getAll(); } catch (error: any) { failedClosed = error?.message === 'PSTP_DISPUTE_STORAGE_UNAVAILABLE'; }
  assert(failedClosed, 'Scenario 2.0f: Missing Neon configuration fails closed instead of falling back to local storage');
  const fakeAuditRows: any[] = [];
  const fakeAuditQueries: string[] = [];
  const fakeAuditSql = async (parts: TemplateStringsArray, ...values: any[]) => {
    const query = parts.join(' ? ').replace(/\\s+/g, ' ').trim();
    fakeAuditQueries.push(query);
    if (query.startsWith('INSERT INTO public.pstp_audit_logs')) {
      if (fakeAuditRows.some((row) => row.id === values[0] || (row.event_id && row.event_id === values[1]))) return [];
      fakeAuditRows.push({
        id: values[0], event_id: values[1], order_id: values[2], payment_id: values[3],
        actor: values[4], actor_id: values[5], actor_role: values[6], action: values[7],
        resource_type: values[8], resource_id: values[9], correlation_id: values[10],
        result: values[11], details: values[12], ip_address: values[13], device_info: values[14],
        event_timestamp: values[15], metadata: values[16] ? JSON.parse(values[16]) : null,
        previous_state_hash: values[17], new_state_hash: values[18]
      });
      return [{ id: values[0] }];
    }
    if (query.includes('SELECT COUNT(*)')) return [{ total: fakeAuditRows.length }];
    if (query.includes('SELECT * FROM public.pstp_audit_logs')) {
      let rows = [...fakeAuditRows];
      if (query.includes('WHERE id =')) rows = rows.filter((row) => row.id === values[0] || row.event_id === values[1]);
      if (query.includes('WHERE order_id')) rows = rows.filter((row) => row.order_id === values[0]);
      if (query.includes('WHERE payment_id')) rows = rows.filter((row) => row.payment_id === values[0]);
      return rows.sort((a, b) => String(b.event_timestamp).localeCompare(String(a.event_timestamp)));
    }
    return [];
  };
  const pstpAuditRepo = new PstpAuditRepository(() => fakeAuditSql as any, () => true);
  const auditService = new AuditService(pstpAuditRepo);

  const dispute = await pstpDisputeRepo.createDispute({
    orderId: 'ORD-TEST-9001',
    buyerUsername: 'pioneer_alice',
    sellerUsername: 'merchant_charlie',
    reason: 'Defective item received',
    description: 'The screen is shattered upon arrival.',
    amountPi: 50.0,
    status: 'open'
  });

  assert(dispute.status === 'open', 'Scenario 2.1: Initial dispute created in "open" state');
  assert(dispute.buyerUsername === 'pioneer_alice', 'Scenario 2.2: Buyer authoritatively set');

  const updatedWithComment = await pstpDisputeRepo.addComment(dispute.id, {
    sender: 'pioneer_alice', role: 'buyer', text: 'Attached image evidence.'
  });
  assert(updatedWithComment !== null && updatedWithComment.comments.length === 1, 'Scenario 2.3: Authorized comment appended to durable dispute');

  // --- 2.0 Verified order context for dispute creation ---
  const verifiedOrder: any = {
    id: 'ORD-DISPUTE-VERIFIED', buyerUsername: 'buyer_one', serverVerified: true,
    piPaymentId: 'pi_payment_verified_001', totalPi: 45,
    items: [
      { quantity: 2, product: { sellerId: 'seller_one', pricePi: 10, discountPercent: 0 } },
      { quantity: 1, product: { sellerId: 'seller_two', pricePi: 25, discountPercent: 0 } }
    ]
  };
  const sellerOneContext = getAuthorizedDisputeOrderContext(verifiedOrder, 'buyer_one', 'seller_one');
  assert(sellerOneContext?.buyerUsername === 'buyer_one' && sellerOneContext.sellerUsername === 'seller_one' && sellerOneContext.amountPi === 20, 'Scenario 2.0: Dispute parties and amount are derived from verified seller-owned order lines');
  assert(getAuthorizedDisputeOrderContext(verifiedOrder, 'attacker', 'seller_one') === null, 'Scenario 2.0a: A non-buyer cannot file a dispute against another user order');
  assert(getAuthorizedDisputeOrderContext(verifiedOrder, 'buyer_one', 'seller_outside_order') === null, 'Scenario 2.0b: A caller cannot nominate a seller absent from the order');
  assert(getAuthorizedDisputeOrderContext({ ...verifiedOrder, serverVerified: false }, 'buyer_one', 'seller_one') === null, 'Scenario 2.0c: Unverified orders cannot be disputed');
  assert(getAuthorizedDisputeOrderContext({ ...verifiedOrder, piPaymentId: '' }, 'buyer_one', 'seller_one') === null, 'Scenario 2.0d: Orders without a verified Pi payment cannot be disputed');
  assert(getAuthorizedDisputeOrderContext(verifiedOrder, 'buyer_one', undefined) === null, 'Scenario 2.0e: Multi-seller orders require explicit seller selection');

  const resolvedDispute = await pstpDisputeRepo.resolveDispute(dispute.id, {
    decision: 'full_refund', note: 'Evidence confirmed item arrived shattered.',
    refundAmountPi: 50.0, resolvedBy: 'admin_bob', resolvedAt: new Date().toISOString()
  });
  assert(resolvedDispute !== null && resolvedDispute.status === 'refund_approved_pending', 'Scenario 2.4: Refund approval is persisted as pending execution');
  assert(resolvedDispute?.adminResolution?.refundAmountPi === 50.0, 'Scenario 2.5: Refund amount accurately captured');
  assert(await pstpDisputeRepo.addComment(dispute.id, { sender: 'pioneer_alice', role: 'buyer', text: 'Late comment' }) === null, 'Scenario 2.5a: Comments cannot be appended after a dispute enters a terminal state');
  assert(await pstpDisputeRepo.resolveDispute(dispute.id, {
    decision: 'partial_refund', note: 'Out-of-range refund', refundAmountPi: 75,
    resolvedBy: 'admin_bob', resolvedAt: new Date().toISOString()
  }) === null, 'Scenario 2.10: Partial refunds above disputed amount are rejected');
  assert(await pstpDisputeRepo.resolveDispute(dispute.id, {
    decision: 'unknown_decision', note: 'Invalid decision', refundAmountPi: 0,
    resolvedBy: 'admin_bob', resolvedAt: new Date().toISOString()
  }) === null, 'Scenario 2.11: Unsupported dispute decisions are rejected');
  const partialDispute = await pstpDisputeRepo.createDispute({
    orderId: 'ORD-PARTIAL-01', buyerUsername: 'buyer_two', sellerUsername: 'seller_two',
    reason: 'Partial refund test', description: 'Validation fixture', amountPi: 50, status: 'open'
  });
  const invalidPartial = await pstpDisputeRepo.resolveDispute(partialDispute.id, {
    decision: 'partial_refund', note: 'Zero refund', refundAmountPi: 0,
    resolvedBy: 'admin_bob', resolvedAt: new Date().toISOString()
  });
  assert(invalidPartial === null && partialDispute.status === 'open', 'Scenario 2.12: Zero-value partial refunds do not resolve a dispute');
  const missingResolver = await pstpDisputeRepo.resolveDispute(partialDispute.id, {
    decision: 'full_refund', note: 'Resolver identity must be present', refundAmountPi: 50,
    resolvedBy: '   ', resolvedAt: new Date().toISOString()
  });
  assert(missingResolver === null && partialDispute.status === 'open', 'Scenario 2.12a: Blank resolver identity cannot approve a dispute');
  const validPartial = await pstpDisputeRepo.resolveDispute(partialDispute.id, {
    decision: 'partial_refund', note: 'Valid partial refund', refundAmountPi: 20,
    resolvedBy: 'admin_bob', resolvedAt: new Date().toISOString()
  });
  assert(validPartial?.status === 'refund_approved_pending' && validPartial.adminResolution?.refundAmountPi === 20, 'Scenario 2.13: Valid partial refunds are recorded within dispute amount');
  assert(await pstpDisputeRepo.findById(dispute.id) !== null, 'Scenario 2.14: Durable dispute can be read back by ID');
  assert((await pstpDisputeRepo.findByOrderId('ORD-TEST-9001')).length === 1, 'Scenario 2.15: Durable disputes can be read by order');
  assert(await pstpDisputeRepo.count() === 2, 'Scenario 2.16: Durable dispute count reflects stored rows');

  // 2.4 Audit Log Recorded
  const auditLog = await auditService.recordPstpAudit({
    orderId: dispute.orderId,
    actor: 'admin_bob',
    actorRole: 'admin',
    action: 'DISPUTE_RESOLVED',
    details: 'Full refund granted to buyer',
    metadata: { nested: { apiKey: 'should-not-persist', safe: 'visible' }, list: [{ password: 'hidden' }] }
  });
  assert(auditLog.action === 'DISPUTE_RESOLVED', 'Scenario 2.6: Audit log successfully generated');
  assert(auditLog.actor === 'admin_bob', 'Scenario 2.7: Audit actor matches authenticated admin');
  assert(auditLog.ipAddress === 'not-captured' && auditLog.deviceInfo === 'not-captured', 'Scenario 2.7a: Missing request provenance is not fabricated as loopback or Pi server metadata');
  assert((auditLog.metadata?.nested as any)?.apiKey === '[REDACTED]' && (auditLog.metadata?.nested as any)?.safe === 'visible' && (auditLog.metadata?.list as any)?.[0]?.password === '[REDACTED]', 'Scenario 2.7b: Nested audit credentials are recursively redacted');
  const auditWithoutMetadata = await auditService.recordPstpAudit({
    actor: 'admin_bob', actorRole: 'admin', action: 'AUDIT_WITHOUT_METADATA',
    details: 'Audit events without optional metadata must persist safely'
  });
  assert(auditWithoutMetadata.action === 'AUDIT_WITHOUT_METADATA' && auditWithoutMetadata.metadata === undefined, 'Scenario 2.7c: Audit events without optional metadata persist without throwing');
  const integrityLog = await pstpAuditRepo.appendLog({
    eventId: 'evt-integrity-test',
    actor: 'admin_bob',
    actorRole: 'PLATFORM_ADMIN',
    action: 'INTEGRITY_TEST',
    details: 'Audit metadata preservation test',
    ipAddress: '127.0.0.1',
    deviceInfo: 'test',
    correlationId: 'corr-integrity-test',
    result: 'SUCCESS',
    metadata: { source: 'regression-test' },
    previousStateHash: 'previous-hash',
    newStateHash: 'new-hash'
  });
  assert(integrityLog.eventId === 'evt-integrity-test' && integrityLog.correlationId === 'corr-integrity-test', 'Scenario 2.8: Audit event and correlation identifiers survive repository persistence');
  assert(integrityLog.metadata?.source === 'regression-test' && integrityLog.previousStateHash === 'previous-hash' && integrityLog.newStateHash === 'new-hash', 'Scenario 2.9: Audit metadata and state hashes survive repository persistence');
  const auditPage = await pstpAuditRepo.getPage(10, 0);
  assert(auditPage.length === 3 && await pstpAuditRepo.count() === 3, 'Scenario 2.14: Neon repository supports ordered pagination and durable record counts');
  assert(fakeAuditQueries.every((query) => !/^\\s*(CREATE|ALTER|DROP|GRANT|REVOKE)\\b/i.test(query)), 'Scenario 2.15: Runtime audit repository issues no schema or privilege DDL; it uses application-level DML only');
  const duplicateAuditRetry = await pstpAuditRepo.appendLog({ id: 'new-retry-id', eventId: 'evt-integrity-test', actor: 'admin_bob', actorRole: 'PLATFORM_ADMIN', action: 'DUPLICATE', details: 'Retry must return the original immutable event' });
  assert(duplicateAuditRetry.id === integrityLog.id && duplicateAuditRetry.action === 'INTEGRITY_TEST', 'Scenario 2.16: A retry with a new row ID returns the original immutable event by unique event ID');
  assert(fakeAuditRows.length === 3, 'Scenario 2.16a: Duplicate audit retries do not create extra rows');
  let missingDatabaseRejected = false;
  try {
    await new PstpAuditRepository(() => fakeAuditSql as any, () => false).appendLog({
      actor: 'system', actorRole: 'system', action: 'MUST_FAIL', details: 'No database configured'
    });
  } catch (error: any) { missingDatabaseRejected = error?.message === 'PSTP_AUDIT_STORAGE_UNAVAILABLE'; }
  assert(missingDatabaseRejected, 'Scenario 2.17: Audit writes fail closed when Neon is unavailable');


  // --- 3. SECURITY EVENTS REPOSITORY ---
  console.log('\n--- SECTION 3: SECURITY EVENTS & ATTACK MONITORING AUDIT ---');

  const fakeSecuritySql = () => async (parts: TemplateStringsArray, ...values: any[]) => {
    const query = parts.join(' ').trim();
    if (!query.startsWith('INSERT INTO public.security_events')) {
      throw new Error('Unexpected security event SQL in audit suite');
    }
    return [{ id: values[0] }];
  };
  const securityRepo = new SecurityEventRepository(fakeSecuritySql, () => true);

  // 3.1 Allowed Event Types
  let recordedEvent: any = null;
  try {
    recordedEvent = await securityRepo.recordEvent({
      eventType: 'tamper_detected',
      severity: 'critical',
      username: 'attacker_x',
      details: 'Client attempted to submit altered Pi fee amount'
    });
  } catch (e) {
    // The assertion below reports any unexpected persistence failure.
  }
  assert(recordedEvent !== null && recordedEvent.eventType === 'tamper_detected', 'Scenario 3.1: Valid security event recorded');

  // 3.2 Unknown Event Rejection
  let rejectedUnknown = false;
  try {
    await securityRepo.recordEvent({
      eventType: 'UNKNOWN_RANDOM_CRAP' as any,
      severity: 'info',
      details: 'Testing rejection of unwhitelisted types'
    });
  } catch (err) {
    rejectedUnknown = true;
  }
  assert(rejectedUnknown, 'Scenario 3.2: Unwhitelisted security event type rejected by repository');


  // --- 4. GLOBAL EDUCATION TAXONOMY ---
  console.log('\n--- SECTION 4: GLOBAL EDUCATION TAXONOMY AUDIT ---');

  const classificationEngine = EducationClassificationEngine.getInstance();
  const supported = classificationEngine.getSupportedCountries();
  assert(supported.includes('NG'), 'Scenario 4.1: Nigeria taxonomy supported');
  assert(supported.includes('GH'), 'Scenario 4.2: Ghana taxonomy supported');
  assert(supported.includes('GB'), 'Scenario 4.3: UK taxonomy supported');
  assert(supported.includes('US'), 'Scenario 4.4: US taxonomy supported');

  const ngTaxonomy = classificationEngine.getTaxonomy('NG');
  assert(ngTaxonomy.educationSystemName.includes('6-3-3-4'), 'Scenario 4.5: Nigeria academic structure is 6-3-3-4');
  assert(ngTaxonomy.supportedLevels.some((l) => l.tier === 'primary'), 'Scenario 4.6: Nigeria basic primary level included');
  assert(ngTaxonomy.supportedLevels[0].periods.length === 3, 'Scenario 4.7: Nigeria 3-term academic calendar specified');

  const usTaxonomy = classificationEngine.getTaxonomy('US');
  assert(usTaxonomy.countryCode === 'US' && (usTaxonomy.educationSystemName.includes('K-12') || usTaxonomy.educationSystemName.includes('Pre-K')), 'Scenario 4.8: US academic structure is Pre-K/K-12 + Higher Ed');
  assert(usTaxonomy.supportedLevels.some((l) => l.periods.some((p) => p.toLowerCase().includes('fall'))), 'Scenario 4.9: US Fall semester included');


  // --- 5. AUTHORITATIVE STUDENT VERIFICATION SERVICE ---
  console.log('\n--- SECTION 5: STUDENT IDENTITY & VERIFICATION SERVICE AUDIT ---');

  const verificationService = StudentVerificationService.getInstance();

  // 5.1 Authoritative Verification
  const validVerification = await verificationService.verifyStudent({
    studentReference: '2021/ENG/0491',
    institutionId: 'inst-unilag-001',
    countryCode: 'NG'
  });
  assert(!validVerification.verified, 'Scenario 5.1: Student verification fails closed without an authoritative provider');
  assert(validVerification.verificationStatus === 'REJECTED' && validVerification.status === 'UNAVAILABLE', 'Scenario 5.2: Verification status remains unavailable/rejected');

  // 5.2 Invalid Student Rejection
  const invalidVerification = await verificationService.verifyStudent({
    studentReference: 'FAKE/999/000',
    institutionId: 'inst-unilag-001',
    countryCode: 'NG'
  });
  assert(!invalidVerification.verified, 'Scenario 5.3: Unknown student fails verification');
  assert(invalidVerification.verificationStatus === 'REJECTED', 'Scenario 5.4: Status is REJECTED');

  // 5.3 Institution Accreditation
  const instAccreditation = await verificationService.verifyInstitution('NG-FED-001', 'NG');
  assert(!instAccreditation.accredited, 'Scenario 5.5: Unconfigured authoritative provider does not claim accreditation');
  assert(instAccreditation.status === 'UNAVAILABLE', 'Scenario 5.6: Institution accreditation remains UNAVAILABLE until an official provider is configured');


  // --- 6. EDUCATION REPOSITORY FINANCIAL CALCULATIONS & OVERPAYMENT ---
  console.log('\n--- SECTION 6: SCHOOL FEE ENGINE & OVERPAYMENT DEFENSE AUDIT ---');

  // 6.1 Server-Authoritative Fee Calculation
  const calculated = EducationRepository.calculateInvoiceTotals({
    subtotal: 1000,
    discount: 100,
    tax: 50
  });
  assert(calculated.subtotal === 1000, 'Scenario 6.1: Subtotal preserved');
  assert(calculated.discount === 100, 'Scenario 6.2: Discount subtracted');
  assert(calculated.tax === 50, 'Scenario 6.3: Tax added');
  assert(calculated.totalAmount === 950, 'Scenario 6.4: Authoritative total = 1000 - 100 + 50 = 950');

  const precisionCalculated = EducationRepository.calculateInvoiceTotals({
    subtotal: 0.000000031831,
    discount: 0,
    tax: 0
  });
  assert(precisionCalculated.totalAmount === 0.000000031831, 'Scenario 6.4b: Pi fee calculation preserves 12-decimal precision');

  const precisionRepo = new EducationRepository();
  const precisionInvoice = precisionRepo.createInvoice({
    id: `inv-precision-${Date.now()}`,
    invoiceNumber: 'INV-PRECISION-001',
    institutionId: 'inst-unilag-01',
    institutionName: 'University of Lagos',
    studentId: 'std-ng-precision',
    studentName: 'Precision Test',
    studentMatricOrReg: 'MAT-PRECISION',
    educationTier: 'tertiary',
    programmeOrClass: 'Computer Science',
    academicSession: '2025/2026',
    termOrSemester: '1st Semester',
    items: [{ id: 'li-p', category: 'tuition', description: 'Pi precision test', amount: 0.000000031831, isCompulsory: true }],
    subtotal: 0.000000031831,
    discountAmount: 0,
    taxAmount: 0,
    totalAmount: 0,
    amountPaid: 0,
    outstandingBalance: 0,
    currency: 'PI',
    dueDate: '2026-12-31',
    status: 'UNPAID',
    allowedInstallments: 1,
    installmentsPaidCount: 0,
    createdAt: new Date().toISOString(),
    updatedAt: new Date().toISOString()
  });
  assert(precisionInvoice.totalAmount === 0.000000031831, 'Scenario 6.4c: Created Pi-native invoice preserves 12-decimal amount');

  // 6.2 Excessive Discount Protection
  const excessiveDiscount = EducationRepository.calculateInvoiceTotals({
    subtotal: 500,
    discount: 9999,
    tax: 0
  });
  assert(excessiveDiscount.discount === 500, 'Scenario 6.5: Excessive discount capped at subtotal');
  assert(excessiveDiscount.totalAmount === 0, 'Scenario 6.6: Total cannot drop below zero');

  // 6.3 Overpayment Prevention in EducationRepository
  const eduRepo = new EducationRepository();

  const invoice = eduRepo.createInvoice({
    id: `inv-test-${Date.now()}`,
    invoiceNumber: `INV-TEST-001`,
    institutionId: 'inst-unilag-01',
    institutionName: 'University of Lagos',
    studentId: 'std-ng-001',
    studentName: 'Chiamaka Adeleke',
    studentMatricOrReg: 'MAT-2024-001',
    educationTier: 'tertiary',
    programmeOrClass: 'Computer Science',
    academicSession: '2024/2025',
    termOrSemester: '1st Semester',
    educationLevel: 'Undergraduate',
    items: [
      { id: 'li-1', category: 'tuition', description: 'Tuition Fee', amount: 400, isCompulsory: true, compulsory: true }
    ],
    lineItems: [
      { id: 'li-1', category: 'tuition', description: 'Tuition Fee', amount: 400, isCompulsory: true, compulsory: true }
    ],
    subtotal: 400,
    discountAmount: 0,
    taxAmount: 0,
    totalAmount: 400,
    amountPaid: 0,
    outstandingBalance: 400,
    currency: 'PI',
    dueDate: '2025-12-31',
    status: 'UNPAID',
    issuedDate: new Date().toISOString(),
    allowedInstallments: 1,
    installmentsPaidCount: 0,
    createdAt: new Date().toISOString(),
    updatedAt: new Date().toISOString()
  });

  assert(invoice.outstandingBalance === 400, 'Scenario 6.7: Invoice initialized with correct balance');

  // 6.4 Valid Partial Payment
  const partialPaymentResult = eduRepo.recordPayment({
    invoiceId: invoice.id,
    amountPaid: 250,
    currency: 'PI',
    piAmount: 250,
    piPaymentId: 'pi-test-payment-250',
    paymentMethod: 'PI_NETWORK',
    payerUsername: 'pioneer_parent'
  });
  assert(partialPaymentResult.invoice.amountPaid === 250, 'Scenario 6.8: Invoice records partial payment');
  assert(partialPaymentResult.invoice.outstandingBalance === 150, 'Scenario 6.9: Outstanding balance reduced to 150');
  assert(partialPaymentResult.invoice.status === 'PARTIALLY_PAID', 'Scenario 6.10: Invoice status updated to PARTIALLY_PAID');

  // 6.5 Overpayment Rejection
  let overpaymentBlocked = false;
  try {
    eduRepo.recordPayment({
      invoiceId: invoice.id,
      amountPaid: 200, // Balance is 150, paying 200 is an overpayment!
      currency: 'PI',
      piAmount: 200,
      piPaymentId: 'pi-test-payment-200',
      paymentMethod: 'PI_NETWORK',
      payerUsername: 'pioneer_parent'
    });
  } catch (err: any) {
    if (err.message.includes('exceeds outstanding balance')) {
      overpaymentBlocked = true;
    }
  }
  assert(overpaymentBlocked, 'Scenario 6.11: Payment exceeding outstanding balance is strictly rejected');


  // --- 7. CRYPTOGRAPHIC RECEIPT DIGEST & TAMPER DETECTION ---
  console.log('\n--- SECTION 7: CANONICAL RECEIPT DIGEST & TAMPER DETECTION AUDIT ---');

  const receipt = partialPaymentResult.receipt;
  assert(Boolean(receipt.verificationHash), 'Scenario 7.1: Receipt generated with cryptographic hash');
  assert(receipt.verificationHash.length === 64, 'Scenario 7.2: Verification hash is a valid 256-bit (64 hex chars) SHA-256 digest');

  // 7.3 Verification of Untampered Receipt
  const verifyValid = eduRepo.verifyReceipt(receipt.receiptNumber);
  assert(verifyValid.found, 'Scenario 7.3: Receipt found in storage registry');
  assert(verifyValid.status === 'VERIFIED', 'Scenario 7.4: Verification status is VERIFIED');

  // 7.4 Tamper Detection
  // Simulate tampering with receipt amount in memory
  const storedReceipt = eduRepo.getReceiptByNumber(receipt.receiptNumber);
  if (storedReceipt) {
    const tamperedReceipt = { ...storedReceipt, amountPaid: 999999 };
    // Compute digest on tampered data
    const tamperedDigest = EducationRepository.computeReceiptDigest({
      receiptReference: tamperedReceipt.receiptNumber,
      invoiceReference: tamperedReceipt.invoiceNumber,
      paymentId: tamperedReceipt.paymentId,
      studentId: tamperedReceipt.studentId,
      institutionId: tamperedReceipt.institutionId,
      amount: tamperedReceipt.amountPaid, // altered amount!
      currency: tamperedReceipt.currency,
      paymentTimestamp: tamperedReceipt.paymentDate,
      settlementStatus: 'COMPLETED'
    });
    assert(tamperedDigest !== receipt.verificationHash, 'Scenario 7.5: Altered receipt data produces mismatched cryptographic digest (Tamper Detected)');
  }


  // --- 8. ADMISSIONS STATE MACHINE ---
  console.log('\n--- SECTION 8: ADMISSIONS STATE MACHINE AUDIT ---');

  const application = eduRepo.submitAdmissionApplication({
    institutionId: 'inst-unilag-01',
    institutionName: 'University of Lagos',
    programmeId: 'prog-cs',
    programmeName: 'B.Sc. Computer Science',
    applicantFullName: 'Emeka Okonkwo',
    applicantEmail: 'emeka@example.com',
    educationTier: 'tertiary',
    dateOfBirth: '2005-01-15',
    applicantPhone: '+2348000000000',
    applicationFeeFiat: 50,
    applicationFeePaid: false,
    academicSession: '2025/2026',
    documents: []
  });

  assert(application.status === 'SUBMITTED', 'Scenario 8.1: Application initial state is SUBMITTED');

  // Valid transition: SUBMITTED -> UNDER_REVIEW
  const underReview = eduRepo.updateAdmissionStatus(application.id, 'UNDER_REVIEW', 'Documents under committee review', 'admissions_officer');
  assert(underReview.status === 'UNDER_REVIEW', 'Scenario 8.2: Transition to UNDER_REVIEW allowed');

  // Valid transition: UNDER_REVIEW -> OFFERED
  const offered = eduRepo.updateAdmissionStatus(application.id, 'OFFERED', 'Accepted by admissions board', 'admissions_chair');
  assert(offered.status === 'OFFERED', 'Scenario 8.3: Transition to OFFERED allowed');

  // Valid transition: OFFERED -> ACCEPTED / OFFER_ACCEPTED
  const accepted = eduRepo.acceptAdmissionOffer(application.id);
  assert(accepted?.status === 'ACCEPTED' || accepted?.status === 'OFFER_ACCEPTED', 'Scenario 8.4: Offer acceptance transitions to ACCEPTED / OFFER_ACCEPTED');

  // Invalid transition: Try transitioning ACCEPTED -> SUBMITTED (Backward transition disallowed)
  let invalidTransitionBlocked = false;
  try {
    eduRepo.updateAdmissionStatus(application.id, 'SUBMITTED', 'Attempting backward reset', 'malicious_user');
  } catch (err) {
    invalidTransitionBlocked = true;
  }
  assert(invalidTransitionBlocked, 'Scenario 8.5: Invalid backward transition disallowed by state machine');


  // --- 9. RATE LIMITING ENGINE ---
  console.log('\n--- SECTION 9: RATE LIMITING ENGINE AUDIT ---');

  const limiter = createRateLimiter({
    windowMs: 1000,
    maxRequests: 3,
    message: 'Rate limit exceeded'
  });

  const mockReq = { ip: '192.168.1.100', headers: {} } as any;
  let statusSet = 0;
  let responseBody: any = null;
  const mockRes = {
    setHeader: () => {},
    status: (code: number) => { statusSet = code; return mockRes; },
    json: (body: any) => { responseBody = body; return mockRes; }
  } as any;

  let nextCalls = 0;
  const next = () => { nextCalls++; };

  // Call 1, 2, 3 should succeed
  limiter(mockReq, mockRes, next);
  limiter(mockReq, mockRes, next);
  limiter(mockReq, mockRes, next);
  assert(nextCalls === 3, 'Scenario 9.1: Requests under threshold proceed to next()');

  // Call 4 should trigger 429
  limiter(mockReq, mockRes, next);
  assert(statusSet === 429, 'Scenario 9.2: 4th request within window returns 429 Too Many Requests');
  assert(responseBody?.error === 'RATE_LIMIT_EXCEEDED', 'Scenario 9.3: Rate limit response returns structured error');

  console.log('\n================================================================');
  console.log(`AUDIT V2 REMEDIATION RESULTS: ${passedTests} PASSED, ${failedTests} FAILED`);
  console.log('================================================================');

  if (failedTests > 0) {
    process.exit(1);
  }
}

runTestSuite().catch((err) => {
  console.error('Test runner encountered uncaught fatal error:', err);
  process.exit(1);
});
