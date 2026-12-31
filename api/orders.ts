import type { IncomingMessage, ServerResponse } from 'http';
import { applyPiNovaCors } from '../src/server/security/cors';
import { createHash, randomBytes, createHmac, timingSafeEqual } from 'crypto';
import { authService, paymentLedgerRepo, pstpAuditRepo, verifyPiPaymentAuthoritative, durableOrderStorageEnabled, getDurableOrder, listDurableOrders, saveDurableOrder, createDurableOrderWithIdempotency, softDeleteDurableOrder, markDurableOrderPaymentVerified } from '../dist/server.cjs';
import { listDurableVendorApplications } from '../dist/server.cjs';
import { durableProductStorageEnabled, getDurableProduct } from '../dist/server.cjs';
import type { Order, OrderItem, PstpOrderStatus } from '../src/types';
import { isAllowedOrderTransition, isAllowedSellerTransition, expectedCarrierTransition } from '../src/modules/orders/lifecycle';
import { getPiAuthoritativeTransactionId, matchesPiAmountAt12Decimals } from '../src/server/services/PiOrderPaymentContract';
import { reconcileVerifiedOrderPaymentLedger } from '../src/server/services/PaymentLedgerReconciliation';
import { getSellerOwnedItems, getSellerScopedOrderView, isApprovedActiveMerchantForUser, isSingleSellerOrder } from '../src/server/security/sellerOrderAccess';

function json(res: ServerResponse, status: number, body: unknown) {
  res.statusCode = status;
  res.setHeader('Content-Type', 'application/json; charset=utf-8');
  res.setHeader('Cache-Control', 'no-store');
  res.end(JSON.stringify(body));
}
function bearer(req: IncomingMessage): string | null {
  const raw = Array.isArray(req.headers.authorization) ? req.headers.authorization[0] : req.headers.authorization;
  if (!raw) return null;
  return raw.startsWith('Bearer ') ? raw.slice(7).trim() : raw.trim();
}
function idempotencyKey(req: IncomingMessage): string | null {
  const raw = Array.isArray(req.headers['idempotency-key']) ? req.headers['idempotency-key'][0] : req.headers['idempotency-key'];
  const key = String(raw || '').trim();
  return key || null;
}
async function readJson(req: IncomingMessage): Promise<Record<string, any>> {
  const chunks: Buffer[] = [];
  for await (const chunk of req as any) chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk));
  if (!chunks.length) return {};
  const parsed = JSON.parse(Buffer.concat(chunks).toString('utf8'));
  return parsed && typeof parsed === 'object' && !Array.isArray(parsed) ? parsed : {};
}
function requestHash(body: unknown): string { return createHash('sha256').update(JSON.stringify(body ?? {})).digest('hex'); }
function canViewOrder(order: Order, username: string, roles: string[]) {
  return order.buyerUsername === username || roles.includes('PLATFORM_ADMIN') || roles.includes('COMPLIANCE_OFFICER');
}
function extractPiUserUid(paymentData: any): string | null {
  const candidates = [paymentData?.user_uid, paymentData?.userUid, paymentData?.payer?.uid, paymentData?.payer?.user_uid];
  const value = candidates.find((candidate) => typeof candidate === 'string' && candidate.trim());
  return value ? value.trim() : null;
}


function verifyCarrierSignature(payload: string, signature: string | null, secret: string): boolean {
  const normalized = String(signature || '').trim().replace(/^sha256=/i, '');
  if (!normalized || !secret) return false;
  const expected = createHmac('sha256', secret).update(payload, 'utf8').digest('hex');
  try {
    const a = Buffer.from(normalized, 'hex');
    const b = Buffer.from(expected, 'hex');
    return a.length === b.length && timingSafeEqual(a, b);
  } catch {
    return false;
  }
}

function normalizeUsername(value: unknown): string {
  return String(value || '').trim().replace(/^@/, '').toLowerCase();
}

/** Stable audit identity lets webhook retries repair an audit append that failed after the order update. */
function carrierAuditIdentity(provider: string, eventId: string): string {
  const digest = createHash('sha256').update(`${provider.toLowerCase()}:${eventId}`).digest('hex');
  return `EVT-CARRIER-${digest}`;
}

async function appendCarrierAudit(input: {
  provider: string; eventId: string; order: Order; action: string; details: string; deviceInfo: string;
}): Promise<void> {
  const stableId = carrierAuditIdentity(input.provider, input.eventId);
  await pstpAuditRepo.appendLog({
    id: stableId,
    eventId: stableId,
    orderId: input.order.id,
    paymentId: input.order.piPaymentId,
    actor: input.provider,
    actorRole: 'system',
    action: input.action,
    details: input.details,
    ipAddress: 'server',
    deviceInfo: input.deviceInfo
  });
}

const sellerOrderView = getSellerScopedOrderView;

async function getApprovedActiveMerchant(user: any): Promise<any | null> {
  const applications = await listDurableVendorApplications();
  return applications.find((application: any) =>
    isApprovedActiveMerchantForUser(application, user)
  ) || null;
}

export default async function handler(req: IncomingMessage, res: ServerResponse) {
  const corsAllowed = applyPiNovaCors(req, res, 'GET, POST, PATCH, OPTIONS');
  if (req.method === 'OPTIONS') return json(res, corsAllowed ? 204 : 403, {});
  if (!corsAllowed) return json(res, 403, { ok: false, error: 'CORS_ORIGIN_NOT_ALLOWED' });

  const url = new URL(req.url || '/', 'http://localhost');
  const path = url.pathname
    .replace(/^\/api\/v1\/orders\/?/, '')
    .replace(/^\/api\/orders\/?/, '')
    .replace(/\/$/, '');

  try {
    // DHL Unified Push adapter. DHL sends the official hook secret in
    // DHL-API-Hook-Secret; keep it separate from the generic PiNova HMAC secret.
    // This endpoint remains fail-closed until the real DHL subscription secret
    // is provisioned in Vercel.
    if (req.method === 'POST' && path === 'carriers/dhl/webhook') {
      const configuredSecret = String(process.env.DHL_UNIFIED_PUSH_WEBHOOK_SECRET || '').trim();
      if (!configuredSecret) {
        return json(res, 503, { ok: false, error: 'DHL_UNIFIED_PUSH_WEBHOOK_NOT_CONFIGURED' });
      }

      const suppliedSecret = String(
        Array.isArray(req.headers['dhl-api-hook-secret'])
          ? req.headers['dhl-api-hook-secret'][0]
          : req.headers['dhl-api-hook-secret'] || ''
      ).trim();

      if (!suppliedSecret || suppliedSecret !== configuredSecret) {
        return json(res, 401, { ok: false, error: 'INVALID_DHL_WEBHOOK_SECRET' });
      }

      const body = await readJson(req);
      const scope = String(body?.scope || '').trim();
      if (scope === 'subscription.validate' || scope === 'subscription.ready') {
        return json(res, 200, { ok: true, acknowledged: scope });
      }
      if (scope !== 'subscription.push') {
        return json(res, 400, { ok: false, error: 'UNSUPPORTED_DHL_WEBHOOK_SCOPE' });
      }

      const shipments = Array.isArray(body?.shipments) ? body.shipments : [];
      const results: any[] = [];

      for (const shipment of shipments) {
        const trackingNumber = String(
          shipment?.id ||
          shipment?.status?.pieceIds?.[0] ||
          ''
        ).trim();
        const statusCode = String(shipment?.status?.statusCode || '').trim().toLowerCase();
        const statusText = String(
          shipment?.status?.simplifiedStatus ||
          shipment?.status?.status ||
          shipment?.status?.description ||
          ''
        ).trim().toLowerCase();

        let nextStatus: PstpOrderStatus | null = null;
        // Evaluate the specific carrier milestone before generic delivery wording.
        // "Out for Delivery" contains the word "delivery" and must never be
        // misclassified as "Delivered".
        if (
          /out.?for.?delivery|delivery.*progress/.test(statusCode) ||
          /out for delivery|with courier|delivery in progress/.test(statusText)
        ) {
          nextStatus = 'Out for Delivery';
        } else if (
          /^(delivered|delivery_complete|delivery_completed)$/.test(statusCode) ||
          /^(delivered|delivery complete|delivery completed)$/.test(statusText)
        ) {
          nextStatus = 'Delivered';
        } else if (
          /transit|customs|processing|pre.?transit/.test(statusCode) ||
          /transit|customs|processed|departed|arrived/.test(statusText)
        ) {
          nextStatus = 'In Transit';
        }

        if (!trackingNumber || !nextStatus) {
          results.push({
            trackingNumber: trackingNumber || null,
            status: 'ignored',
            reason: 'UNMAPPED_DHL_STATUS'
          });
          continue;
        }

        const matchingOrders = (await listDurableOrders()).filter((order) =>
          String(order.trackingNumber || '').trim() === trackingNumber &&
          String(order.carrier || '').trim().toLowerCase() === 'dhl'
        );

        if (matchingOrders.length !== 1) {
          results.push({
            trackingNumber,
            status: 'ignored',
            reason: matchingOrders.length === 0
              ? 'ORDER_NOT_FOUND_FOR_TRACKING'
              : 'AMBIGUOUS_ORDER_FOR_TRACKING'
          });
          continue;
        }

        const order = matchingOrders[0];
        if (!isSingleSellerOrder(order)) {
          results.push({ orderId: order.id, trackingNumber, status: 'ignored', reason: 'MIXED_SELLER_ORDER_REQUIRES_SPLIT_FULFILLMENT' });
          continue;
        }
        const expected = expectedCarrierTransition(order.pstpStatus);

        if (expected !== nextStatus) {
          results.push({
            orderId: order.id,
            trackingNumber,
            status: 'ignored',
            reason: 'INVALID_CARRIER_LIFECYCLE_TRANSITION',
            currentStatus: order.pstpStatus,
            requestedStatus: nextStatus
          });
          continue;
        }

        const eventId = [
          String(body?.self || 'dhl'),
          trackingNumber,
          String(shipment?.status?.timestamp || ''),
          String(shipment?.status?.statusCode || ''),
          String(shipment?.status?.description || '')
        ].join('|');

        const duplicate = (Array.isArray(order.timeline) ? order.timeline : []).some((entry: any) =>
          String(entry?.note || '').includes('dhl-event:' + eventId)
        );
        if (duplicate) {
          // The order timeline is the durable receipt. Retry the idempotent audit append
          // so a previous audit-storage outage cannot leave a permanent audit gap.
          await appendCarrierAudit({
            provider: 'DHL', eventId, order, action: 'DHL_CARRIER_LIFECYCLE_EVIDENCE_ACCEPTED',
            details: 'DHL Unified Push advanced order to ' + nextStatus + '.',
            deviceInfo: 'DHL Shipment Tracking Unified Push'
          });
          results.push({ orderId: order.id, trackingNumber, status: 'duplicate' });
          continue;
        }

        const carrierEventTimestamp = String(shipment?.status?.timestamp || '').trim() || undefined;
        const timestamp = new Date().toISOString();
        let updated;
        try {
          updated = await saveDurableOrder({
            ...order,
            pstpStatus: nextStatus,
            updatedAt: timestamp,
            escrowStatus: nextStatus === 'Delivered' ? 'delivered' : 'shipped',
            timeline: [
              ...(Array.isArray(order.timeline) ? order.timeline : []),
              {
                status: nextStatus,
                timestamp,
                actor: 'DHL',
                actorRole: 'system',
                note: 'DHL Unified Push evidence accepted; dhl-event:' + eventId,
                carrier: 'DHL',
                ...(carrierEventTimestamp ? { carrierEventTimestamp } : {}),
                trackingNumber,
                location: shipment?.status?.location?.address || undefined
              }
            ]
          });
        } catch (error) {
          if (error instanceof Error && error.message === 'ORDER_WRITE_CONFLICT') {
            const latest = await getDurableOrder(order.id);
            const alreadyAccepted = (Array.isArray(latest?.timeline) ? latest.timeline : []).some((entry: any) =>
              String(entry?.note || '').includes('dhl-event:' + eventId)
            );
            if (alreadyAccepted) {
              await appendCarrierAudit({
                provider: 'DHL', eventId, order, action: 'DHL_CARRIER_LIFECYCLE_EVIDENCE_ACCEPTED',
                details: 'DHL Unified Push advanced order to ' + nextStatus + '.',
                deviceInfo: 'DHL Shipment Tracking Unified Push'
              });
              results.push({ orderId: order.id, trackingNumber, status: 'duplicate' });
              continue;
            }
            results.push({ orderId: order.id, trackingNumber, status: 'conflict', reason: 'ORDER_WRITE_CONFLICT' });
            continue;
          }
          throw error;
        }

        await appendCarrierAudit({
          provider: 'DHL', eventId, order, action: 'DHL_CARRIER_LIFECYCLE_EVIDENCE_ACCEPTED',
          details: 'DHL Unified Push advanced order to ' + nextStatus + '.',
          deviceInfo: 'DHL Shipment Tracking Unified Push'
        });

        results.push({ orderId: order.id, trackingNumber, status: 'accepted', pstpStatus: updated?.pstpStatus });
      }

      return json(res, 200, { ok: true, serverAuthoritative: true, results });
    }

    // Carrier webhook is server-to-server and intentionally sits outside Pioneer session auth.
    // It accepts only signed, idempotent carrier evidence for the three carrier-controlled milestones.
    if (req.method === 'POST' && path.endsWith('/carrier-webhook')) {
      const secret = String(process.env.PINOVA_CARRIER_WEBHOOK_SECRET || '').trim();
      if (!secret) return json(res, 503, { ok: false, error: 'CARRIER_WEBHOOK_NOT_CONFIGURED' });
      const signature = Array.isArray(req.headers['x-carrier-signature'])
        ? req.headers['x-carrier-signature'][0]
        : (req.headers['x-carrier-signature'] as string | undefined);
      const rawBody = await (async () => {
        const chunks: Buffer[] = [];
        for await (const chunk of req as any) chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk));
        return Buffer.concat(chunks).toString('utf8');
      })();
      if (!verifyCarrierSignature(rawBody, signature || null, secret)) {
        return json(res, 401, { ok: false, error: 'INVALID_CARRIER_SIGNATURE' });
      }

      let body: any;
      try { body = JSON.parse(rawBody); } catch { return json(res, 400, { ok: false, error: 'INVALID_JSON' }); }
      const orderId = String(body.orderId || '').trim();
      const nextStatus = String(body.status || '').trim() as PstpOrderStatus;
      const trackingNumber = String(body.trackingNumber || '').trim();
      const carrier = String(body.carrier || '').trim();
      const eventId = String(body.eventId || '').trim();
      const allowed: PstpOrderStatus[] = ['In Transit', 'Out for Delivery', 'Delivered'];
      if (!orderId || !allowed.includes(nextStatus) || !trackingNumber || !carrier || !eventId) {
        return json(res, 400, { ok: false, error: 'CARRIER_EVIDENCE_FIELDS_REQUIRED' });
      }

      const order = await getDurableOrder(orderId);
      if (!order) return json(res, 404, { ok: false, error: 'ORDER_NOT_FOUND' });
      if (!isSingleSellerOrder(order)) {
        return json(res, 409, { ok: false, error: 'MIXED_SELLER_ORDER_REQUIRES_SPLIT_FULFILLMENT' });
      }
      if (!order.trackingNumber || order.trackingNumber !== trackingNumber) {
        return json(res, 409, { ok: false, error: 'TRACKING_NUMBER_MISMATCH' });
      }
      const normalizedCarrier = carrier.toLowerCase();
      if (!String(order.carrier || '').trim() || String(order.carrier).toLowerCase() !== normalizedCarrier) {
        return json(res, 409, { ok: false, error: 'CARRIER_MISMATCH' });
      }
      const duplicate = (Array.isArray(order.timeline) ? order.timeline : []).some((entry: any) =>
        String(entry?.note || '').includes(`carrier-event:${eventId}`)
      );
      if (duplicate) {
        // Re-attempt the stable audit append when a provider retries an accepted event.
        await appendCarrierAudit({
          provider: normalizedCarrier, eventId, order, action: 'CARRIER_LIFECYCLE_EVIDENCE_ACCEPTED',
          details: `Signed carrier event ${eventId} advanced order to ${order.pstpStatus}.`,
          deviceInfo: 'PiNova Carrier Webhook'
        });
        return json(res, 200, { ok: true, duplicate: true, order });
      }

      const expected = expectedCarrierTransition(order.pstpStatus);
      if (expected !== nextStatus) {
        return json(res, 409, {
          ok: false,
          error: 'INVALID_CARRIER_LIFECYCLE_TRANSITION',
          currentStatus: order.pstpStatus,
          requestedStatus: nextStatus
        });
      }

      const timestamp = new Date().toISOString();
      let updated;
      try {
        updated = await saveDurableOrder({
          ...order,
          pstpStatus: nextStatus,
          updatedAt: timestamp,
          escrowStatus: nextStatus === 'Delivered' ? 'delivered' : 'shipped',
          timeline: [
            ...(Array.isArray(order.timeline) ? order.timeline : []),
            {
              status: nextStatus,
              timestamp,
              actor: carrier,
              actorRole: 'system',
              note: `Carrier evidence accepted; carrier-event:${eventId}`
            }
          ]
        });
      } catch (error) {
        if (error instanceof Error && error.message === 'ORDER_WRITE_CONFLICT') {
          const latest = await getDurableOrder(order.id);
          const alreadyAccepted = (Array.isArray(latest?.timeline) ? latest.timeline : []).some((entry: any) =>
            String(entry?.note || '').includes(`carrier-event:${eventId}`)
          );
          if (alreadyAccepted) {
            await appendCarrierAudit({
              provider: normalizedCarrier, eventId, order: latest || order, action: 'CARRIER_LIFECYCLE_EVIDENCE_ACCEPTED',
              details: `Signed carrier event ${eventId} advanced order to ${latest?.pstpStatus || nextStatus}.`,
              deviceInfo: 'PiNova Carrier Webhook'
            });
            return json(res, 200, { ok: true, duplicate: true, order: latest });
          }
          return json(res, 409, { ok: false, error: 'ORDER_WRITE_CONFLICT' });
        }
        throw error;
      }

      await appendCarrierAudit({
        provider: normalizedCarrier, eventId, order, action: 'CARRIER_LIFECYCLE_EVIDENCE_ACCEPTED',
        details: `Signed carrier event ${eventId} advanced order to ${nextStatus}.`,
        deviceInfo: 'PiNova Carrier Webhook'
      });

      return json(res, 200, { ok: true, serverAuthoritative: true, order: updated });
    }

    const token = bearer(req);
    if (!token) return json(res, 401, { ok: false, error: 'AUTHENTICATION_REQUIRED' });
    const user = await authService.authenticateToken(token);
    if (!user?.username) return json(res, 401, { ok: false, error: 'INVALID_SESSION' });
    if (!durableProductStorageEnabled()) return json(res, 503, { ok: false, error: 'DURABLE_PRODUCT_STORAGE_UNAVAILABLE' });
    if (!durableOrderStorageEnabled()) return json(res, 503, { ok: false, error: 'DURABLE_ORDER_STORAGE_UNAVAILABLE' });
    // One-time-safe-by-cutoff legacy cleanup: only PLATFORM_ADMIN may invoke it.
    // The fixed cutoff prevents future orders from being swept accidentally.
    if (req.method === 'POST' && path === 'admin/legacy-test-cleanup') {
      if (!(user.roles || []).includes('PLATFORM_ADMIN')) {
        return json(res, 403, { ok: false, error: 'PLATFORM_ADMIN_REQUIRED' });
      }
      const body = await readJson(req);
      if (String(body.confirmation || '') !== 'LEGACY_TEST_ORDERS_2026-09-28') {
        return json(res, 400, { ok: false, error: 'EXPLICIT_CLEANUP_CONFIRMATION_REQUIRED' });
      }

      const orderIds = Array.isArray(body.orderIds)
        ? body.orderIds.map((value: unknown) => String(value || '').trim()).filter(Boolean)
        : [];

      // Safety gate: cleanup is explicit-ID only. Never sweep by date because
      // historical ORD-PI-* commerce orders may contain real Pi payments/PSTP state.
      if (orderIds.length === 0 || orderIds.length > 100) {
        return json(res, 400, {
          ok: false,
          error: 'EXPLICIT_ORDER_IDS_REQUIRED',
          message: 'Provide the exact legacy test order IDs to soft-delete.'
        });
      }

      const allOrders = (await listDurableOrders()) as Array<Record<string, any>>;
      const byId = new Map<string, Record<string, any>>(allOrders.map((order) => [String(order.id), order]));
      const missing: string[] = [];
      const protectedOrders: string[] = [];
      const deleted: string[] = [];

      for (const orderId of orderIds) {
        const order = byId.get(orderId);
        if (!order) {
          missing.push(orderId);
          continue;
        }

        const isPaidCommerce = order.id.startsWith('ORD-PI-') ||
          Number(order.totalPi || 0) > 0 ||
          order.serverVerified === true ||
          ['Payment Verified', 'Seller Accepted', 'Preparing Order', 'Packed', 'Shipped', 'In Transit', 'Out for Delivery', 'Delivered'].includes(order.pstpStatus);

        if (isPaidCommerce && body.allowPaidCommerceDeletion !== true) {
          protectedOrders.push(order.id);
          continue;
        }

        const updated = await softDeleteDurableOrder(order.id);
        if (updated?.isDeleted === true) deleted.push(order.id);
      }

      await pstpAuditRepo.appendLog({
        orderId: 'ORDER_CLEANUP',
        paymentId: undefined,
        actor: user.username,
        actorRole: 'admin',
        action: 'LEGACY_TEST_ORDERS_SOFT_DELETED',
        details: `Soft-deleted ${deleted.length} explicitly selected legacy orders; protected paid-commerce orders were skipped unless allowPaidCommerceDeletion was explicitly true.`,
        ipAddress: 'server',
        deviceInfo: 'PiNova Legacy Order Cleanup'
      });

      return json(res, 200, {
        ok: true,
        serverAuthoritative: true,
        mode: 'soft-delete',
        requestedOrderIds: orderIds,
        missingOrderIds: missing,
        protectedOrderIds: protectedOrders,
        deletedCount: deleted.length,
        deletedOrderIds: deleted
      });
    }

    if (req.method === 'GET') {
      if (!path) {
        const requestedRole = String(url.searchParams.get('role') || '').trim().toLowerCase();
        if (requestedRole === 'seller') {
          const merchant = await getApprovedActiveMerchant(user);
          if (!merchant) return json(res, 403, { ok: false, error: 'ACTIVE_VERIFIED_MERCHANT_REQUIRED' });
          const merchantUsername = normalizeUsername(merchant.pioneerUsername);
          const orders = (await listDurableOrders())
            .map((order) => sellerOrderView(order, merchantUsername))
            .filter((order): order is Order => order !== null);
          return json(res, 200, { ok: true, role: 'seller', merchantUsername, orders });
        }
        return json(res, 200, { ok: true, orders: await listDurableOrders(user.username) });
      }
      const order = await getDurableOrder(path);
      if (!order) return json(res, 404, { ok: false, error: 'ORDER_NOT_FOUND' });

      if (canViewOrder(order, user.username, user.roles || [])) {
        return json(res, 200, { ok: true, order });
      }

      // An approved seller may open an order containing their own items.
      // Return the same seller-scoped projection as the seller order list so
      // mixed-seller checkout details and totals are not exposed across merchants.
      const merchant = await getApprovedActiveMerchant(user);
      if (merchant) {
        const merchantUsername = normalizeUsername(merchant.pioneerUsername);
        const sellerOrder = sellerOrderView(order, merchantUsername);
        if (sellerOrder) {
          return json(res, 200, {
            ok: true,
            role: 'seller',
            merchantUsername,
            order: sellerOrder
          });
        }
      }

      return json(res, 403, { ok: false, error: 'ORDER_ACCESS_DENIED' });
    }

    if (req.method === 'POST' && path.endsWith('/payment-verify')) {
      const orderId = path.slice(0, -'/payment-verify'.length).replace(/\/$/, '');
      const order = await getDurableOrder(orderId);
      if (!order) return json(res, 404, { ok: false, error: 'ORDER_NOT_FOUND' });
      if (order.buyerUsername !== user.username && !(user.roles || []).includes('PLATFORM_ADMIN')) return json(res, 403, { ok: false, error: 'ORDER_ACCESS_DENIED' });
      if (order.serverVerified === true) {
        const body = await readJson(req);
        const requestedPaymentId = String(body.paymentId || '').trim();
        if (requestedPaymentId && requestedPaymentId !== String(order.piPaymentId || '').trim()) {
          return json(res, 409, {
            ok: false,
            verified: false,
            error: 'PI_PAYMENT_ALREADY_VERIFIED_WITH_DIFFERENT_PAYMENT',
            currentPaymentIdBound: true,
            message: 'This order is already server-verified with a different Pi payment. A new payment cannot be rebound to the order.'
          });
        }

        // Recover the ledger projection if the prior request committed the
        // durable order but its separate ledger write failed. Only persisted
        // server-verified order fields are used; no client payment evidence is trusted.
        let paymentLedger;
        try {
          paymentLedger = await reconcileVerifiedOrderPaymentLedger(order, paymentLedgerRepo);
        } catch (error) {
          const reason = error instanceof Error ? error.message : 'PAYMENT_LEDGER_RECONCILIATION_FAILED';
          const conflict = reason === 'PI_PAYMENT_ALREADY_BOUND_TO_ORDER' ||
            reason === 'PI_TRANSACTION_ALREADY_USED' ||
            reason === 'PI_TRANSACTION_LEDGER_CONFLICT';
          return json(res, conflict ? 409 : 503, {
            ok: false,
            verified: false,
            error: conflict ? reason : 'PAYMENT_LEDGER_RECONCILIATION_UNAVAILABLE'
          });
        }
        return json(res, 200, { ok: true, verified: true, duplicate: true, order, paymentLedger, serverAuthoritative: true });
      }

      const body = await readJson(req);
      const paymentId = String(body.paymentId || '').trim();
      if (!paymentId) return json(res, 400, { ok: false, error: 'PI_PAYMENT_ID_REQUIRED' });
      const existingPayment = await paymentLedgerRepo.findByPaymentId(paymentId);
      if (existingPayment?.orderId && existingPayment.orderId !== order.id) return json(res, 409, { ok: false, verified: false, error: 'PI_PAYMENT_ALREADY_BOUND_TO_ORDER' });

      const verification = await verifyPiPaymentAuthoritative(paymentId);
      if (!verification.verified) return json(res, 402, { ok: false, verified: false, error: 'PI_PAYMENT_NOT_VERIFIED', message: verification.message });
      const paymentData = verification.paymentData || {};
      const paymentAmount = Number(paymentData.amount);
      if (!matchesPiAmountAt12Decimals(paymentAmount, order.totalPi)) return json(res, 409, { ok: false, verified: false, error: 'PI_PAYMENT_AMOUNT_MISMATCH' });

      const piUserUid = extractPiUserUid(paymentData);
      if (!piUserUid || !user.piUid || piUserUid !== user.piUid) return json(res, 403, { ok: false, verified: false, error: 'PI_PAYMENT_BUYER_MISMATCH' });

      // Only trust a transaction ID returned by authoritative Pi verification; never accept a client-supplied txid as settlement evidence.
      const txid = getPiAuthoritativeTransactionId(paymentData);
      if (process.env.NODE_ENV === 'production' && !txid) return json(res, 409, { ok: false, verified: false, error: 'PI_TRANSACTION_ID_REQUIRED' });
      if (txid) {
        const existingTx = await paymentLedgerRepo.findByTxid(txid);
        if (existingTx?.paymentId && existingTx.paymentId !== paymentId) return json(res, 409, { ok: false, verified: false, error: 'PI_TRANSACTION_ALREADY_USED' });
      }

      let updated;
      try {
        updated = await markDurableOrderPaymentVerified(order.id, paymentId, txid || undefined);
      } catch (error) {
        if (error instanceof Error && error.message === 'PI_TXID_REPLAY_CONFLICT') {
          return json(res, 409, { ok: false, verified: false, error: 'PI_TRANSACTION_ALREADY_USED', message: 'This Pi transaction ID is already bound to another order.' });
        }
        if (error instanceof Error && error.message === 'PI_PAYMENT_ID_REPLAY_CONFLICT') {
          const latest = (await listDurableOrders()).find((candidate) =>
            String(candidate.piPaymentId || '').trim() === paymentId
          );
          if (
            latest?.id === order.id &&
            latest.serverVerified === true &&
            (!txid || !latest.piTxid || String(latest.piTxid).trim() === txid)
          ) {
            return json(res, 200, {
              ok: true,
              verified: true,
              duplicate: true,
              order: latest,
              serverAuthoritative: true,
              escrowStatus: latest.escrowStatus,
              pstpStatus: latest.pstpStatus,
              paymentLedger: await paymentLedgerRepo.findByPaymentId(paymentId)
            });
          }
          return json(res, 409, { ok: false, verified: false, error: 'PI_PAYMENT_ALREADY_USED' });
        }
        if (error instanceof Error && error.message === 'ORDER_WRITE_CONFLICT') {
          const latest = await getDurableOrder(order.id);
          if (
            latest?.serverVerified === true &&
            String(latest.piPaymentId || '').trim() === paymentId &&
            (!txid || !latest.piTxid || String(latest.piTxid).trim() === txid)
          ) {
            return json(res, 200, {
              ok: true,
              verified: true,
              duplicate: true,
              order: latest,
              serverAuthoritative: true,
              escrowStatus: latest.escrowStatus,
              pstpStatus: latest.pstpStatus,
              paymentLedger: await paymentLedgerRepo.findByPaymentId(paymentId)
            });
          }
          return json(res, 409, {
            ok: false,
            verified: false,
            error: 'ORDER_WRITE_CONFLICT',
            currentStatus: latest?.pstpStatus || null,
            message: 'Order changed while payment verification was being committed. Refresh and retry only if the payment is not already verified.'
          });
        }
        throw error;
      }
      if (!updated) return json(res, 404, { ok: false, verified: false, error: 'ORDER_NOT_FOUND' });
      const ledger = await reconcileVerifiedOrderPaymentLedger(updated, paymentLedgerRepo);
      await pstpAuditRepo.appendLog({ orderId: order.id, paymentId, actor: 'system', actorRole: 'system', action: 'PAYMENT_SERVER_VERIFIED', details: `Pi payment server-verified (${verification.source}); PSTP escrow protection activated.`, ipAddress: 'server', deviceInfo: 'PiNova PSTP Payment Verification Service' });
      return json(res, 200, { ok: true, verified: true, escrowStatus: updated?.escrowStatus, pstpStatus: updated?.pstpStatus, order: updated, paymentLedger: ledger });
    }


    if (req.method === 'PATCH' && path.endsWith('/fulfillment')) {
      const orderId = path.slice(0, -'/fulfillment'.length).replace(/\/$/, '');
      const order = await getDurableOrder(orderId);
      if (!order) return json(res, 404, { ok: false, error: 'ORDER_NOT_FOUND' });

      const merchant = await getApprovedActiveMerchant(user);
      if (!merchant) {
        return json(res, 403, { ok: false, error: 'ACTIVE_VERIFIED_MERCHANT_REQUIRED' });
      }
      const merchantUsername = normalizeUsername(merchant.pioneerUsername);
      if (!sellerOrderView(order, merchantUsername)) {
        return json(res, 403, { ok: false, error: 'SELLER_ORDER_OWNERSHIP_REQUIRED' });
      }
      if (!isSingleSellerOrder(order)) {
        return json(res, 409, {
          ok: false,
          error: 'MIXED_SELLER_ORDER_REQUIRES_SPLIT_FULFILLMENT',
          message: 'Shared order-level fulfillment is disabled for mixed-seller checkouts until per-seller shipment tracking is supported.'
        });
      }
      if (order.serverVerified !== true) {
        return json(res, 409, { ok: false, error: 'ORDER_PAYMENT_NOT_SERVER_VERIFIED' });
      }

      const body = await readJson(req);
      const nextStatus = String(body.pstpStatus || '').trim() as PstpOrderStatus;
      if (!isAllowedSellerTransition(order.pstpStatus, nextStatus)) {
        return json(res, 409, {
          ok: false,
          error: 'INVALID_SELLER_LIFECYCLE_TRANSITION',
          from: order.pstpStatus,
          to: nextStatus,
          allowedNext: []
        });
      }

      const carrier = String(body.carrier || '').trim();
      const trackingNumber = String(body.trackingNumber || '').trim();

      if (nextStatus === 'Shipped' && (!carrier || !trackingNumber)) {
        return json(res, 400, { ok: false, error: 'CARRIER_AND_TRACKING_REQUIRED_FOR_SHIPMENT' });
      }

      const timestamp = new Date().toISOString();
      const escrowStatus =
        nextStatus === 'Delivered'
          ? 'delivered'
          : nextStatus === 'Shipped' || nextStatus === 'In Transit' || nextStatus === 'Out for Delivery'
            ? 'shipped'
            : 'in_escrow';

      let updated;
      try {
        updated = await saveDurableOrder({
          ...order,
          pstpStatus: nextStatus,
          escrowStatus,
          ...(carrier ? { carrier } : {}),
          ...(trackingNumber ? { trackingNumber } : {}),
          updatedAt: timestamp,
          timeline: [
            ...(Array.isArray(order.timeline) ? order.timeline : []),
            {
              status: nextStatus,
              timestamp,
              actor: user.username,
              actorRole: 'seller',
              note: String(body.note || 'Seller advanced fulfillment to ' + nextStatus + '.'),
            },
          ],
        });
      } catch (error) {
        if (error instanceof Error && error.message === 'ORDER_WRITE_CONFLICT') {
          const latest = await getDurableOrder(order.id);
          return json(res, 409, {
            ok: false,
            error: 'ORDER_WRITE_CONFLICT',
            currentStatus: latest?.pstpStatus || null,
            message: 'Order changed while this seller transition was being processed. Refresh and retry from the current lifecycle state.'
          });
        }
        throw error;
      }

      await pstpAuditRepo.appendLog({
        orderId: order.id,
        paymentId: order.piPaymentId,
        actor: user.username,
        actorRole: 'seller',
        action: 'SELLER_FULFILLMENT_' + nextStatus.toUpperCase().replace(/\s+/g, '_'),
        details: 'Server-authorized seller lifecycle transition: ' + order.pstpStatus + ' -> ' + nextStatus + '.',
        ipAddress: 'server',
        deviceInfo: 'PiNova Seller Fulfillment API'
      });

      // Keep the fulfillment response seller-scoped too. Returning the raw
      // updated order here would bypass the redaction applied by sellerOrderView
      // on GET and disclose other merchants' line items and checkout-wide totals.
      const sellerScopedUpdatedOrder = sellerOrderView(updated, merchantUsername);
      if (!sellerScopedUpdatedOrder) {
        return json(res, 403, { ok: false, error: 'SELLER_ORDER_OWNERSHIP_REQUIRED' });
      }

      return json(res, 200, {
        ok: true,
        order: sellerScopedUpdatedOrder,
        serverAuthoritative: true,
        escrowStatus: sellerScopedUpdatedOrder.escrowStatus,
        pstpStatus: sellerScopedUpdatedOrder.pstpStatus
      });
    }

    if (req.method === 'POST' && path.endsWith('/confirm-receipt')) {
      const orderId = path.slice(0, -'/confirm-receipt'.length).replace(/\/$/, '');
      const order = await getDurableOrder(orderId);
      if (!order) return json(res, 404, { ok: false, error: 'ORDER_NOT_FOUND' });
      if (order.buyerUsername !== user.username && !(user.roles || []).includes('PLATFORM_ADMIN')) {
        return json(res, 403, { ok: false, error: 'BUYER_ORDER_OWNERSHIP_REQUIRED' });
      }
      if (order.serverVerified !== true) {
        return json(res, 409, { ok: false, error: 'ORDER_PAYMENT_NOT_SERVER_VERIFIED' });
      }
      if (order.pstpStatus !== 'Delivered') {
        return json(res, 409, {
          ok: false,
          error: 'RECEIPT_CONFIRMATION_REQUIRES_VERIFIED_DELIVERY',
          currentStatus: order.pstpStatus
        });
      }

      const timestamp = new Date().toISOString();
      let updated;
      try {
        updated = await saveDurableOrder({
          ...order,
          pstpStatus: 'Completed',
          escrowStatus: 'released',
          updatedAt: timestamp,
          timeline: [
            ...(Array.isArray(order.timeline) ? order.timeline : []),
            {
              status: 'Buyer Confirmation',
              timestamp,
              actor: user.username,
              actorRole: 'buyer',
              note: 'Buyer confirmed receipt after server-recorded delivery; PSTP escrow release authorized.'
            },
            {
              status: 'Completed',
              timestamp,
              actor: 'system',
              actorRole: 'system',
              note: 'Order completed and PSTP escrow released after buyer confirmation.'
            }
          ],
        });
      } catch (error) {
        if (error instanceof Error && error.message === 'ORDER_WRITE_CONFLICT') {
          const latest = await getDurableOrder(order.id);
          if (latest?.pstpStatus === 'Completed' && latest?.escrowStatus === 'released') {
            return json(res, 200, { ok: true, duplicate: true, order: latest, serverAuthoritative: true, escrowStatus: latest.escrowStatus, pstpStatus: latest.pstpStatus });
          }
          return json(res, 409, {
            ok: false,
            error: 'ORDER_WRITE_CONFLICT',
            currentStatus: latest?.pstpStatus || null,
            message: 'Order changed while receipt confirmation was being processed. Refresh and retry from the current lifecycle state.'
          });
        }
        throw error;
      }

      await pstpAuditRepo.appendLog({
        orderId: order.id,
        paymentId: order.piPaymentId,
        actor: user.username,
        actorRole: 'buyer',
        action: 'BUYER_RECEIPT_CONFIRMED_ESCROW_RELEASED',
        details: 'Buyer confirmed receipt after server-verified Delivered state; escrow released and order completed.',
        ipAddress: 'server',
        deviceInfo: 'PiNova PSTP Receipt Confirmation'
      });

      return json(res, 200, {
        ok: true,
        order: updated,
        serverAuthoritative: true,
        escrowStatus: updated.escrowStatus,
        pstpStatus: updated.pstpStatus
      });
    }

    if (req.method === 'POST' && !path) {
      const body = await readJson(req);
      if (!Array.isArray(body.items) || body.items.length === 0) return json(res, 400, { ok: false, error: 'ORDER_ITEMS_REQUIRED' });
      const key = idempotencyKey(req);
      if (!key) return json(res, 400, { ok: false, error: 'IDEMPOTENCY_KEY_REQUIRED' });
      if (key.length > 200) return json(res, 400, { ok: false, error: 'INVALID_IDEMPOTENCY_KEY' });

      try {
        const items: OrderItem[] = [];
        let subtotalPi = 0;
        let discountPi = 0;
        let shippingPi = 0;
        const promoCode = String(body.promoCode || '').trim().toUpperCase();
        const physicalReservations = new Map<string, number>();
        for (const input of body.items) {
          const productId = String(input?.productId || '').trim();
          const quantity = Number.isInteger(input?.quantity) ? Number(input.quantity) : 0;
          if (!productId || quantity < 1) throw new Error('INVALID_ORDER_ITEM');
          const product = await getDurableProduct(productId);
          if (!product || product.isActive !== true || product.isDeleted === true) throw new Error(`PRODUCT_NOT_AVAILABLE:${productId}`);
          if (product.fulfillmentType !== 'digital_download' && product.fulfillmentType !== 'instant_key') physicalReservations.set(productId, (physicalReservations.get(productId) || 0) + quantity);
          const requestedVariantId = input?.customDetails?.variant?.id || input?.selectedVariant;
          let canonicalVariant: any = undefined;
          let variantDeltaPi = 0;
          if (requestedVariantId) {
            canonicalVariant = Array.isArray(product.variants)
              ? product.variants.find((candidate) => candidate.id === requestedVariantId)
              : undefined;
            if (!canonicalVariant) throw new Error(`PRODUCT_VARIANT_NOT_AVAILABLE:${productId}`);
            variantDeltaPi = Number(canonicalVariant.priceDeltaPi || 0);
          }
          const discountPercent = Number(product.discountPercent || 0);
          const discountMultiplier = Number.isFinite(discountPercent) && discountPercent > 0
            ? Math.max(0, 1 - discountPercent / 100)
            : 1;
          const canonicalUnitPricePi = (product.pricePi * discountMultiplier) + variantDeltaPi;
          subtotalPi += canonicalUnitPricePi * quantity;
          // Preserve buyer-entered fulfillment details, but replace the entire
          // variant object with the canonical server product variant. If no
          // variant was selected, discard any client-supplied variant pricing.
          const safeCustomDetails = input?.customDetails && typeof input.customDetails === 'object'
            ? { ...input.customDetails }
            : {};
          delete safeCustomDetails.variant;
          if (canonicalVariant) safeCustomDetails.variant = canonicalVariant;
          items.push({
            product,
            quantity,
            ...(canonicalVariant ? { selectedVariant: canonicalVariant.id } : {}),
            ...(Object.keys(safeCustomDetails).length ? { customDetails: safeCustomDetails } : {})
          });
        }

        if (promoCode) {
          const apps = await listDurableVendorApplications();
          const nowMs = Date.now();
          const promoOwners = apps.filter((app:any) =>
            app?.status === 'APPROVED' &&
            app?.verificationStatus === 'Verified' &&
            app?.sellerStatus === 'Active' &&
            Array.isArray(app?.promos)
          );
          const matches = promoOwners.flatMap((app:any) =>
            app.promos.filter((promo:any) =>
              promo?.active === true &&
              String(promo.code || '').toUpperCase() === promoCode &&
              Date.parse(promo.expiresAt) > nowMs
            ).map((promo:any) => ({ promo, sellerUsername: String(app.pioneerUsername) }))
          );
          if (matches.length === 0) throw new Error('INVALID_OR_EXPIRED_PROMO');
          const match = matches[0];
          const eligibleSubtotal = items.reduce((sum, item) => {
            if (item.product.sellerId !== match.sellerUsername) return sum;
            const canonicalVariant = Array.isArray(item.product.variants)
              ? item.product.variants.find((variant) => variant.id === item.selectedVariant)
              : undefined;
            const variantDelta = Number(canonicalVariant?.priceDeltaPi || 0);
            const discountPercent = Number(item.product.discountPercent || 0);
            const discountMultiplier = Number.isFinite(discountPercent) && discountPercent > 0
              ? Math.max(0, 1 - discountPercent / 100)
              : 1;
            return sum + ((item.product.pricePi * discountMultiplier) + variantDelta) * item.quantity;
          }, 0);
          if (eligibleSubtotal < Number(match.promo.minPurchasePi)) throw new Error('PROMO_MINIMUM_SPEND_NOT_MET');
          discountPi = Math.min(eligibleSubtotal, eligibleSubtotal * (Number(match.promo.discountPercent) / 100));
        }
        const isPhysicalOrder = items.some((item) => item.product.category === 'physical');
        shippingPi = isPhysicalOrder ? 2.5 : 0;
        const totalPi = Math.max(0, subtotalPi - discountPi + shippingPi);
        const now = new Date().toISOString();
        const order: Order = {
          id: `ord_${Date.now()}_${randomBytes(6).toString('hex')}`,
          buyerUsername: user.username,
          items,
          totalPi,
          ...(promoCode ? { promoCode, discountPi, subtotalPi, shippingPi } : {}),
          escrowStatus: 'payment_pending',
          pstpStatus: 'Pending Payment',
          createdAt: now,
          updatedAt: now,
          timeline: [{ status: 'Pending Payment', timestamp: now, actor: user.username, actorRole: 'buyer', note: 'Order created; awaiting authoritative Pi payment verification.' }],
          serverVerified: false,
          securityFlag: false,
        };

        const result = await createDurableOrderWithIdempotency(
          order,
          [...physicalReservations.entries()].map(([id, quantity]) => ({ id, quantity })),
          `${user.username}:orders:${key}`,
          'order-create:v1',
          requestHash(body)
        );
        if (result.status === 'RESOLVED') return json(res, 200, result.cachedResult);
        if (result.status === 'CONFLICT') return json(res, 409, { ok: false, error: 'IDEMPOTENCY_KEY_PAYLOAD_CONFLICT' });
        const response = { ok: true, order: result.order };
        return json(res, 201, response);
      } catch (error) {
        return json(res, 409, { ok: false, error: error instanceof Error ? error.message : 'ORDER_CREATE_FAILED' });
      }
    }

    if (req.method === 'PATCH' && path) {
      const order = await getDurableOrder(path);
      if (!order) return json(res, 404, { ok: false, error: 'ORDER_NOT_FOUND' });
      const roles = user.roles || [];
      if (!canViewOrder(order, user.username, roles)) return json(res, 403, { ok: false, error: 'ORDER_ACCESS_DENIED' });
      const body = await readJson(req);
      const nextStatus = body.pstpStatus as PstpOrderStatus;
      const sellerLifecycleStatuses: PstpOrderStatus[] = [
        'Seller Accepted', 'Preparing Order', 'Packed', 'Shipped',
        'In Transit', 'Out for Delivery', 'Delivered', 'Completed'
      ];
      if (sellerLifecycleStatuses.includes(nextStatus)) {
        return json(res, 403, { ok: false, error: 'SELLER_LIFECYCLE_REQUIRES_FULFILLMENT_OR_CARRIER_EVIDENCE' });
      }
      const allowedBuyerStatuses: PstpOrderStatus[] = ['Cancelled', 'Refund Requested', 'Disputed'];
      if (!allowedBuyerStatuses.includes(nextStatus)) {
        return json(res, 403, { ok: false, error: 'ORDER_STATUS_CHANGE_NOT_ALLOWED' });
      }
      if (!isAllowedOrderTransition(order.pstpStatus, nextStatus)) {
        return json(res, 409, { ok: false, error: 'INVALID_ORDER_LIFECYCLE_TRANSITION', from: order.pstpStatus, to: nextStatus });
      }

      // Buyer Confirmation and Completed are authoritative lifecycle outcomes.
      // They can only be reached through their dedicated server-controlled paths.
      if (nextStatus === 'Buyer Confirmation' || nextStatus === 'Completed') {
        return json(res, 409, {
          ok: false,
          error: nextStatus === 'Completed'
            ? 'ORDER_COMPLETION_REQUIRES_RECEIPT_CONFIRMATION'
            : 'RECEIPT_CONFIRMATION_REQUIRES_VERIFIED_DELIVERY',
          currentStatus: order.pstpStatus,
          message: nextStatus === 'Completed'
            ? 'Use the confirm-receipt endpoint after server-recorded Delivered status.'
            : 'Use the confirm-receipt endpoint after server-recorded Delivered status.'
        });
      }

      // Buyer-initiated exception states are also lifecycle-gated.
      // They cannot be opened after completion/release, and a dispute/refund
      // cannot be fabricated before an authoritative payment exists.
      if (nextStatus === 'Refund Requested' || nextStatus === 'Disputed') {
        if (order.pstpStatus === 'Completed' || order.escrowStatus === 'released') {
          return json(res, 409, {
            ok: false,
            error: 'ORDER_EXCEPTION_NOT_ALLOWED_AFTER_COMPLETION',
            currentStatus: order.pstpStatus,
            escrowStatus: order.escrowStatus
          });
        }
        if (order.serverVerified !== true) {
          return json(res, 409, {
            ok: false,
            error: 'ORDER_PAYMENT_NOT_SERVER_VERIFIED'
          });
        }
      }

      if (nextStatus === 'Cancelled' && order.serverVerified === true) {
        return json(res, 409, {
          ok: false,
          error: 'PAID_ORDER_CANCELLATION_REQUIRES_REFUND_FLOW',
          currentStatus: order.pstpStatus
        });
      }

      // Escrow state is server-controlled; never trust a client-supplied escrowStatus.
      const escrowStatus = order.escrowStatus;
      const timestamp = new Date().toISOString();
      const updated = await saveDurableOrder({
        ...order,
        pstpStatus: nextStatus,
        escrowStatus,
        updatedAt: timestamp,
        timeline: [
          ...order.timeline,
          {
            status: nextStatus,
            timestamp,
            actor: user.username,
            actorRole: roles.includes('PLATFORM_ADMIN') ? 'admin' : 'buyer',
            note: String(body.note || ''),
          },
        ],
      });
      return json(res, 200, { ok: true, order: updated });
    }

    return json(res, 405, { ok: false, error: 'METHOD_NOT_ALLOWED' });
  } catch (error) {
    console.error('[orders-api]', error);
    return json(res, 400, { ok: false, error: error instanceof Error ? error.message : 'ORDER_API_FAILED' });
  }
}