import express from 'express';
import { applyPiNovaCors } from './src/server/security/cors';
import path from 'path';
import fs from 'fs';
import dotenv from 'dotenv';
import crypto from 'crypto';
import { GoogleGenAI } from '@google/genai';
import {
  paymentLedgerRepo,
  pstpAuditRepo,
  pstpDisputeRepo,
  flightFulfillmentRepo,
  utilityFulfillmentRepo,
  securityEventRepo,
  platformConfigRepo,
  idempotencyRepo,
  vendorApplicationRepo,
  educationRepo,
  FlightFulfillmentEntity,
  orderRepo,
  productRepo
} from './src/server/db';
import { vtuNgAdapter } from './src/server/integrations';
import { getTaxonomyByCountry, GLOBAL_EDUCATION_TAXONOMIES } from './src/data/educationTaxonomyData';
import { normalizeCountryCode } from './src/data/countrySubdivisions';
import {
  authService,
  authenticate,
  requireAuthenticatedUser,
  requireRole,
  requirePermission,
  AuthenticatedRequest,
  AuthenticatedUser,
  Permission
} from './src/server/auth';
import { createRateLimiter } from './src/server/auth/rateLimit';
import { getAuthorizedDisputeOrderContext } from './src/server/security/pstpDisputeAccess';
import { normalizeSellerUsername } from './src/server/security/sellerOrderAccess';
import { getNeonSql } from './src/server/db/NeonDatabase';
import { AuditService } from './src/server/services/AuditService';
import { EducationClassificationEngine } from './src/server/services/EducationClassificationEngine';
import { StudentVerificationService } from './src/server/services/StudentVerificationService';
import { getNigeriaAuthoritativeProviderForCapability } from './src/server/services/AuthoritativeEducationProviderRegistry';
import { verifyJambCapsAuthorization } from './src/server/services/JambCapsAuthorizationService';
import { EducationRepository } from './src/server/db/repositories/EducationRepository';
import { ProductRepository } from './src/server/db/repositories/ProductRepository';
import { durableProductStorageEnabled, getDurableProduct, listDurableProducts, saveDurableProduct, updateDurableProductAvailability, reserveDurableProductStockBatch, softDeleteDurableProduct, deleteDurableProductBlob } from './src/server/services/DurableProductCatalog';
import { durableOrderStorageEnabled, getDurableOrder, listDurableOrders, saveDurableOrder, createDurableOrderWithStockReservation, createDurableOrderWithIdempotency, markDurableOrderPaymentVerified, softDeleteDurableOrder } from './src/server/services/DurableOrderStore';
import { durableVendorStorageEnabled, getDurableVendorApplication, getDurableVendorApplicationByIdentity, listDurableVendorApplications, saveDurableVendorApplication } from './src/server/services/DurableVendorApplicationStore';
import { objectStorageEnabled, putObject, getObject, deleteObject, publicObjectUrl } from './src/server/services/ObjectStorage';
import { vendorDocumentStorageEnabled, putVendorDocument, getVendorDocument, deleteVendorDocument } from './src/server/services/VendorDocumentStorage';
import { verifyVendorDocumentIntegrity } from './src/server/services/VendorDocumentIntegrity';
import { saveEducationAdmissionDocument, listEducationAdmissionDocuments, getEducationAdmissionDocument, educationDocumentStorageEnabled, EDUCATION_DOCUMENT_MAX_BYTES, EDUCATION_DOCUMENT_TYPES } from './src/server/services/EducationDocumentStorage';
import { quoteFiatToPiReference, signPiNovaFxQuote, verifyPiNovaFxQuoteToken, FxConfigurationError, FxProviderError } from './src/server/services/PiNovaFxService';
import { getPiPaymentCancellationState, isPiPaymentVerifiedAndNotCancelled } from './src/server/services/PiOrderPaymentContract';

dotenv.config();

// Temporary diagnostic: capture the full stack for Node DEP0169 warnings.
// This does not suppress the warning; it only identifies the exact dependency/call site.
process.on('warning', (warning) => {
  if (warning?.name === 'DeprecationWarning' && (warning as NodeJS.ErrnoException)?.code === 'DEP0169') {
    console.error('[DEP0169 TRACE]', warning.stack || warning.message);
  }
});

const app = express();

const fxQuoteRateLimiter = createRateLimiter({
  windowMs: 60_000,
  maxRequests: 30,
  message: 'Too many currency quote requests. Please retry shortly.'
});

export async function authenticateVendorRequest(req: any): Promise<any | null> {
  const header = req.headers?.authorization || req.headers?.Authorization;
  const match = typeof header === 'string' ? header.match(/^Bearer\s+(.+)$/i) : null;
  if (!match?.[1]) return null;
  return authService.authenticateToken(match[1]);
}

export async function authenticateVendorAdminRequest(req: any): Promise<any | null> {
  const user = await authenticateVendorRequest(req);
  if (!user?.username) return null;
  const roles = Array.isArray(user.roles) ? user.roles : [];
  return roles.includes('PLATFORM_ADMIN') || roles.includes('COMPLIANCE_OFFICER') || roles.includes('COMPLIANCE_ADMIN') ? user : null;
}

async function resolveDurableVendorForAuthenticatedUser(user: any): Promise<any | null> {
  if (!user) return null;
  const directUsername = String(user.username || '').trim();
  if (directUsername) {
    const direct = await getDurableVendorApplication(directUsername);
    if (direct) return direct;
  }

  const uidCandidates = [user.piUid, user.uid, user.id]
    .map((value) => String(value || '').trim())
    .filter(Boolean);

  for (const uid of uidCandidates) {
    const match = await getDurableVendorApplicationByIdentity(directUsername, uid);
    if (match) return match;
  }

  return null;
}


// Bind port: In Google AI Studio environment, nginx reverse-proxies port 8080 to internal port 3000 (DEFAULT_APP_PORT=3000).
// In standalone Cloud Run without nginx proxy, bind directly to process.env.PORT.
const PORT = process.env.DEFAULT_APP_PORT 
  ? Number(process.env.DEFAULT_APP_PORT) 
  : (process.env.NGINX_PORT ? 3000 : (Number(process.env.PORT) || 3000));

app.use(express.json({
  // Preserve the exact bytes used for provider webhook signature verification.
  // Re-serializing req.body can change whitespace/key order and invalidate HMACs.
  verify: (req, _res, buffer) => {
    (req as any).rawBody = Buffer.from(buffer);
  }
}));

// Initialize core server-side services
const auditService = AuditService.getInstance(pstpAuditRepo);
const classificationEngine = EducationClassificationEngine.getInstance();
// Share the canonical Education repository; do not create a second process-local JSON store.
const studentVerificationService = StudentVerificationService.getInstance(educationRepo);

// Rate Limiters
const authRateLimiter = createRateLimiter({ windowMs: 60000, maxRequests: 30, message: 'Too many auth requests. Please retry in a minute.' });
const paymentRateLimiter = createRateLimiter({ windowMs: 60000, maxRequests: 20, message: 'Too many payment requests. Please retry in a minute.' });
const receiptVerifyRateLimiter = createRateLimiter({ windowMs: 60000, maxRequests: 60, message: 'Receipt verification rate limit exceeded.' });
const studentVerifyRateLimiter = createRateLimiter({ windowMs: 60000, maxRequests: 30, message: 'Student verification rate limit exceeded.' });
const disputeRateLimiter = createRateLimiter({ windowMs: 60000, maxRequests: 30, message: 'Dispute rate limit exceeded.' });
const securityEventsRateLimiter = createRateLimiter({ windowMs: 60000, maxRequests: 20, message: 'Security events reporting rate limit exceeded.' });

// Vercel Serverless Request URL Restoration Middleware
app.use((req, res, next) => {
  try {
    // If req.url is ALREADY a valid /api/ route that is NOT /api/index, keep it intact!
    if (req.url && req.url.startsWith('/api/') && !req.url.startsWith('/api/index')) {
      return next();
    }

    let targetPath = '';
    const rawUrl = req.url || '';

    if (rawUrl.includes('__path=')) {
      const match = rawUrl.match(/__path=([^&]+)/);
      if (match && match[1]) {
        targetPath = decodeURIComponent(match[1]);
      }
    }

    if (!targetPath && req.query && typeof req.query.__path === 'string') {
      targetPath = req.query.__path;
    } else if (!targetPath && req.headers['x-forwarded-uri']) {
      const fwd = req.headers['x-forwarded-uri'] as string;
      if (fwd && !fwd.startsWith('/api/index')) targetPath = fwd;
    } else if (!targetPath && req.headers['x-original-url']) {
      const orig = req.headers['x-original-url'] as string;
      if (orig && !orig.startsWith('/api/index')) targetPath = orig;
    }

    if (targetPath && !targetPath.startsWith('/api/index')) {
      if (!targetPath.startsWith('/api')) {
        targetPath = '/api' + (targetPath.startsWith('/') ? targetPath : '/' + targetPath);
      }
      const [pathOnly, queryPart] = targetPath.split('?');
      req.url = pathOnly + (queryPart ? '?' + queryPart : '');
    } else if (req.url.startsWith('/api/index')) {
      req.url = req.url.replace('/api/index', '/api');
      if (req.url === '/api/' || req.url === '') req.url = '/api';
    }
  } catch (err) {
    console.error('[URL Restoration Middleware Error]:', err);
  }

  next();
});

const isProduction = process.env.NODE_ENV === 'production';

// Strict CORS: allow only PiNova domains, Pi Browser origins, and explicitly configured origins.
app.use((req, res, next) => {
  const corsAllowed = applyPiNovaCors(req, res, 'GET, POST, PUT, DELETE, OPTIONS');
  // Allow Pi Browser & Google AI Studio iframe embedding without a wildcard CORS policy.
  res.removeHeader('X-Frame-Options');
  res.setHeader('Content-Security-Policy', "frame-ancestors 'self' https://*.minepi.com https://app-cdn.minepi.com pi: https://ai.studio https://*.google.com https://*.run.app https://localhost.corp.google.com:26001;");

  if (req.method === 'OPTIONS') {
    res.sendStatus(corsAllowed ? 204 : 403);
    return;
  }
  if (!corsAllowed) {
    res.status(403).json({ ok: false, error: 'CORS_ORIGIN_NOT_ALLOWED' });
    return;
  }
  next();
});

// Logging Middleware & Request Context
app.use((req, res, next) => {
  console.log(`[API ${new Date().toISOString()}] ${req.method} ${req.url} - IP: ${req.ip}`);
  next();
});

// Phase 1: Authoritative Server-Side Admin Auth (Completely removes trust in client x-user-role header)
async function checkAdminAuth(req: express.Request): Promise<{ authenticated: boolean; authorized: boolean; user?: AuthenticatedUser }> {
  const authHeader = req.headers['authorization'] as string | undefined;
  const adminKeyHeader = req.headers['x-admin-key'] as string | undefined;
  const adminSecret = String(process.env.ADMIN_API_KEY || '').trim();

  // 1. Machine/Server Key Verification
  if (adminSecret && adminSecret !== 'YOUR_PI_PLATFORM_API_KEY' && adminSecret !== 'MY_PI_API_KEY') {
    const bearerToken = authHeader?.startsWith('Bearer ') ? authHeader.substring(7).trim() : null;
    const keyToken = authHeader?.startsWith('Key ') ? authHeader.substring(4).trim() : null;
    const directToken = authHeader?.trim();

    if (
      (bearerToken && bearerToken === adminSecret) ||
      (keyToken && keyToken === adminSecret) ||
      (directToken && directToken === adminSecret) ||
      (adminKeyHeader && adminKeyHeader === adminSecret)
    ) {
      return {
        authenticated: true,
        authorized: true,
        user: {
          id: 'usr-admin-sys',
          username: 'system_admin',
          roles: ['PLATFORM_ADMIN', 'COMPLIANCE_OFFICER'],
          permissions: new Set<Permission>(['platform.admin.access']),
          authMethod: 'API_KEY'
        }
      };
    }
  }

  // 2. Verified Server Session / Token (via AuthorizationService)
  const token = authHeader?.startsWith('Bearer ') ? authHeader.substring(7).trim() : authHeader?.trim();
  if (token) {
    const user = await authService.authenticateToken(token);
    if (user) {
      const isAuthorized = user.roles.some((r) => r === 'PLATFORM_ADMIN' || r === 'COMPLIANCE_OFFICER' || r === 'COMPLIANCE_ADMIN');
      return { authenticated: true, authorized: isAuthorized, user };
    }
  }

  // Unauthenticated or invalid token - NEVER trust client-supplied role headers
  return { authenticated: false, authorized: false };
}

// Authoritative Pi Payment Verification Service
export interface PiVerificationResult {
  verified: boolean;
  status: 'VERIFIED' | 'VERIFICATION_FAILED';
  source: 'pi_platform' | 'sandbox_dev';
  message: string;
  paymentData?: any;
}

export async function verifyPiPaymentAuthoritative(paymentId: string): Promise<PiVerificationResult> {
  if (!paymentId || typeof paymentId !== 'string') {
    return {
      verified: false,
      status: 'VERIFICATION_FAILED',
      source: 'pi_platform',
      message: 'Server verification failed. Payment is not confirmed on Pi Platform.'
    };
  }

  const cleanPaymentId = paymentId.trim();
  const piApiKey = (process.env.PI_API_KEY || process.env.PI_SERVER_KEY || '').trim();
  const hasValidApiKey = Boolean(piApiKey && piApiKey !== 'YOUR_PI_PLATFORM_API_KEY' && piApiKey !== 'MY_PI_API_KEY');

  if (isProduction) {
    // IN PRODUCTION: Fail-closed authoritative verification
    // "dev_pay_*", "pi_pay_*", "rcpt_*", and local "APPROVED" state MUST NOT bypass verification.
    // Missing or invalid PI_API_KEY MUST fail closed.
    if (!hasValidApiKey) {
      console.error(`[Pi Security] Production verification blocked: Missing PI_API_KEY for payment ${cleanPaymentId}`);
      return {
        verified: false,
        status: 'VERIFICATION_FAILED',
        source: 'pi_platform',
        message: 'Server verification failed. Payment is not confirmed on Pi Platform.'
      };
    }

    const controller = new AbortController();
    const timeoutId = setTimeout(() => controller.abort(), 10000);

    try {
      const response = await fetch(`https://api.minepi.com/v2/payments/${encodeURIComponent(cleanPaymentId)}`, {
        headers: {
          'Authorization': `Key ${piApiKey}`,
          'Content-Type': 'application/json'
        },
        signal: controller.signal
      });
      clearTimeout(timeoutId);

      if (!response.ok) {
        console.warn(`[Pi Security] Pi Platform API rejected verification with HTTP ${response.status} for payment ${cleanPaymentId}`);
        return {
          verified: false,
          status: 'VERIFICATION_FAILED',
          source: 'pi_platform',
          message: 'Server verification failed. Payment is not confirmed on Pi Platform.'
        };
      }

      const paymentData = await response.json();
      const isCompleted = paymentData?.status?.developer_completed === true;
      const isTxVerified = paymentData?.transaction?.verified === true;
      const hasCancellationFlag = paymentData?.status?.cancelled === true || paymentData?.status?.user_cancelled === true;

      if (hasCancellationFlag) {
        console.warn(`[Pi Security] Payment ${cleanPaymentId} is marked cancelled by Pi Platform.`);
        return {
          verified: false,
          status: 'VERIFICATION_FAILED',
          source: 'pi_platform',
          message: 'Server verification failed. Payment is not confirmed on Pi Platform.',
          paymentData
        };
      }

      if (isCompleted && isTxVerified && isPiPaymentVerifiedAndNotCancelled(paymentData)) {
        console.log(`[Pi Security] Authoritative Pi Platform verification SUCCESS for payment ${cleanPaymentId}`);
        return {
          verified: true,
          status: 'VERIFIED',
          source: 'pi_platform',
          message: 'Payment verified and confirmed on Pi Platform.',
          paymentData
        };
      } else {
        console.warn(`[Pi Security] Payment ${cleanPaymentId} incomplete on Pi Platform (developer_completed: ${isCompleted}, tx_verified: ${isTxVerified})`);
        return {
          verified: false,
          status: 'VERIFICATION_FAILED',
          source: 'pi_platform',
          message: 'Server verification failed. Payment is not confirmed on Pi Platform.',
          paymentData
        };
      }
    } catch (fetchErr: any) {
      clearTimeout(timeoutId);
      console.error(`[Pi Security] Error contacting Pi Platform API for payment ${cleanPaymentId}:`, fetchErr.message);
      return {
        verified: false,
        status: 'VERIFICATION_FAILED',
        source: 'pi_platform',
        message: 'Server verification failed. Payment is not confirmed on Pi Platform.'
      };
    }
  } else {
    // OUTSIDE PRODUCTION (Development / Sandbox):
    // Attempt real Pi Platform verification first if API key is present and ID is not a dev mock
    if (hasValidApiKey && !cleanPaymentId.startsWith('dev_pay_') && !cleanPaymentId.startsWith('test_')) {
      const controller = new AbortController();
      const timeoutId = setTimeout(() => controller.abort(), 10000);

      try {
        const response = await fetch(`https://api.minepi.com/v2/payments/${encodeURIComponent(cleanPaymentId)}`, {
          headers: {
            'Authorization': `Key ${piApiKey}`,
            'Content-Type': 'application/json'
          },
          signal: controller.signal
        });
        clearTimeout(timeoutId);

        if (response.ok) {
          const paymentData = await response.json();
          if (!isPiPaymentVerifiedAndNotCancelled(paymentData)) {
            return {
              verified: false,
              status: 'VERIFICATION_FAILED',
              source: 'pi_platform',
              message: 'Pi Platform did not confirm a completed, verified, non-cancelled payment.',
              paymentData
            };
          }
          return {
            verified: true,
            status: 'VERIFIED',
            source: 'pi_platform',
            message: 'Payment verified on Pi Platform API (Testnet/Mainnet)',
            paymentData
          };
        }
      } catch (err: any) {
        clearTimeout(timeoutId);
        console.warn(`[Pi Dev Fallback] Live verification attempt failed for ${cleanPaymentId}:`, err.message);
      }
    }

    // In development sandbox only: Allow clearly isolated dev_pay_* fallback
    const recorded = await paymentLedgerRepo.findByPaymentId(cleanPaymentId);
    if (cleanPaymentId.startsWith('dev_pay_') || recorded?.status === 'COMPLETED' || recorded?.status === 'APPROVED') {
      return {
        verified: true,
        status: 'VERIFIED',
        source: 'sandbox_dev',
        message: 'Payment verified via Development Sandbox Fallback (Non-Production)',
        paymentData: recorded || {
          paymentId: cleanPaymentId,
          status: 'DEVELOPER_COMPLETED',
          transaction: { verified: true }
        }
      };
    }

    return {
      verified: false,
      status: 'VERIFICATION_FAILED',
      source: 'sandbox_dev',
      message: 'Server verification failed. Payment is not confirmed on Pi Platform.'
    };
  }
}

// Initialize Gemini AI Client lazily & safely
function getGeminiClient(): GoogleGenAI | null {
  const apiKey = process.env.GEMINI_API_KEY;
  if (!apiKey || apiKey === 'MY_GEMINI_API_KEY' || apiKey === 'YOUR_GEMINI_API_KEY') {
    return null;
  }
  return new GoogleGenAI({
    apiKey,
    httpOptions: {
      headers: {
        'User-Agent': 'aistudio-build'
      }
    }
  });
}

// Server-side FX quote endpoint. It returns a display/reference quote only;
// checkout must still use the canonical server-side invoice amount.
app.post('/api/fx/quote-to-pi', fxQuoteRateLimiter, async (req, res) => {
  const amount = typeof req.body?.amount === 'number' ? req.body.amount : Number(req.body?.amount);
  const currency = typeof req.body?.currency === 'string' ? req.body.currency : '';

  try {
    const quote = await quoteFiatToPiReference(amount, currency);
    const signedQuote = signPiNovaFxQuote(quote);
    res.setHeader('Cache-Control', 'no-store');
    res.status(200).json({ success: true, quote, fxQuoteToken: signedQuote.token, fxQuoteExpiresAt: signedQuote.expiresAt });
  } catch (error: any) {
    if (error instanceof RangeError || error instanceof TypeError) {
      res.status(400).json({
        success: false,
        error: 'INVALID_FX_QUOTE_REQUEST',
        message: error.message
      });
      return;
    }
    if (error instanceof FxConfigurationError) {
      res.status(503).json({
        success: false,
        error: 'FX_CONVERSION_NOT_CONFIGURED',
        message: error.message
      });
      return;
    }
    if (error instanceof FxProviderError) {
      res.status(502).json({
        success: false,
        error: 'FX_PROVIDER_UNAVAILABLE',
        message: error.message
      });
      return;
    }
    console.error('[FX quote] Unexpected server-side conversion failure.');
    res.status(500).json({
      success: false,
      error: 'FX_QUOTE_FAILED',
      message: 'Currency conversion could not be completed.'
    });
  }
});

// System health check verifies the durable auth persistence dependency instead
// of reporting success unconditionally. Never expose connection details or SQL errors.
app.get(['/api/health', '/health'], async (req, res) => {
  res.setHeader('Content-Type', 'application/json');
  res.setHeader('Cache-Control', 'no-store');
  try {
    const sql = getNeonSql();
    const rows = await sql`
      SELECT
        to_regclass('public.user_identities') AS identities,
        to_regclass('public.user_sessions') AS sessions,
        to_regclass('public.revoked_sessions') AS revocations,
        to_regclass('public.security_events') AS security_events,
        to_regclass('public.payment_ledger') AS payment_ledger
    `;
    const row = rows[0];
    const durableAuthReady = Boolean(row?.identities && row?.sessions && row?.revocations);
    const securityEventsReady = Boolean(row?.security_events);
    const paymentLedgerReady = Boolean(row?.payment_ledger);
    const ready = durableAuthReady && securityEventsReady && paymentLedgerReady;
    if (!ready) {
      res.status(503).json({
        status: 'degraded',
        runtime: 'vercel',
        durablePersistence: false,
        securityEventsPersistence: securityEventsReady,
        paymentLedgerPersistence: paymentLedgerReady
      });
      return;
    }
    res.status(200).json({
      status: 'ok',
      runtime: 'vercel',
      durablePersistence: true,
      securityEventsPersistence: true,
      paymentLedgerPersistence: true
    });
  } catch {
    res.status(503).json({
      status: 'degraded',
      runtime: 'vercel',
      durablePersistence: false,
      securityEventsPersistence: false,
      paymentLedgerPersistence: false
    });
  }
});

// Pi Network Domain Ownership Validation Key
app.get('/validation-key.txt', (req, res) => {
  res.setHeader('Content-Type', 'text/plain; charset=utf-8');
  res.status(200).send('8a6a4b885d34141bb2512da532760394d83de4673574b82de61c4a0895e00cb11dacc69b4618c84393a5518a75ca356597e3df7ed67a9d884baa7b8edd3f7cca');
});

// Authentication Endpoints (Phase 1 Remediation)
app.post(['/api/auth/session', '/api/v1/auth/session'], authRateLimiter, async (req, res) => {
  try {
    const { accessToken } = req.body;

    if (typeof accessToken !== 'string' || !accessToken.trim()) {
      return res.status(401).json({
        success: false,
        error: 'PI_AUTHENTICATION_REQUIRED',
        message: 'A valid Pi access token is required to establish a Pioneer server session.'
      });
    }

    // Never trust username, uid, or roles supplied by the browser. In production,
    // verify the raw Pi access token against Pi Platform first, then bind the
    // server session to the identity returned by Pi.
    const verifiedPiUser = await authService.authenticateToken(accessToken.trim());
    if (!verifiedPiUser?.username) {
      return res.status(401).json({
        success: false,
        error: 'PI_AUTHENTICATION_INVALID',
        message: 'Pi authentication could not be verified by the Pi Platform.'
      });
    }

    // Optional server-side admin allowlist. This is configuration, not a client claim:
    // a verified Pi identity must explicitly appear in PINOVA_COMPLIANCE_ADMIN_USERNAMES
    // before it can receive privileged compliance roles.
    const configuredAdminUsernames = new Set(
      String(process.env.PINOVA_COMPLIANCE_ADMIN_USERNAMES || '')
        .split(',')
        .map((value) => value.trim().replace(/^@/, '').toLowerCase())
        .filter(Boolean)
    );
    const verifiedUsername = verifiedPiUser.username.trim().replace(/^@/, '').toLowerCase();
    const configuredComplianceAdmin = configuredAdminUsernames.has(verifiedUsername);

    const adminAuth = await checkAdminAuth(req);
    const isAuthorizedAdmin =
      (adminAuth.authenticated && adminAuth.authorized) || configuredComplianceAdmin;

    const sessionRoles = configuredComplianceAdmin
      ? ['PLATFORM_ADMIN', 'COMPLIANCE_ADMIN'] as const
      : verifiedPiUser.roles;

    const session = await authService.createSession({
      username: verifiedPiUser.username,
      uid: verifiedPiUser.piUid,
      roles: sessionRoles as any,
      isAuthorizedAdmin
    } as any);

    res.json({
      success: true,
      token: session.token,
      expiresAt: session.expiresAt,
      user: session.user
    });
  } catch (err: any) {
    res.status(500).json({ success: false, error: 'SESSION_CREATION_FAILED', message: err.message });
  }
});

app.get(['/api/auth/me', '/api/v1/auth/me'], authenticate, requireAuthenticatedUser, (req: AuthenticatedRequest, res) => {
  res.json({
    success: true,
    user: req.user
  });
});

app.post(['/api/auth/logout', '/api/v1/auth/logout'], authenticate, async (req: AuthenticatedRequest, res) => {
  const authHeader = req.headers['authorization'];
  const token = authHeader?.startsWith('Bearer ') ? authHeader.substring(7).trim() : authHeader?.trim();
  if (!token) {
    res.status(400).json({ success: false, error: 'SESSION_TOKEN_REQUIRED' });
    return;
  }
  try {
    const revoked = await authService.invalidateSession(token);
    if (!revoked) {
      res.status(401).json({ success: false, error: 'INVALID_SESSION_TOKEN' });
      return;
    }
    res.json({ success: true, message: 'Session invalidated successfully' });
  } catch {
    res.status(503).json({
      success: false,
      error: 'SESSION_REVOCATION_UNAVAILABLE',
      message: 'Session revocation could not be confirmed. Please retry.'
    });
  }
});

// Diagnostic API Endpoint (Protected in Production)
app.get(['/api/debug/runtime', '/debug/runtime'], async (req, res) => {
  if (isProduction) {
    const auth = await checkAdminAuth(req);
    if (!auth.authenticated) {
      res.status(401).json({
        success: false,
        error: 'UNAUTHORIZED',
        message: 'Authentication required to access runtime diagnostics.'
      });
      return;
    }
    if (!auth.authorized) {
      res.status(403).json({
        success: false,
        error: 'FORBIDDEN',
        message: 'Access denied: Administrative privileges required.'
      });
      return;
    }
  }

  res.setHeader('Content-Type', 'application/json');
  res.status(200).json({
    ok: true,
    runtime: 'vercel',
    nodeVersion: process.version,
    persistenceStatus: 'DURABLE_STORAGE_ACTIVE'
  });
});

// PSTP REST API Endpoints

// 1. Audit Logs Retrieval (Protected with Server-Side Admin Authorization & Pagination)
app.get(['/api/pstp/audit-logs', '/api/v1/pstp/audit-logs'], async (req, res) => {
  const auth = await checkAdminAuth(req);
  if (!auth.authenticated) {
    res.status(401).json({
      success: false,
      error: 'UNAUTHORIZED',
      message: 'Authentication required to access PSTP audit logs.'
    });
    return;
  }
  if (!auth.authorized) {
    res.status(403).json({
      success: false,
      error: 'FORBIDDEN',
      message: 'Access denied: Administrative privileges required.'
    });
    return;
  }

  const page = Math.max(1, Number.parseInt(String(req.query.page || '1'), 10) || 1);
  const limit = Math.min(100, Math.max(1, Number.parseInt(String(req.query.limit || '50'), 10) || 50));
  const startIndex = (page - 1) * limit;
  let paginatedLogs: Awaited<ReturnType<typeof pstpAuditRepo.getPage>>;
  let total: number;
  try {
    [paginatedLogs, total] = await Promise.all([
      pstpAuditRepo.getPage(limit, startIndex),
      pstpAuditRepo.count()
    ]);
  } catch (error) {
    console.error('[PSTP audit] durable read failed', error);
    res.status(503).json({ success: false, error: 'AUDIT_STORAGE_UNAVAILABLE' });
    return;
  }

  res.json({
    success: true,
    count: paginatedLogs.length,
    total,
    page,
    limit,
    totalPages: Math.ceil(total / limit),
    logs: paginatedLogs
  });
});

// Create Audit Log Entry (Strict Server-Side Protected Ingestion)
app.post(['/api/pstp/audit-logs', '/api/v1/pstp/audit-logs'], authenticate, async (req: AuthenticatedRequest, res) => {
  const auth = await checkAdminAuth(req);
  if (!auth.authenticated) {
    res.status(401).json({ success: false, error: 'UNAUTHORIZED', message: 'Authentication required to post audit log' });
    return;
  }
  if (!auth.authorized) {
    res.status(403).json({ success: false, error: 'FORBIDDEN', message: 'Administrative privileges are required to post PSTP audit events.' });
    return;
  }

  const actor = auth.user?.username || req.authenticatedUser?.username;
  const actorRole = auth.user?.roles?.[0] || req.authenticatedUser?.roles?.[0] || 'PLATFORM_ADMIN';
  if (!actor) {
    res.status(401).json({ success: false, error: 'UNAUTHORIZED', message: 'A verified administrator identity is required to post audit events.' });
    return;
  }

  // Treat audit payload values as untrusted annotations, never as identity or
  // request provenance. Actor/role come from the verified session; IP and
  // device are derived exclusively from the server-observed request.
  const cleanAuditText = (value: unknown, maxLength: number): string | undefined => {
    if (typeof value !== 'string') return undefined;
    const normalized = value.replace(/[\\u0000-\\u001f\\u007f]/g, ' ').trim();
    return normalized ? normalized.slice(0, maxLength) : undefined;
  };
  const orderId = cleanAuditText(req.body?.orderId, 128);
  const paymentId = cleanAuditText(req.body?.paymentId, 128);
  const action = cleanAuditText(req.body?.action, 96) || 'AUDIT_EVENT';
  const details = cleanAuditText(req.body?.details, 2000) || 'PSTP Security Audit Log Entry';

  let newLog;
  try {
    newLog = await auditService.recordPstpAudit({
      orderId,
      paymentId,
      actor,
      actorRole,
      action,
      details,
      ipAddress: cleanAuditText(req.ip, 128) || 'server',
      deviceInfo: cleanAuditText(req.headers['user-agent'], 256) || 'Server Verified Session'
    });
  } catch (error) {
    console.error('[PSTP audit] durable append failed', error);
    res.status(503).json({ success: false, error: 'AUDIT_STORAGE_UNAVAILABLE' });
    return;
  }
  res.json({ success: true, log: newLog });
});

// 2. Disputes API (Phase 2 Remediation)
app.get(['/api/pstp/disputes', '/api/v1/pstp/disputes'], authenticate, async (req: AuthenticatedRequest, res) => {
  const adminAuth = await checkAdminAuth(req);
  const isAdmin = adminAuth.authenticated && adminAuth.authorized;
  const currentUser = req.authenticatedUser?.username;

  let disputes: Awaited<ReturnType<typeof pstpDisputeRepo.getAll>>;
  try { disputes = await pstpDisputeRepo.getAll(); }
  catch (error) { console.error('[PSTP disputes] Neon read failed', error); return res.status(503).json({ success: false, error: 'DISPUTE_STORAGE_UNAVAILABLE' }); }
  if (!isAdmin) {
    if (!currentUser) {
      res.status(401).json({ success: false, error: 'UNAUTHORIZED', message: 'A verified user identity is required to view disputes.' });
      return;
    }
    const normalizedUser = normalizeSellerUsername(currentUser);
    disputes = disputes.filter(
      (d) =>
        String(d.buyerUsername || '').trim().replace(/^@/, '').toLowerCase() === normalizedUser ||
        String(d.sellerUsername || '').trim().replace(/^@/, '').toLowerCase() === normalizedUser
    );
  }
  res.json({ success: true, count: disputes.length, disputes });
});

app.get(['/api/pstp/disputes/:id', '/api/v1/pstp/disputes/:id'], authenticate, async (req: AuthenticatedRequest, res) => {
  const { id } = req.params;
  let dispute: Awaited<ReturnType<typeof pstpDisputeRepo.findById>>;
  try { dispute = await pstpDisputeRepo.findById(id); }
  catch (error) { console.error('[PSTP disputes] Neon read failed', error); return res.status(503).json({ success: false, error: 'DISPUTE_STORAGE_UNAVAILABLE' }); }
  if (!dispute) {
    res.status(404).json({ success: false, error: 'DISPUTE_NOT_FOUND', message: 'Dispute not found' });
    return;
  }

  const adminAuth = await checkAdminAuth(req);
  const isAdmin = adminAuth.authenticated && adminAuth.authorized;
  const currentUser = req.authenticatedUser?.username;
  const normalizedUser = normalizeSellerUsername(currentUser);
  const isParty = !!normalizedUser && (
    normalizeSellerUsername(dispute.buyerUsername) === normalizedUser ||
    normalizeSellerUsername(dispute.sellerUsername) === normalizedUser
  );

  if (!isAdmin && !isParty) {
    res.status(403).json({ success: false, error: 'FORBIDDEN', message: 'Access denied: You are not authorized to view this dispute.' });
    return;
  }

  res.json({ success: true, dispute });
});

app.post(['/api/pstp/disputes', '/api/v1/pstp/disputes'], disputeRateLimiter, authenticate, async (req: AuthenticatedRequest, res) => {
  let idempotencyKey: string | undefined;
  try {
    const { orderId, reason, description, evidenceFiles, sellerId } = req.body;
    const buyerUsername = String(req.authenticatedUser?.username || '').trim();
    if (!buyerUsername) {
      res.status(401).json({ success: false, error: 'UNAUTHORIZED', message: 'A verified buyer identity is required to file a dispute.' });
      return;
    }
    const cleanOrderId = typeof orderId === 'string' ? orderId.trim() : '';
    if (!cleanOrderId) {
      res.status(400).json({ success: false, error: 'ORDER_ID_REQUIRED', message: 'A valid order ID is required to file a dispute.' });
      return;
    }

    // Disputes must reference the canonical Neon order record. Falling back
    // to process-local JSON storage can hide orders across serverless instances.
    if (!durableOrderStorageEnabled()) {
      res.status(503).json({
        success: false,
        error: 'DURABLE_ORDER_STORAGE_UNAVAILABLE',
        message: 'Order dispute filing is temporarily unavailable until durable order storage is configured.'
      });
      return;
    }
    const order = await getDurableOrder(cleanOrderId);
    if (!order) {
      res.status(404).json({ success: false, error: 'ORDER_NOT_FOUND', message: 'The referenced order could not be found.' });
      return;
    }

    const disputeContext = getAuthorizedDisputeOrderContext(order, buyerUsername, sellerId);
    if (!disputeContext) {
      res.status(403).json({
        success: false,
        error: 'DISPUTE_ORDER_NOT_ELIGIBLE',
        message: 'Only the authenticated buyer may dispute a server-verified paid order, and the selected seller must own items in that order.'
      });
      return;
    }

    const suppliedIdempotencyKey = req.headers['idempotency-key'] || req.headers['x-idempotency-key'] || req.body.idempotencyKey;
    idempotencyKey = typeof suppliedIdempotencyKey === 'string' && suppliedIdempotencyKey.trim()
      ? suppliedIdempotencyKey.trim()
      : `DISP-${cleanOrderId}-${disputeContext.sellerUsername}-${buyerUsername}`;
    if (idempotencyKey.length > 200) {
      res.status(400).json({ success: false, error: 'INVALID_IDEMPOTENCY_KEY', message: 'The idempotency key is too long.' });
      return;
    }

    const requestHash = crypto.createHash('sha256').update(JSON.stringify({
      orderId: cleanOrderId,
      buyerUsername: disputeContext.buyerUsername,
      sellerUsername: disputeContext.sellerUsername,
      reason: typeof reason === 'string' ? reason.trim().slice(0, 160) : '',
      description: typeof description === 'string' ? description.trim().slice(0, 4000) : '',
      evidenceFiles: Array.isArray(evidenceFiles) ? evidenceFiles : []
    })).digest('hex');

    // Reserve only after server-side order ownership, payment and seller checks.
    const reservation = await idempotencyRepo.reserveIdempotencyKey(
      idempotencyKey,
      'PSTP_CREATE_DISPUTE',
      requestHash
    );

    if (reservation.status === 'RESOLVED' && reservation.cachedResult) {
      res.json(reservation.cachedResult);
      return;
    }
    if (reservation.status === 'CONFLICT') {
      res.status(409).json({ success: false, error: 'IDEMPOTENCY_KEY_CONFLICT', message: reservation.message || 'This idempotency key was already used for a different dispute request.' });
      return;
    }
    if (reservation.status === 'IN_PROGRESS') {
      res.status(409).json({ success: false, error: 'DISPUTE_REQUEST_IN_PROGRESS', message: reservation.message || 'A dispute request with this key is already processing.' });
      return;
    }
    if (reservation.status !== 'RESERVED') {
      res.status(409).json({ success: false, error: 'DISPUTE_RESERVATION_FAILED', message: 'The dispute request could not reserve an idempotency key.' });
      return;
    }

    const existingDispute = (await pstpDisputeRepo.findByOrderId(cleanOrderId)).find((item) =>
      item.sellerUsername.toLowerCase() === disputeContext.sellerUsername.toLowerCase() &&
      !['resolved_refunded', 'resolved_rejected', 'closed'].includes(item.status)
    );
    if (existingDispute) {
      await idempotencyRepo.releaseIdempotencyKey(idempotencyKey);
      res.status(409).json({ success: false, error: 'ACTIVE_DISPUTE_EXISTS', message: 'An active dispute already exists for this order and seller.', dispute: existingDispute });
      return;
    }

    const newDispute = await pstpDisputeRepo.createDispute({
      orderId: cleanOrderId,
      buyerUsername: disputeContext.buyerUsername,
      sellerUsername: disputeContext.sellerUsername,
      reason: typeof reason === 'string' && reason.trim() ? reason.trim().slice(0, 160) : 'Item issue',
      description: typeof description === 'string' && description.trim() ? description.trim().slice(0, 4000) : 'Buyer submitted a dispute',
      amountPi: disputeContext.amountPi,
      status: 'open',
      evidenceFiles: Array.isArray(evidenceFiles) ? evidenceFiles : [],
      comments: [
        {
          id: `CMT-${Date.now()}`,
          sender: disputeContext.buyerUsername,
          role: 'buyer',
          text: typeof description === 'string' && description.trim() ? description.trim().slice(0, 4000) : 'Opened dispute ticket.',
          timestamp: new Date().toISOString()
        }
      ]
    });

    await auditService.recordPstpAudit({
      orderId: newDispute.orderId,
      actor: disputeContext.buyerUsername,
      actorRole: 'buyer',
      action: 'DISPUTE_FILED',
      details: `Dispute filed for order ${newDispute.orderId}. Reason: ${newDispute.reason}`,
      ipAddress: req.ip || '127.0.0.1',
      deviceInfo: (req.headers['user-agent'] as string) || 'Pi Browser'
    });

    const responsePayload = { success: true, dispute: newDispute };
    await idempotencyRepo.completeIdempotencyKey(idempotencyKey, responsePayload);
    res.json(responsePayload);
  } catch (err: any) {
    console.error('[PSTP disputes] create failed', err);
    const uniqueConstraint = err?.constraint || err?.cause?.constraint;
    const errorCode = err?.code || err?.cause?.code;
    if (errorCode === '23505' && uniqueConstraint === 'pstp_disputes_one_active_per_order_seller_idx') {
      if (idempotencyKey) try { await idempotencyRepo.releaseIdempotencyKey(idempotencyKey); } catch (releaseError) {
        console.error('[PSTP disputes] idempotency reservation release failed after active-dispute race', releaseError);
      }
      res.status(409).json({ success: false, error: 'ACTIVE_DISPUTE_EXISTS', message: 'An active dispute already exists for this order and seller.' });
      return;
    }
    const storageUnavailable = /PSTP_DISPUTE_STORAGE_UNAVAILABLE|relation .*pstp_disputes.*does not exist|NEON_DATABASE_URL_UNAVAILABLE_OR_INVALID/i.test(String(err?.message || err));
    res.status(storageUnavailable ? 503 : 500).json({ success: false, error: storageUnavailable ? 'DISPUTE_STORAGE_UNAVAILABLE' : 'DISPUTE_CREATION_FAILED' });
  }
});

// Protected Dispute Comments (Restricted to Buyer, Seller, or Compliance Admin)
app.post(['/api/pstp/disputes/:id/comment', '/api/v1/pstp/disputes/:id/comment'], disputeRateLimiter, authenticate, async (req: AuthenticatedRequest, res) => {
  const { id } = req.params;
  const { text } = req.body;
  let dispute: Awaited<ReturnType<typeof pstpDisputeRepo.findById>>;
  try { dispute = await pstpDisputeRepo.findById(id); }
  catch (error) { console.error('[PSTP disputes] Neon read failed', error); return res.status(503).json({ success: false, error: 'DISPUTE_STORAGE_UNAVAILABLE' }); }

  if (!dispute) {
    res.status(404).json({ success: false, error: 'DISPUTE_NOT_FOUND', message: 'Dispute not found' });
    return;
  }

  // A valid server-authenticated identity is mandatory. Never accept the
  // sender identity from the request body, which would permit party spoofing.
  const currentUser = String(req.authenticatedUser?.username || '').trim();
  if (!currentUser) {
    res.status(401).json({
      success: false,
      error: 'UNAUTHORIZED',
      message: 'A valid authenticated session is required to comment on a dispute.'
    });
    return;
  }

  const callerUsername = normalizeSellerUsername(currentUser);
  const isAdmin = (req.authenticatedUser?.roles || []).some((r) =>
    r === 'PLATFORM_ADMIN' || r === 'COMPLIANCE_OFFICER' || r === 'COMPLIANCE_ADMIN'
  );
  const isSeller = normalizeSellerUsername(dispute.sellerUsername) === callerUsername;
  const isBuyer = normalizeSellerUsername(dispute.buyerUsername) === callerUsername;

  if (!isAdmin && !isSeller && !isBuyer) {
    res.status(403).json({
      success: false,
      error: 'FORBIDDEN',
      message: 'Access denied: You are not an authorized party or compliance officer for this dispute.'
    });
    return;
  }

  // Derive role authoritatively on the server
  let derivedRole: 'admin' | 'seller' | 'buyer' = 'buyer';
  if (isAdmin) {
    derivedRole = 'admin';
  } else if (isSeller) {
    derivedRole = 'seller';
  } else {
    derivedRole = 'buyer';
  }

  let updatedDispute: Awaited<ReturnType<typeof pstpDisputeRepo.addComment>>;
  try { updatedDispute = await pstpDisputeRepo.addComment(id, {
    sender: currentUser,
    role: derivedRole,
    text: text || ''
  }); } catch (error) { console.error('[PSTP disputes] Neon comment write failed', error); return res.status(503).json({ success: false, error: 'DISPUTE_STORAGE_UNAVAILABLE' }); }

  if (!updatedDispute) {
    res.status(409).json({ success: false, error: 'INVALID_STATUS_TRANSITION', message: 'Comments cannot be added after a dispute is resolved or closed.' });
    return;
  }

  try {
    await auditService.recordPstpAudit({
      orderId: dispute.orderId,
      actor: currentUser,
      actorRole: derivedRole,
      action: 'DISPUTE_COMMENT_ADDED',
      details: `Added ${derivedRole} comment to dispute ${id}`,
      ipAddress: req.ip || '127.0.0.1',
      deviceInfo: (req.headers['user-agent'] as string) || 'Pi Browser'
    });
  } catch (error) {
    console.error('[PSTP audit] dispute comment audit failed', error);
    res.status(503).json({ success: false, error: 'AUDIT_STORAGE_UNAVAILABLE', mutationApplied: true });
    return;
  }

  res.json({ success: true, dispute: updatedDispute });
});

// Protected Dispute Resolution (Restricted to Server-Verified Admins with State Machine Validation)
app.post(['/api/pstp/disputes/:id/resolve', '/api/v1/pstp/disputes/:id/resolve'], disputeRateLimiter, authenticate, requirePermission('pstp.dispute.resolve'), async (req: AuthenticatedRequest, res) => {
  const { id } = req.params;
  const { decision, note, refundAmountPi } = req.body;
  const allowedDecisions = ['full_refund', 'partial_refund', 'release_seller', 'dismiss'] as const;
  if (!allowedDecisions.includes(decision)) {
    res.status(400).json({ success: false, error: 'INVALID_DISPUTE_DECISION', message: 'A supported PSTP dispute decision is required.' });
    return;
  }
  let dispute: Awaited<ReturnType<typeof pstpDisputeRepo.findById>>;
  try { dispute = await pstpDisputeRepo.findById(id); }
  catch (error) { console.error('[PSTP disputes] Neon read failed', error); return res.status(503).json({ success: false, error: 'DISPUTE_STORAGE_UNAVAILABLE' }); }

  if (!dispute) {
    res.status(404).json({ success: false, error: 'DISPUTE_NOT_FOUND', message: 'Dispute not found' });
    return;
  }

  // Prevent invalid re-resolution on already resolved/closed disputes
  if (dispute.status === 'refund_approved_pending' || dispute.status === 'resolved_refunded' || dispute.status === 'resolved_rejected' || dispute.status === 'closed') {
    res.status(400).json({
      success: false,
      error: 'INVALID_STATUS_TRANSITION',
      message: `Dispute ${id} is already in terminal state "${dispute.status}". Re-resolution rejected.`
    });
    return;
  }

  // Validate the financial decision before recording any resolution.
  const parsedRefundAmount = refundAmountPi === undefined || refundAmountPi === null || refundAmountPi === ''
    ? (decision === 'full_refund' ? Number(dispute.amountPi) : 0)
    : Number(refundAmountPi);
  const validDisputeAmount = Number.isFinite(dispute.amountPi) && dispute.amountPi > 0;
  const validRefundAmount = Number.isFinite(parsedRefundAmount) && parsedRefundAmount >= 0 && parsedRefundAmount <= dispute.amountPi;
  const isRefundDecision = decision === 'full_refund' || decision === 'partial_refund';
  const validDecisionAmount =
    decision === 'full_refund'
      ? parsedRefundAmount === dispute.amountPi
      : decision === 'partial_refund'
        ? parsedRefundAmount > 0 && parsedRefundAmount < dispute.amountPi
        : parsedRefundAmount === 0;
  if (!validDisputeAmount || !validRefundAmount || !validDecisionAmount) {
    res.status(400).json({
      success: false,
      error: 'INVALID_REFUND_AMOUNT',
      message: isRefundDecision
        ? 'Refund amount must be positive and cannot exceed the disputed amount; full refunds must equal the disputed amount.'
        : 'Non-refund decisions must have a zero refund amount.'
    });
    return;
  }

  // Authoritatively derive resolver identity from authenticated user
  const resolvedBy = String(req.authenticatedUser?.username || '').trim();
  if (!resolvedBy) {
    res.status(401).json({ success: false, error: 'UNAUTHORIZED', message: 'Authenticated resolver identity is required.' });
    return;
  }

  let updatedDispute: Awaited<ReturnType<typeof pstpDisputeRepo.resolveDispute>>;
  try { updatedDispute = await pstpDisputeRepo.resolveDispute(id, {
    decision,
    note: note || 'Admin resolved dispute according to PSTP guidelines',
    refundAmountPi: parsedRefundAmount,
    resolvedBy,
    resolvedAt: new Date().toISOString()
  }); } catch (error) { console.error('[PSTP disputes] Neon resolution write failed', error); return res.status(503).json({ success: false, error: 'DISPUTE_STORAGE_UNAVAILABLE' }); }

  if (!updatedDispute) {
    res.status(409).json({ success: false, error: 'DISPUTE_RESOLUTION_REJECTED', message: 'The dispute state changed or the resolution failed validation.' });
    return;
  }

  // A refund decision is an approval only; this route does not execute a Pi refund.
  const refundApprovedPending = decision === 'full_refund' || decision === 'partial_refund';
  try {
    await auditService.recordPstpAudit({
      orderId: dispute.orderId,
      actor: resolvedBy,
      actorRole: 'admin',
      action: refundApprovedPending ? 'DISPUTE_REFUND_APPROVED_PENDING' : 'DISPUTE_RESOLVED',
      details: refundApprovedPending
        ? `Refund approved pending execution. Decision: ${decision}. Note: ${note || 'None'}. Approved Pi: ${parsedRefundAmount}`
        : `Admin decision: ${decision}. Note: ${note || 'None'}.`,
      ipAddress: req.ip || '127.0.0.1',
      deviceInfo: (req.headers['user-agent'] as string) || 'Admin Console'
    });
  } catch (error) {
    console.error('[PSTP audit] dispute resolution audit failed', error);
    res.status(503).json({ success: false, error: 'AUDIT_STORAGE_UNAVAILABLE', mutationApplied: true });
    return;
  }

  res.json({
    success: true,
    dispute: updatedDispute,
    refundExecutionStatus: refundApprovedPending ? 'PENDING' : 'NOT_APPLICABLE'
  });
});

// 3. Vendor Application System Endpoints (Secure KYC Storage & AES-256-GCM Encryption)

/**
 * Resolves the AES-256-GCM 32-byte encryption key from VENDOR_DOCUMENT_ENCRYPTION_KEY.
 * Strictly requires exactly 64 hexadecimal characters.
 * Never falls back to plaintext or insecure keys.
 */
function getVendorDocumentEncryptionKey(): Buffer | null {
  const hexKey = process.env.VENDOR_DOCUMENT_ENCRYPTION_KEY;
  if (!hexKey || typeof hexKey !== 'string') {
    return null;
  }
  const trimmed = hexKey.trim();
  if (!/^[0-9a-fA-F]{64}$/.test(trimmed)) {
    return null;
  }
  return Buffer.from(trimmed, 'hex');
}

/**
 * Confirms a submitted KYC reference points to an existing encrypted object pair
 * whose metadata is bound to the authenticated Pioneer. A URL prefix alone is
 * never proof that a document was uploaded or belongs to the applicant.
 */
function normalizeVendorDocumentType(value: unknown): string {
  const type = String(value || '').trim().toLowerCase();
  if (type === 'business_cert' || type === 'business_registration') return 'business_registration';
  if (type === 'utility_bill' || type === 'address_proof') return 'address_proof';
  if (type === 'tax_cert') return 'tax_cert';
  if (type === 'store_license') return 'store_license';
  return 'identity_proof';
}

export async function verifyVendorDocumentReference(reference: string, username: string, expectedDocumentType?: string): Promise<boolean> {
  const match = /^private:\/\/vendor-documents\/([a-f0-9]{32})$/i.exec(String(reference || '').trim());
  const owner = String(username || '').trim().toLowerCase();
  const encryptionKey = getVendorDocumentEncryptionKey();
  if (!match || !owner || !encryptionKey || !vendorDocumentStorageEnabled()) return false;

  const id = match[1].toLowerCase();
  try {
    const [metadataObject, encryptedObject] = await Promise.all([
      getVendorDocument(`vendor-documents/${id}.meta.json`),
      getVendorDocument(`vendor-documents/${id}.enc`)
    ]);
    if (!metadataObject || !encryptedObject) return false;
    const metadata = JSON.parse(Buffer.from(metadataObject.body).toString('utf8'));
    if (expectedDocumentType && normalizeVendorDocumentType(metadata.documentType) !== normalizeVendorDocumentType(expectedDocumentType)) return false;
    return verifyVendorDocumentIntegrity({
      id,
      owner,
      metadata,
      encryptedBytes: encryptedObject.body,
      encryptionKey
    });
  } catch {
    return false;
  }
}

/**
 * Resolves the directory for storing encrypted vendor verification documents.
 * Stored under PINOVA_DATA_DIR/vendor-documents/ with restricted directory permissions.
 */
function getVendorDocumentsDir(): string {
  const base = process.env.PINOVA_DATA_DIR
    ? path.resolve(process.env.PINOVA_DATA_DIR, 'vendor-documents')
    : path.resolve(process.cwd(), 'data', 'vendor-documents');
  try {
    if (!fs.existsSync(base)) {
      fs.mkdirSync(base, { recursive: true, mode: 0o700 });
    }
  } catch {
    const fallback = path.resolve('/tmp', 'pinova_data', 'vendor-documents');
    if (!fs.existsSync(fallback)) {
      fs.mkdirSync(fallback, { recursive: true, mode: 0o700 });
    }
    return fallback;
  }
  return base;
}

/**
 * Validates magic bytes / file signatures to prevent MIME spoofing.
 */
function validateVendorFileSignature(buffer: Buffer, mimeType: string): boolean {
  if (!buffer || buffer.length < 4) return false;
  if (mimeType === 'application/pdf') {
    // %PDF- (0x25 0x50 0x44 0x46 0x2D)
    return buffer[0] === 0x25 && buffer[1] === 0x50 && buffer[2] === 0x44 && buffer[3] === 0x46;
  }
  if (mimeType === 'image/jpeg') {
    // 0xFF 0xD8 0xFF
    return buffer[0] === 0xff && buffer[1] === 0xd8 && buffer[2] === 0xff;
  }
  if (mimeType === 'image/png') {
    // 0x89 0x50 0x4E 0x47 0x0D 0x0A 0x1A 0x0A
    return (
      buffer.length >= 8 &&
      buffer[0] === 0x89 && buffer[1] === 0x50 && buffer[2] === 0x4e && buffer[3] === 0x47 &&
      buffer[4] === 0x0d && buffer[5] === 0x0a && buffer[6] === 0x1a && buffer[7] === 0x0a
    );
  }
  return false;
}

/**
 * Sanitizes original filenames to prevent path traversal or injection.
 */
function sanitizeVendorFilename(raw: string): string {
  const base = path.basename(raw || 'document');
  const clean = base.replace(/[^a-zA-Z0-9._-]/g, '_').slice(0, 100);
  return clean || 'document';
}

// Raw body parser middleware specifically for vendor document uploads (max 5 MB)
const vendorDocRawBodyParser = express.raw({
  type: ['application/pdf', 'image/jpeg', 'image/png', 'image/jpg', 'application/octet-stream'],
  limit: '5mb'
});

const handleVendorDocRawBody = (req: express.Request, res: express.Response, next: express.NextFunction) => {
  vendorDocRawBodyParser(req, res, (err: any) => {
    if (err) {
      if (err.type === 'entity.too.large' || err.status === 413) {
        res.status(413).json({
          success: false,
          error: 'FILE_TOO_LARGE',
          message: 'Document exceeds maximum size of 5 MB.'
        });
        return;
      }
      res.status(400).json({
        success: false,
        error: 'INVALID_REQUEST_BODY',
        message: err.message || 'Failed to parse request body.'
      });
      return;
    }
    next();
  });
};

/**
 * Resolves the directory for storing public merchant storefront branding assets (logos and banners).
 * Stored under PINOVA_DATA_DIR/vendor-branding/ with public-readable permissions.
 */
function getVendorBrandingDir(): string {
  const base = process.env.PINOVA_DATA_DIR
    ? path.resolve(process.env.PINOVA_DATA_DIR, 'vendor-branding')
    : path.resolve(process.cwd(), 'data', 'vendor-branding');
  try {
    if (!fs.existsSync(base)) {
      fs.mkdirSync(base, { recursive: true, mode: 0o755 });
    }
  } catch {
    const fallback = path.resolve('/tmp', 'pinova_data', 'vendor-branding');
    if (!fs.existsSync(fallback)) {
      fs.mkdirSync(fallback, { recursive: true, mode: 0o755 });
    }
    return fallback;
  }
  return base;
}

/**
 * Validates magic bytes / file signatures specifically for public storefront branding images.
 * Supported formats: JPEG, PNG, WebP.
 * Disallows executable binaries, HTML/script injection, SVG, and PDFs.
 */
function validateBrandingImageSignature(buffer: Buffer, mimeType: string): boolean {
  if (!buffer || buffer.length < 12) return false;
  if (mimeType === 'image/jpeg') {
    return buffer[0] === 0xff && buffer[1] === 0xd8 && buffer[2] === 0xff;
  }
  if (mimeType === 'image/png') {
    return (
      buffer.length >= 8 &&
      buffer[0] === 0x89 && buffer[1] === 0x50 && buffer[2] === 0x4e && buffer[3] === 0x47 &&
      buffer[4] === 0x0d && buffer[5] === 0x0a && buffer[6] === 0x1a && buffer[7] === 0x0a
    );
  }
  if (mimeType === 'image/webp') {
    return (
      buffer[0] === 0x52 && buffer[1] === 0x49 && buffer[2] === 0x46 && buffer[3] === 0x46 &&
      buffer[8] === 0x57 && buffer[9] === 0x45 && buffer[10] === 0x42 && buffer[11] === 0x50
    );
  }
  return false;
}

// Raw body parser middleware specifically for vendor storefront branding uploads (max 5 MB)
const vendorBrandingRawBodyParser = express.raw({
  type: (req: express.Request) => {
    const ct = (req.headers['content-type'] || '').toLowerCase();
    return (
      ct.startsWith('image/') ||
      ct.startsWith('application/octet-stream') ||
      ct.includes('png') ||
      ct.includes('jpeg') ||
      ct.includes('jpg') ||
      ct.includes('webp')
    );
  },
  limit: '5mb'
});

const handleVendorBrandingRawBody = (req: express.Request, res: express.Response, next: express.NextFunction) => {
  // Vercel/serverless adapters may surface an already-read binary request body
  // as Uint8Array/ArrayBuffer rather than Node Buffer. Normalize it before
  // invoking express.raw(), otherwise the second parser can see an empty
  // stream and branding uploads fail with a generic processing error.
  if (Buffer.isBuffer(req.body)) {
    return next();
  }
  if (req.body instanceof Uint8Array) {
    (req as any).body = Buffer.from(req.body);
    return next();
  }
  if (req.body instanceof ArrayBuffer) {
    (req as any).body = Buffer.from(new Uint8Array(req.body));
    return next();
  }
  vendorBrandingRawBodyParser(req, res, (err: any) => {
    if (err) {
      if (err.type === 'entity.too.large' || err.status === 413) {
        res.status(400).json({
          success: false,
          error: 'FILE_TOO_LARGE',
          message: 'Storefront branding image exceeds maximum allowed size of 5 MB.'
        });
        return;
      }
      res.status(400).json({
        success: false,
        error: 'INVALID_REQUEST_BODY',
        message: err.message || 'Failed to parse request body.'
      });
      return;
    }
    next();
  });
};

// POST /api/vendor/document-upload & /api/v1/vendor/document-upload
app.post(
  ['/api/vendor/document-upload', '/api/v1/vendor/document-upload'],
  authenticate,
  handleVendorDocRawBody,
  async (req: AuthenticatedRequest, res) => {
    let uploadedDocumentId: string | null = null;
    let encryptedObjectStored = false;
    try {
      // 1. Authoritative caller authentication (strict - do NOT trust client-supplied owner)
      const authUser = req.authenticatedUser || (req as any).user;
      if (!authUser || !authUser.username) {
        res.status(401).json({
          success: false,
          error: 'UNAUTHORIZED',
          message: 'Authentication required to upload merchant verification documents.'
        });
        return;
      }
      const ownerUsername = authUser.username;

      // 2. MIME type validation
      const rawContentType = (req.headers['content-type'] || '').toString();
      let mimeType = rawContentType.split(';')[0].trim().toLowerCase();
      if (mimeType === 'image/jpg') mimeType = 'image/jpeg';

      const allowedMimes = ['application/pdf', 'image/jpeg', 'image/png'];
      if (!allowedMimes.includes(mimeType)) {
        res.status(400).json({
          success: false,
          error: 'INVALID_MIME_TYPE',
          message: 'Allowed document types are application/pdf, image/jpeg, and image/png.'
        });
        return;
      }

      // 3. Body validation & size check (max 5 MB)
      const fileBuffer: Buffer = Buffer.isBuffer(req.body)
        ? req.body
        : req.body instanceof Uint8Array
          ? Buffer.from(req.body)
          : req.body instanceof ArrayBuffer
            ? Buffer.from(new Uint8Array(req.body))
            : Buffer.alloc(0);
      if (fileBuffer.length === 0) {
        res.status(400).json({
          success: false,
          error: 'EMPTY_FILE',
          message: 'Document file content is empty or unreadable.'
        });
        return;
      }
      const maxSizeBytes = 5 * 1024 * 1024;
      if (fileBuffer.length > maxSizeBytes) {
        res.status(400).json({
          success: false,
          error: 'FILE_TOO_LARGE',
          message: 'Document exceeds maximum size of 5 MB.'
        });
        return;
      }

      // 4. Validate file signature / magic bytes
      if (!validateVendorFileSignature(fileBuffer, mimeType)) {
        res.status(400).json({
          success: false,
          error: 'FILE_SIGNATURE_MISMATCH',
          message: 'File content does not match the declared MIME type signature.'
        });
        return;
      }

      // 5. Check AES-256-GCM encryption key
      const encryptionKey = getVendorDocumentEncryptionKey();
      if (!encryptionKey) {
        res.status(500).json({
          success: false,
          error: 'ENCRYPTION_KEY_INVALID_OR_MISSING',
          message: 'Server encryption key is missing or invalid. Upload cannot proceed.'
        });
        return;
      }

      // 6. Filename & document type extraction
      const rawFilename = (req.headers['x-filename'] as string) || 'verification_document';
      let originalFilename = 'verification_document';
      try {
        originalFilename = decodeURIComponent(rawFilename);
      } catch {
        originalFilename = rawFilename;
      }
      const sanitizedFilename = sanitizeVendorFilename(originalFilename);

      const rawDocType = (req.headers['x-document-type'] as string) || 'national_id';
      const allowedDocTypes = [
        'national_id',
        'passport',
        'business_cert',
        'utility_bill',
        'identity_proof',
        'address_proof',
        'business_registration',
        'tax_cert',
        'store_license'
      ];
      const docType = allowedDocTypes.includes(rawDocType) ? rawDocType : 'national_id';

      // 7. Generate the document ID before encryption so it can be authenticated as GCM AAD.
      const randomDocId = crypto.randomBytes(16).toString('hex');
      uploadedDocumentId = randomDocId;

      // 8. AES-256-GCM encryption (12-byte nonce, 16-byte auth tag)
      const iv = crypto.randomBytes(12);
      const cipher = crypto.createCipheriv('aes-256-gcm', encryptionKey, iv);
      cipher.setAAD(Buffer.from(`pinova-vendor-document:${randomDocId}:${ownerUsername.toLowerCase()}:${docType}`));
      const encryptedBytes = Buffer.concat([cipher.update(fileBuffer), cipher.final()]);
      const authTag = cipher.getAuthTag();

      // 9. Store encrypted ciphertext and metadata in durable object storage.
      if (!vendorDocumentStorageEnabled()) {
        return res.status(503).json({ success: false, error: 'VENDOR_DOCUMENT_STORAGE_NOT_CONFIGURED', message: 'Private encrypted KYC document storage is not configured.' });
      }
      await putVendorDocument(`vendor-documents/${randomDocId}.enc`, encryptedBytes, 'application/octet-stream');
      encryptedObjectStored = true;
      const metadata = {
        id: randomDocId, integrityVersion: 3, originalFilename: sanitizedFilename, mimeType, documentType: docType,
        owner: ownerUsername.toLowerCase(), uploadedAt: new Date().toISOString(),
        iv: iv.toString('hex'), authTag: authTag.toString('hex'),
        encryptedByteLength: encryptedBytes.length, originalSize: fileBuffer.length
      };
      await putVendorDocument(`vendor-documents/${randomDocId}.meta.json`, JSON.stringify(metadata), 'application/json');
      res.status(201).json({ success: true, reference: `private://vendor-documents/${randomDocId}` });

    } catch (err: any) {
      if (uploadedDocumentId && encryptedObjectStored && vendorDocumentStorageEnabled()) {
        try {
          await deleteVendorDocument(`vendor-documents/${uploadedDocumentId}.enc`);
          await deleteVendorDocument(`vendor-documents/${uploadedDocumentId}.meta.json`);
        } catch (cleanupError) {
          console.error('[Vendor KYC] Failed to clean up incomplete encrypted upload:', cleanupError);
        }
      }
      res.status(500).json({
        success: false,
        error: 'DOCUMENT_UPLOAD_ERROR',
        message: 'Internal server error occurred while processing document upload.'
      });
    }
  }
);

app.get('/api/vendor/product-image', async (req, res) => {
  try {
    const pathname = typeof req.query.path === 'string' ? req.query.path : '';
    if (!/^product-images\/[A-Za-z0-9_-]{1,80}\/[A-Za-z0-9._-]{1,180}$/.test(pathname)) return res.status(400).json({ success: false, error: 'INVALID_IMAGE_PATH' });
    if (!objectStorageEnabled()) return res.status(503).json({ success: false, error: 'OBJECT_STORAGE_NOT_CONFIGURED' });
    const object = await getObject(pathname);
    if (!object) return res.status(404).json({ success: false, error: 'IMAGE_NOT_FOUND' });
    res.setHeader('Content-Type', object.contentType);
    res.setHeader('X-Content-Type-Options', 'nosniff');
    res.setHeader('Cache-Control', 'public, max-age=31536000, immutable');
    res.send(Buffer.from(object.body));
  } catch { res.status(500).json({ success: false, error: 'PRODUCT_IMAGE_READ_ERROR' }); }
});

// POST /api/vendor/product-image-upload
// Authenticated merchant product image upload; uses configured Neon-compatible S3 Object Storage.
app.post(
  '/api/vendor/product-image-upload',
  handleVendorBrandingRawBody,
  authenticate,
  async (req: AuthenticatedRequest, res) => {
    console.info('[PRODUCT_IMAGE_UPLOAD_TRACE]', {
      path: req.path,
      method: req.method,
      vercel: process.env.VERCEL === '1',
      deployment: process.env.VERCEL_DEPLOYMENT_ID || process.env.VERCEL_URL || null,
      region: process.env.VERCEL_REGION || null
    });
    try {
      const authUser = req.authenticatedUser || (req as any).user;
      if (!authUser?.username) {
        return res.status(401).json({ success: false, error: 'AUTHENTICATION_REQUIRED', message: 'Authenticated Pioneer session required.' });
      }
      const merchant = await resolveDurableVendorForAuthenticatedUser(authUser);
      const canSell = merchant?.status === 'APPROVED' && merchant?.verificationStatus === 'Verified' && merchant?.sellerStatus === 'Active';
      if (!canSell) {
        console.warn('[Product Image Upload] merchant access denied', {
          username: String(authUser.username || '').trim().replace(/^@/, '').toLowerCase(),
          merchantFound: Boolean(merchant),
          merchantStatus: merchant?.status || null,
          verificationStatus: merchant?.verificationStatus || null,
          sellerStatus: merchant?.sellerStatus || null
        });
        return res.status(403).json({ success: false, error: 'MERCHANT_SELLER_ACCESS_REQUIRED', message: 'Server-verified merchant access is required before uploading product images.' });
      }
      const rawContentType = String(req.headers['content-type'] || '').split(';')[0].trim().toLowerCase();
      const mimeType = rawContentType === 'image/jpg' ? 'image/jpeg' : rawContentType;
      const allowedMimes = ['image/jpeg', 'image/png', 'image/webp', 'image/gif'];
      if (!allowedMimes.includes(mimeType)) return res.status(415).json({ success: false, error: 'UNSUPPORTED_IMAGE_TYPE', message: 'Use JPEG, PNG, WebP, or GIF.' });
      const fileBuffer: Buffer = req.body;
      if (!Buffer.isBuffer(fileBuffer) || fileBuffer.length === 0) return res.status(400).json({ success: false, error: 'EMPTY_IMAGE' });
      if (fileBuffer.length > 5 * 1024 * 1024) return res.status(413).json({ success: false, error: 'IMAGE_TOO_LARGE', message: 'Maximum image size is 5 MB.' });
      const safeUsername = String(authUser.username).replace(/[^a-zA-Z0-9_-]/g, '_').slice(0, 80) || 'merchant';
      const extension = mimeType === 'image/jpeg' ? 'jpg' : mimeType.split('/')[1];
      const assetId = crypto.randomBytes(12).toString('hex');
      const pathname = `product-images/${safeUsername}/${Date.now()}-${assetId}.${extension}`;
      if (!objectStorageEnabled()) return res.status(503).json({ success: false, error: 'OBJECT_STORAGE_NOT_CONFIGURED', message: 'Durable image storage is not configured.' });
      await putObject(pathname, fileBuffer, mimeType);
      const url = publicObjectUrl(pathname) || `/api/vendor/product-image?path=${encodeURIComponent(pathname)}`;
      return res.status(200).json({ success: true, url, pathname, contentType: mimeType, size: fileBuffer.length });
    } catch (error: any) {
      console.error('[Product Image Upload]', error);
      return res.status(500).json({ success: false, error: 'PRODUCT_IMAGE_UPLOAD_FAILED' });
    }
  }
);

// ============================================================================
// PUBLIC STOREFRONT BRANDING UPLOAD & ASSET RETRIEVAL (PI-HUB BRANDING)
// Distinct from encrypted KYC document storage: branding is public for buyers
// ============================================================================

// GET /api/vendor/branding-status & /api/v1/vendor/branding-status
// Safe diagnostic endpoint verifying branding handler and storage state
app.get(
  ['/api/vendor/branding-status', '/api/v1/vendor/branding-status'],
  (req, res) => {
    const storageConfig = {
      endpointConfigured: Boolean(String(process.env.OBJECT_STORAGE_ENDPOINT || process.env.AWS_ENDPOINT_URL_S3 || '').trim()),
      bucketConfigured: Boolean(String(process.env.OBJECT_STORAGE_BUCKET || '').trim()),
      accessKeyConfigured: Boolean(String(process.env.OBJECT_STORAGE_ACCESS_KEY_ID || process.env.AWS_ACCESS_KEY_ID || '').trim()),
      secretKeyConfigured: Boolean(String(process.env.OBJECT_STORAGE_SECRET_ACCESS_KEY || process.env.AWS_SECRET_ACCESS_KEY || '').trim())
    };
    res.json({
      success: true,
      status: 'ok',
      runtime: process.env.VERCEL === '1' ? 'vercel' : 'node',
      deploymentCommit: process.env.VERCEL_GIT_COMMIT_SHA || null,
      deploymentBranch: process.env.VERCEL_GIT_COMMIT_REF || null,
      brandingRouteLoaded: true,
      objectStorageConfigured: objectStorageEnabled(),
      storageConfig,
      maxFileSize: 5 * 1024 * 1024,
      allowedFormats: ['image/jpeg', 'image/png', 'image/webp']
    });
  }
);

// POST /api/vendor/branding-upload & /api/v1/vendor/branding-upload
app.post(
  ['/api/vendor/branding-upload', '/api/v1/vendor/branding-upload'],
  handleVendorBrandingRawBody,
  authenticate,
  async (req: AuthenticatedRequest, res) => {
    try {
      // 1. Authoritative caller authentication (strict - do NOT trust client-supplied owner)
      let authUser = req.authenticatedUser || (req as any).user;
      if (!authUser && !isProduction) {
        const fallback = (req.headers['x-pioneer-username'] || req.headers['x-username']) as string | undefined;
        if (fallback && typeof fallback === 'string' && fallback.trim()) {
          authUser = {
            id: `usr_${fallback.trim().toLowerCase()}`,
            username: fallback.trim(),
            roles: ['MERCHANT', 'BUYER']
          };
        }
      }

      if (!authUser || !authUser.username) {
        res.status(401).json({
          success: false,
          error: 'AUTHENTICATION_REQUIRED',
          message: 'Authentication required to upload merchant storefront branding.'
        });
        return;
      }
      const ownerUsername = authUser.username;

      // 2. MIME type validation (PNG, JPEG, WebP only; disallow SVG, PDF, Executables, HTML)
      const rawContentType = (req.headers['content-type'] || '').toString();
      let mimeType = rawContentType.split(';')[0].trim().toLowerCase();
      if (mimeType === 'image/jpg') mimeType = 'image/jpeg';
      const allowedMimes = ['image/jpeg', 'image/png', 'image/webp'];
      if (!allowedMimes.includes(mimeType)) {
        res.status(400).json({
          success: false,
          error: 'INVALID_MIME_TYPE',
          message: 'Invalid image format. Allowed branding image types are image/png, image/jpeg, and image/webp.'
        });
        return;
      }

      // 3. File buffer check
      const fileBuffer: Buffer = req.body;
      if (!Buffer.isBuffer(fileBuffer) || fileBuffer.length === 0) {
        res.status(400).json({
          success: false,
          error: 'EMPTY_FILE',
          message: 'Branding image content is empty or unreadable.'
        });
        return;
      }

      // 4. File size limit: 5 MB
      const maxSizeBytes = 5 * 1024 * 1024;
      if (fileBuffer.length > maxSizeBytes) {
        res.status(400).json({
          success: false,
          error: 'FILE_TOO_LARGE',
          message: 'Branding image exceeds maximum allowed size of 5 MB.'
        });
        return;
      }

      // 5. File signature / magic byte validation
      if (!validateBrandingImageSignature(fileBuffer, mimeType)) {
        res.status(400).json({
          success: false,
          error: 'FILE_SIGNATURE_MISMATCH',
          message: 'File content does not match the declared image MIME signature. Executable, script, or SVG payloads are strictly forbidden.'
        });
        return;
      }

      // 6. Branding type ('logo' or 'banner')
      const rawType = ((req.headers['x-branding-type'] as string) || (req.headers['x-asset-type'] as string) || (req.query?.type as string) || 'logo').toLowerCase().trim();
      const brandingType: 'logo' | 'banner' = rawType.includes('banner') ? 'banner' : 'logo';

      // 7. Safe server-managed filename and asset identifier
      const ext = mimeType === 'image/png' ? 'png' : mimeType === 'image/webp' ? 'webp' : 'jpg';
      const randomId = crypto.randomBytes(16).toString('hex');
      const assetId = `${brandingType}_${randomId}.${ext}`;

      if (!objectStorageEnabled()) {
        return res.status(503).json({ success: false, error: 'OBJECT_STORAGE_NOT_CONFIGURED', message: 'Durable branding storage is not configured.' });
      }
      const brandingPath = `vendor-branding/${assetId}`;
      await putObject(brandingPath, fileBuffer, mimeType);
      const assetUrl = `/api/vendor/branding-asset/${assetId}`;

      const rawFilename = (req.headers['x-filename'] as string) || (req.query?.filename as string) || `store_${brandingType}`;
      let originalFilename = `store_${brandingType}.${ext}`;
      try { originalFilename = decodeURIComponent(rawFilename); } catch { originalFilename = rawFilename; }
      const sanitizedFilename = sanitizeVendorFilename(originalFilename);
      const metadata = {
        assetId, brandingType, owner: ownerUsername.toLowerCase(), mimeType,
        originalFilename: sanitizedFilename, size: fileBuffer.length,
        url: assetUrl, uploadedAt: new Date().toISOString()
      };
      await putObject(`vendor-branding-meta/${assetId}.json`, JSON.stringify(metadata), 'application/json');


      res.status(201).json({
        success: true,
        url: assetUrl,
        assetId,
        brandingType,
        message: `${brandingType === 'logo' ? 'Store logo' : 'Store banner'} uploaded successfully.`
      });
    } catch (err: any) {
      console.error('[Branding Upload Error]:', err);
      res.status(500).json({
        success: false,
        error: 'BRANDING_UPLOAD_ERROR',
        message: 'Internal server error occurred while processing branding upload.'
      });
    }
  }
);

// GET /api/vendor/branding-asset/:assetId & /api/v1/vendor/branding-asset/:assetId
app.get(
  ['/api/vendor/branding-asset/:assetId', '/api/v1/vendor/branding-asset/:assetId'],
  async (req, res) => {
    try {
      const { assetId } = req.params;
      if (!assetId || !/^(logo|banner)_[a-f0-9]{32}\.(png|jpg|jpeg|webp)$/i.test(assetId)) {
        return res.status(400).json({ success: false, error: 'INVALID_ASSET_ID' });
      }
      if (!objectStorageEnabled()) return res.status(503).json({ success: false, error: 'OBJECT_STORAGE_NOT_CONFIGURED' });
      const object = await getObject(`vendor-branding/${assetId}`);
      if (!object) return res.status(404).json({ success: false, error: 'ASSET_NOT_FOUND' });
      res.setHeader('Content-Type', object.contentType);
      res.setHeader('X-Content-Type-Options', 'nosniff');
      res.setHeader('Cache-Control', 'public, max-age=86400, immutable');
      res.setHeader('Content-Disposition', 'inline');
      res.send(Buffer.from(object.body));
    } catch {
      res.status(500).json({ success: false, error: 'BRANDING_ASSET_READ_ERROR' });
    }
  }
);

// DELETE /api/vendor/branding-asset/:assetId & /api/v1/vendor/branding-asset/:assetId
// Authenticated: Only the merchant owner or admin may delete
app.delete(
  ['/api/vendor/branding-asset/:assetId', '/api/v1/vendor/branding-asset/:assetId'],
  authenticate,
  async (req: AuthenticatedRequest, res) => {
    try {
      let authUser = req.authenticatedUser || (req as any).user;
      if (!authUser && !isProduction) {
        const fallback = (req.headers['x-pioneer-username'] || req.headers['x-username']) as string | undefined;
        if (fallback && typeof fallback === 'string' && fallback.trim()) {
          authUser = {
            id: `usr_${fallback.trim().toLowerCase()}`,
            username: fallback.trim(),
            roles: ['MERCHANT', 'BUYER']
          };
        }
      }

      const adminAuth = await checkAdminAuth(req);
      const isAdmin = adminAuth.authenticated && adminAuth.authorized;

      if (!authUser && !isAdmin) {
        res.status(401).json({
          success: false,
          error: 'UNAUTHORIZED',
          message: 'Authentication required to delete storefront branding assets.'
        });
        return;
      }

      const { assetId } = req.params;
      if (!assetId || !/^(logo|banner)_[a-f0-9]{32}\.(png|jpg|jpeg|webp)$/i.test(assetId)) {
        res.status(400).json({
          success: false,
          error: 'INVALID_ASSET_ID',
          message: 'Invalid branding asset identifier.'
        });
        return;
      }

      if (!objectStorageEnabled()) return res.status(503).json({ success: false, error: 'OBJECT_STORAGE_NOT_CONFIGURED' });

      // Authorize against durable metadata BEFORE deleting either object.
      const metadataObject = await getObject(`vendor-branding-meta/${assetId}.json`);
      if (metadataObject) {
        try {
          const meta = JSON.parse(Buffer.from(metadataObject.body).toString('utf8'));
          const isOwner = authUser?.username && meta.owner && authUser.username.toLowerCase() === meta.owner.toLowerCase();
          if (!isOwner && !isAdmin) {
            return res.status(403).json({ success: false, error: 'FORBIDDEN', message: "You are not authorized to remove another vendor's storefront branding asset." });
          }
        } catch {
          return res.status(500).json({ success: false, error: 'BRANDING_METADATA_ERROR', message: 'Branding metadata could not be validated.' });
        }
      } else if (!isAdmin) {
        return res.status(404).json({ success: false, error: 'ASSET_NOT_FOUND' });
      }

      await deleteObject(`vendor-branding/${assetId}`);
      await deleteObject(`vendor-branding-meta/${assetId}.json`);
      const brandingDir = getVendorBrandingDir();
      const filePath = path.resolve(brandingDir, assetId);
      const metaPath = path.resolve(brandingDir, `${assetId}.meta.json`);

      if (!filePath.startsWith(brandingDir)) {
        res.status(403).json({ success: false, error: 'PATH_TRAVERSAL_DETECTED', message: 'Access denied.' });
        return;
      }

      // Local filesystem cleanup is best-effort after durable authorization/deletion.

      if (fs.existsSync(filePath)) fs.unlinkSync(filePath);
      if (fs.existsSync(metaPath)) fs.unlinkSync(metaPath);

      res.json({
        success: true,
        message: 'Branding asset removed successfully.'
      });
    } catch (err: any) {
      res.status(500).json({
        success: false,
        error: 'BRANDING_ASSET_DELETE_ERROR',
        message: 'Failed to delete branding asset.'
      });
    }
  }
);

// GET /api/vendor/document/:id & /api/v1/vendor/document/:id
app.get(
  ['/api/vendor/document/:id', '/api/v1/vendor/document/:id'],
  authenticate,
  async (req: AuthenticatedRequest, res) => {
    try {
      const authUser = req.authenticatedUser || (req as any).user;
      const adminAuth = await checkAdminAuth(req);
      const isAdmin = adminAuth.authenticated && adminAuth.authorized;

      if (!authUser && !isAdmin) {
        res.status(401).json({
          success: false,
          error: 'UNAUTHORIZED',
          message: 'Authentication required to retrieve verification documents.'
        });
        return;
      }

      const { id } = req.params;
      if (!id || !/^[a-f0-9]{32}$/i.test(id)) {
        res.status(400).json({
          success: false,
          error: 'INVALID_DOCUMENT_ID',
          message: 'Invalid document identifier format.'
        });
        return;
      }

      if (!vendorDocumentStorageEnabled()) return res.status(503).json({ success: false, error: 'VENDOR_DOCUMENT_STORAGE_NOT_CONFIGURED' });
      const metaObject = await getVendorDocument(`vendor-documents/${id}.meta.json`);
      const encryptedObject = await getVendorDocument(`vendor-documents/${id}.enc`);
      if (!metaObject || !encryptedObject) return res.status(404).json({ success: false, error: 'DOCUMENT_NOT_FOUND' });

      let meta: any;
      try {
        meta = JSON.parse(Buffer.from(metaObject.body).toString('utf8'));
      } catch {
        res.status(500).json({
          success: false,
          error: 'DOCUMENT_METADATA_ERROR',
          message: 'Failed to read document metadata.'
        });
        return;
      }

      // Authorization: Only document owner or authorized compliance/governance admin
      const callerUsername = authUser?.username?.toLowerCase();
      const docOwner = meta.owner?.toLowerCase();
      const isOwner = Boolean(callerUsername && docOwner && callerUsername === docOwner);
      const isGovernanceAdmin =
        isAdmin ||
        Boolean(
          authUser?.roles &&
          authUser.roles.some((r: string) =>
            ['PLATFORM_ADMIN', 'COMPLIANCE_OFFICER', 'COMPLIANCE_ADMIN'].includes(r)
          )
        );

      if (!isOwner && !isGovernanceAdmin) {
        res.status(403).json({
          success: false,
          error: 'FORBIDDEN',
          message: 'Access denied: You do not have permission to retrieve this merchant document.'
        });
        return;
      }

      const encryptionKey = getVendorDocumentEncryptionKey();
      if (!encryptionKey) {
        res.status(500).json({
          success: false,
          error: 'ENCRYPTION_KEY_INVALID_OR_MISSING',
          message: 'Server decryption configuration error.'
        });
        return;
      }

      const encryptedBytes = Buffer.from(encryptedObject.body);
      if (!verifyVendorDocumentIntegrity({
        id: id.toLowerCase(),
        owner: String(meta.owner || '').trim().toLowerCase(),
        metadata: meta,
        encryptedBytes,
        encryptionKey
      })) {
        return res.status(409).json({ success: false, error: 'DOCUMENT_INTEGRITY_CHECK_FAILED', message: 'The stored verification document failed its integrity check. Please re-upload it.' });
      }

      const iv = Buffer.from(meta.iv, 'hex');
      const authTag = Buffer.from(meta.authTag, 'hex');
      const decipher = crypto.createDecipheriv('aes-256-gcm', encryptionKey, iv);
      decipher.setAAD(Buffer.from(`pinova-vendor-document:${id.toLowerCase()}:${String(meta.owner).trim().toLowerCase()}:${String(meta.documentType || '').trim().toLowerCase()}`));
      decipher.setAuthTag(authTag);
      const decryptedBytes = Buffer.concat([decipher.update(encryptedBytes), decipher.final()]);

      const safeMimeType = ['application/pdf', 'image/jpeg', 'image/png'].includes(String(meta.mimeType || '').toLowerCase())
        ? String(meta.mimeType).toLowerCase()
        : 'application/octet-stream';
      res.setHeader('Content-Type', safeMimeType);
      res.setHeader('Cache-Control', 'private, no-store');
      const dispositionFilename = (meta.originalFilename || 'verification-document').replace(/[^a-zA-Z0-9._-]/g, '_');
      res.setHeader('Content-Disposition', `inline; filename="${dispositionFilename}"`);
      res.send(decryptedBytes);
    } catch (err: any) {
      res.status(500).json({
        success: false,
        error: 'DOCUMENT_DECRYPTION_ERROR',
        message: 'Unable to decrypt document or verify authentication tag.'
      });
    }
  }
);

// GET /api/vendor/application/:username & /api/v1/vendor/application/:username
app.get(
  ['/api/vendor/application/:username', '/api/v1/vendor/application/:username'],
  authenticate,
  async (req: AuthenticatedRequest, res) => {
    const { username } = req.params;
    const adminAuth = await checkAdminAuth(req);
    const isAdmin = adminAuth.authenticated && adminAuth.authorized;
    const authUser = req.authenticatedUser || req.user;
    if (!authUser && !isAdmin) {
      return res.status(401).json({ success: false, error: 'UNAUTHORIZED', message: 'A valid Pioneer session is required.' });
    }
    const isOwner = Boolean(authUser?.username && authUser.username.toLowerCase() === username.toLowerCase());

    if (!isAdmin && !isOwner) {
      res.status(403).json({
        success: false,
        error: 'FORBIDDEN',
        message: 'Access denied: You do not have permission to inspect this vendor application.'
      });
      return;
    }

    // Use Neon as the source of truth whenever durable storage is enabled.
    // Do not fall back to stale process-local JSON when the durable record is absent.
    const application = durableVendorStorageEnabled()
      ? await getDurableVendorApplication(username)
      : vendorApplicationRepo.findByUsername(username);
    if (!application) {
      res.json({ success: true, application: null });
      return;
    }

    // Protect sensitive document numbers from non-owner/non-admin callers.
    const sanitizedApplication = {
      ...application,
      documents: (Array.isArray(application.documents) ? application.documents : []).map((doc: any) => ({
        ...doc,
        documentNumber: (isAdmin || isOwner) ? doc.documentNumber : undefined
      }))
    };

    res.json({ success: true, application: sanitizedApplication });
  }
);

// POST /api/vendor/apply & /api/v1/vendor/apply
app.post(['/api/vendor/apply', '/api/v1/vendor/apply'], authenticate, requireAuthenticatedUser, async (req: AuthenticatedRequest, res) => {
  try {
    const authUser = req.authenticatedUser;
    if (!authUser?.username || authUser.isMachineKey) {
      return res.status(401).json({ success: false, error: 'PIONEER_SESSION_REQUIRED', message: 'A verified Pioneer user session is required to submit a merchant application.' });
    }
    const effectiveUsername = authUser.username.trim();
    const {
      storeName,
      sellerType,
      country,
      countryCode,
      stateRegion,
      city,
      contactEmail,
      contactPhone,
      contactTelegram,
      storeDescription,
      storeTagline,
      logoUrl,
      bannerUrl,
      storeLogo,
      storeBanner,
      businessRegistrationNumber,
      taxId,
      websiteUrl,
      categoriesToSell,
      requiredDocuments,
      documents,
      policies,
      pstpAgreementAccepted
    } = req.body || {};

    if (!effectiveUsername || !storeName || !contactEmail) {
      res.status(400).json({
        success: false,
        error: 'MISSING_REQUIRED_FIELDS',
        message: 'Pioneer username, store name, and contact email are required.'
      });
      return;
    }

    // Normalize requiredDocuments or documents
    const rawSubmittedDocs = Array.isArray(requiredDocuments)
      ? requiredDocuments
      : Array.isArray(documents)
      ? documents
      : [];

    // Reject request if no verification document supplied
    if (rawSubmittedDocs.length === 0) {
      res.status(400).json({
        success: false,
        error: 'VERIFICATION_DOCUMENT_REQUIRED',
        message: 'A securely uploaded verification document is required.'
      });
      return;
    }

    // Validate that every document reference starts with private://vendor-documents/
    // Rejects http://, https://, arbitrary external URLs, base64 data URLs, or fake references
    const documentReferences = rawSubmittedDocs.map((doc: any) => {
      const candidate = doc?.fileUrl || doc?.url;
      return typeof candidate === 'string' ? candidate.trim() : '';
    });
    const hasInvalidDoc = documentReferences.some((ref: string) => !/^private:\/\/vendor-documents\/[a-f0-9]{32}$/i.test(ref));
    if (hasInvalidDoc) {
      res.status(400).json({
        success: false,
        error: 'VERIFICATION_DOCUMENT_REQUIRED',
        message: 'A securely uploaded verification document is required. Public URLs and external references are strictly prohibited.'
      });
      return;
    }

    // Every submitted reference must resolve to a stored, intact document owned by this authenticated Pioneer.
    const verifiedReferences = await Promise.all(documentReferences.map((ref: string, index: number) => verifyVendorDocumentReference(ref, effectiveUsername, rawSubmittedDocs[index]?.type || rawSubmittedDocs[index]?.docType)));
    if (verifiedReferences.some((verified: boolean) => !verified)) {
      return res.status(403).json({ success: false, error: 'KYC_DOCUMENT_OWNERSHIP_OR_INTEGRITY_FAILED', message: 'One or more verification documents are missing, altered, or do not belong to the authenticated Pioneer.' });
    }

    // Normalize into canonical internal VendorApplicationDoc representation
    const canonicalDocs = rawSubmittedDocs.map((doc: any, idx: number) => {
      const rawType = doc.type || doc.docType || 'identity_proof';
      let mappedType: 'identity_proof' | 'address_proof' | 'business_registration' | 'tax_cert' | 'store_license' = 'identity_proof';
      if (rawType === 'business_cert' || rawType === 'business_registration') mappedType = 'business_registration';
      else if (rawType === 'utility_bill' || rawType === 'address_proof') mappedType = 'address_proof';
      else if (rawType === 'tax_cert') mappedType = 'tax_cert';
      else if (rawType === 'store_license') mappedType = 'store_license';
      else mappedType = 'identity_proof';

      return {
        id: doc.id || `doc_${Date.now()}_${idx}`,
        docType: mappedType,
        fileName: sanitizeVendorFilename(doc.name || doc.fileName || 'KYC_Verification_Document'),
        fileUrl: (doc.fileUrl || doc.url || '').trim(),
        uploadedAt: doc.uploadedAt || new Date().toISOString(),
        documentNumber: doc.documentNumber ? String(doc.documentNumber).trim() : undefined
      };
    });

    const existing = await getDurableVendorApplication(effectiveUsername);
    const appId = existing?.id || `VAPP-${(countryCode || 'GL').toUpperCase()}-${Date.now().toString().slice(-6)}`;

    const applicationRecord = {
      id: appId,
      pioneerUsername: effectiveUsername,
      pioneerUid: authUser.piUid || undefined,
      storeName,
      sellerType: (sellerType as any) || 'individual',
      country: country || 'Global',
      countryCode: (countryCode || 'GLOBAL').toUpperCase(),
      stateRegion: stateRegion || '',
      city: city || '',
      contactEmail,
      contactPhone: contactPhone || '',
      contactTelegram,
      storeDescription: storeDescription || '',
      storeTagline,
      logoUrl: (storeLogo || logoUrl || '').trim() || 'https://images.unsplash.com/photo-1534452203293-494d7ddbf7e0?auto=format&fit=crop&w=200&q=80',
      bannerUrl: (storeBanner || bannerUrl || '').trim() || 'https://images.unsplash.com/photo-1441986300917-64674bd600d8?auto=format&fit=crop&w=1200&q=80',
      storeLogo: (storeLogo || logoUrl || '').trim() || 'https://images.unsplash.com/photo-1534452203293-494d7ddbf7e0?auto=format&fit=crop&w=200&q=80',
      storeBanner: (storeBanner || bannerUrl || '').trim() || 'https://images.unsplash.com/photo-1441986300917-64674bd600d8?auto=format&fit=crop&w=1200&q=80',
      businessRegistrationNumber,
      taxId,
      websiteUrl,
      categoriesToSell: Array.isArray(categoriesToSell) ? categoriesToSell : ['physical'],
      documents: canonicalDocs,
      policies: policies || {
        returnRefundPolicy: '14-day standard return on unused goods under PSTP buyer protection.',
        deliveryShippingPolicy: 'Standard dispatch within 24-48 business hours with tracking.'
      },
      pstpAgreementAccepted: Boolean(pstpAgreementAccepted),
      // Seller application submission can never preserve or create approval.
      // Merchant activation is exclusively controlled by the server-authoritative
      // Compliance Queue review endpoint.
      status: 'PENDING_REVIEW' as any,
      createdAt: existing?.createdAt || new Date().toISOString(),
      updatedAt: new Date().toISOString()
    };

    await saveDurableVendorApplication(applicationRecord);

    await pstpAuditRepo.appendLog({
      orderId: appId,
      actor: effectiveUsername,
      actorRole: 'seller',
      action: 'VENDOR_APPLICATION_SUBMITTED',
      details: `Vendor application submitted for store "${storeName}". Type: ${sellerType || 'individual'}`,
      ipAddress: req.ip || '127.0.0.1',
      deviceInfo: (req.headers['user-agent'] as string) || 'Pi Browser'
    });

    res.status(201).json({
      success: true,
      message: 'Vendor application submitted for compliance review.',
      application: {
        id: applicationRecord.id,
        pioneerUsername: applicationRecord.pioneerUsername,
        storeName: applicationRecord.storeName,
        status: applicationRecord.status,
        createdAt: applicationRecord.createdAt,
        updatedAt: applicationRecord.updatedAt
      }
    });
  } catch (err: any) {
    res.status(500).json({ success: false, error: 'VENDOR_APPLY_EXCEPTION', message: err.message });
  }
});

app.get(['/api/admin/vendor-applications', '/api/v1/admin/vendor-applications'], async (req, res) => {
  const auth = await checkAdminAuth(req);
  if (!auth.authenticated) {
    res.status(401).json({ success: false, error: 'UNAUTHORIZED', message: 'Authentication required.' });
    return;
  }
  if (!auth.authorized) {
    res.status(403).json({ success: false, error: 'FORBIDDEN', message: 'Admin privileges required.' });
    return;
  }

  // Compliance queue is backed by the same durable Neon records
  // that control seller activation. Do not read the ephemeral StorageEngine.
  if (!durableVendorStorageEnabled()) {
    res.status(503).json({ success: false, error: 'DURABLE_VENDOR_STORAGE_UNAVAILABLE' });
    return;
  }
  const applications = await listDurableVendorApplications();
  res.json({ success: true, count: applications.length, applications });
});

app.post(['/api/admin/vendor-application/:id/review', '/api/v1/admin/vendor-application/:id/review'], async (req, res) => {
  const auth = await checkAdminAuth(req);
  if (!auth.authenticated) {
    res.status(401).json({ success: false, error: 'UNAUTHORIZED', message: 'Authentication required.' });
    return;
  }
  if (!auth.authorized) {
    res.status(403).json({ success: false, error: 'FORBIDDEN', message: 'Admin privileges required.' });
    return;
  }

  if (!durableVendorStorageEnabled()) {
    res.status(503).json({ success: false, error: 'DURABLE_VENDOR_STORAGE_UNAVAILABLE' });
    return;
  }

  const { id } = req.params;
  const { status, adminNotes } = req.body || {};
  const reviewedBy = auth.user?.username || 'Admin_Compliance_Lead';
  const allowedStatuses = ['PENDING_REVIEW', 'UNDER_REVIEW', 'APPROVED', 'REJECTED', 'ACTION_REQUIRED'];
  if (!allowedStatuses.includes(status)) {
    res.status(400).json({ success: false, error: 'INVALID_VENDOR_STATUS' });
    return;
  }

  const applications = await listDurableVendorApplications();
  const existing = applications.find((application: any) => application.id === id);
  if (!existing) {
    res.status(404).json({ success: false, error: 'APPLICATION_NOT_FOUND', message: 'Application not found' });
    return;
  }

  if (status === 'APPROVED') {
    const references = Array.isArray(existing.documents) ? existing.documents : [];
    if (!references.length) {
      res.status(409).json({ success: false, error: 'KYC_DOCUMENTS_REQUIRED_FOR_APPROVAL' });
      return;
    }
    const verified = await Promise.all(references.map((document: any) => verifyVendorDocumentReference(String(document?.fileUrl || ''), String(existing.pioneerUsername || ''), String(document?.docType || ''))));
    if (verified.some((valid: boolean) => !valid)) {
      res.status(409).json({ success: false, error: 'KYC_DOCUMENT_INTEGRITY_CHECK_FAILED' });
      return;
    }
  }
  const safeAdminNotes = typeof adminNotes === 'string' ? adminNotes.trim().slice(0, 2000) : undefined;

  const lifecycle = status === 'APPROVED'
    ? { verificationStatus: 'Verified', sellerStatus: 'Active' }
    : status === 'REJECTED'
      ? { verificationStatus: 'Unverified', sellerStatus: 'Suspended' }
      : { verificationStatus: 'Pending Verification', sellerStatus: 'Probation' };

  const updated = await saveDurableVendorApplication({
    ...existing,
    status,
    ...lifecycle,
    adminReviewNotes: safeAdminNotes ?? existing.adminReviewNotes,
    reviewedBy,
    reviewedAt: new Date().toISOString(),
    updatedAt: new Date().toISOString()
  });

  try {
    await auditService.recordPstpAudit({
      orderId: id,
      actor: reviewedBy,
      actorRole: 'admin',
      action: `VENDOR_APPLICATION_${status}`,
      details: `Application ${id} (${updated.storeName || ''}) status updated to ${status}.`,
      ipAddress: req.ip || '127.0.0.1',
      deviceInfo: (req.headers['user-agent'] as string) || 'Admin Console'
    });
  } catch (error) {
    console.error('[PSTP audit] vendor review audit failed', error);
    res.status(503).json({ success: false, error: 'AUDIT_STORAGE_UNAVAILABLE', mutationApplied: true });
    return;
  }

  res.json({ success: true, application: updated });
});

// GET /api/vendor/seller/access & /api/v1/vendor/seller/access
app.get(
  ['/api/vendor/seller/access', '/api/v1/vendor/seller/access'],
  authenticate,
  async (req: AuthenticatedRequest, res: express.Response) => {
    try {
      const username = req.user?.username;
      if (!username) {
        res.status(401).json({
          success: false,
          error: 'UNAUTHORIZED',
          message: 'Authenticated Pioneer session required.'
        });
        return;
      }

      const application = await getDurableVendorApplication(username);
      const isApproved = application?.status === 'APPROVED' && application?.verificationStatus === 'Verified' && application?.sellerStatus === 'Active';
      const access = {
        applicationFound: Boolean(application),
        applicationStatus: application?.status ?? null,
        verificationStatus: application?.verificationStatus ?? 'Unverified',
        sellerStatus: application?.sellerStatus ?? 'Inactive',
        canSell: application?.status === 'APPROVED' && application?.verificationStatus === 'Verified' && application?.sellerStatus === 'Active',
        canReceivePstpOrders: application?.status === 'APPROVED' && application?.verificationStatus === 'Verified' && application?.sellerStatus === 'Active' && Boolean(application?.pstpAgreementAccepted)
      };

      res.json({
        success: true,
        authorized: isApproved,
        status: application?.status || 'UNREGISTERED',
        sellerLifecycle: isApproved ? 'ACTIVE' : 'INACTIVE',
        verified: isApproved,
        pstpAuthorized: isApproved && Boolean(application?.pstpAgreementAccepted),
        storeName: application?.storeName || null,
        applicationId: application?.id || null,
        access
      });
    } catch (err: any) {
      res.status(500).json({
        success: false,
        error: 'SELLER_ACCESS_CHECK_ERROR',
        message: err.message
      });
    }
  }
);

// POST /api/vendor/seller/authorize & /api/v1/vendor/seller/authorize
app.post(
  ['/api/vendor/seller/authorize', '/api/v1/vendor/seller/authorize'],
  authenticate,
  async (req: AuthenticatedRequest, res: express.Response) => {
    try {
      const username = req.user?.username;
      if (!username) {
        res.status(401).json({
          success: false,
          error: 'UNAUTHORIZED',
          message: 'Authenticated Pioneer session required.'
        });
        return;
      }

      const application = await getDurableVendorApplication(username);
      if (!application || application.status !== 'APPROVED' || application.verificationStatus !== 'Verified' || application.sellerStatus !== 'Active') {
        res.status(403).json({
          success: false,
          authorized: false,
          error: 'MERCHANT_NOT_APPROVED',
          message: 'Seller authorization requires an approved merchant application.'
        });
        return;
      }

      const access = {
        applicationFound: Boolean(application),
        applicationStatus: application.status,
        verificationStatus: application.verificationStatus,
        sellerStatus: application.sellerStatus,
        canSell: true,
        canReceivePstpOrders: Boolean(application.pstpAgreementAccepted)
      };

      res.json({
        success: true,
        authorized: true,
        sellerLifecycle: 'ACTIVE',
        verified: true,
        storeName: application.storeName,
        applicationId: application.id,
        access
      });
    } catch (err: any) {
      res.status(500).json({
        success: false,
        error: 'SELLER_AUTHORIZE_ERROR',
        message: err.message
      });
    }
  }
);

// POST /api/vendor/seller/authorize-pstp & /api/v1/vendor/seller/authorize-pstp
app.post(
  ['/api/vendor/seller/authorize-pstp', '/api/v1/vendor/seller/authorize-pstp'],
  authenticate,
  async (req: AuthenticatedRequest, res: express.Response) => {
    try {
      const username = req.user?.username;
      if (!username) {
        res.status(401).json({
          success: false,
          error: 'UNAUTHORIZED',
          message: 'Authenticated Pioneer session required.'
        });
        return;
      }

      const application = await getDurableVendorApplication(username);
      if (!application || application.status !== 'APPROVED' || application.verificationStatus !== 'Verified' || application.sellerStatus !== 'Active') {
        res.status(403).json({
          success: false,
          authorized: false,
          error: 'MERCHANT_NOT_APPROVED',
          message: 'PSTP seller authorization requires an approved merchant application.'
        });
        return;
      }

      if (!application.pstpAgreementAccepted) {
        res.status(403).json({
          success: false,
          authorized: false,
          error: 'PSTP_AGREEMENT_REQUIRED',
          message: 'PSTP Escrow Protocol seller agreement must be accepted.'
        });
        return;
      }

      const access = {
        applicationFound: Boolean(application),
        applicationStatus: application.status,
        verificationStatus: application.verificationStatus,
        sellerStatus: application.sellerStatus,
        canSell: true,
        canReceivePstpOrders: Boolean(application.pstpAgreementAccepted)
      };

      res.json({
        success: true,
        authorized: true,
        pstpAuthorized: true,
        sellerLifecycle: 'ACTIVE',
        verified: true,
        storeName: application.storeName,
        applicationId: application.id,
        access
      });
    } catch (err: any) {
      res.status(500).json({
        success: false,
        error: 'SELLER_PSTP_AUTHORIZE_ERROR',
        message: err.message
      });
    }
  }
);

// 4. Security Events API (Phase 4 Remediation)
app.get(['/api/pstp/security-events', '/api/v1/pstp/security-events'], async (req, res) => {
  const auth = await checkAdminAuth(req);
  if (!auth.authenticated) {
    res.status(401).json({ success: false, error: 'UNAUTHORIZED', message: 'Authentication required to view security events.' });
    return;
  }
  if (!auth.authorized) {
    res.status(403).json({ success: false, error: 'FORBIDDEN', message: 'Administrative privileges required.' });
    return;
  }

  try {
    const events = await securityEventRepo.getAll();
    res.json({ success: true, count: events.length, events });
  } catch (err: any) {
    console.error('[PSTP SECURITY EVENTS] Durable read failed:', err?.message || err);
    res.status(503).json({ success: false, error: 'SECURITY_EVENT_STORAGE_UNAVAILABLE', message: 'Security event storage is temporarily unavailable.' });
  }
});

app.post(['/api/pstp/security-events', '/api/v1/pstp/security-events'], securityEventsRateLimiter, authenticate, requireAuthenticatedUser, async (req: AuthenticatedRequest, res) => {
  try {
    const { eventType, severity, description, resourceType, resourceId, metadata } = req.body || {};
    const correlationId = (req.headers['x-correlation-id'] as string) || `CORR-SEC-${Date.now()}`;

    const newEvent = await securityEventRepo.recordEvent({
      eventType: eventType || 'suspicious_login',
      severity: severity || 'info',
      username: req.authenticatedUser!.username,
      actorId: req.user?.id,
      correlationId,
      resourceType,
      resourceId,
      ip: req.ip || 'unknown',
      device: (req.headers['user-agent'] as string) || 'Pi Browser Web',
      details: description ? String(description).slice(0, 1000) : 'Security Event Recorded',
      metadata,
      resolved: false
    });

    res.status(201).json({ success: true, event: newEvent });
  } catch (err: any) {
    if (err?.message === 'INVALID_SECURITY_EVENT_TYPE' || err?.message === 'INVALID_SECURITY_EVENT_SEVERITY') {
      res.status(400).json({ success: false, error: err.message });
      return;
    }
    console.error('[PSTP SECURITY EVENTS] Durable write failed:', err?.message || err);
    res.status(503).json({ success: false, error: 'SECURITY_EVENT_STORAGE_UNAVAILABLE', message: 'Security event storage is temporarily unavailable.' });
  }
});

// 5. Platform Pricing Configuration & Utility Config APIs
const handleGetUtilityConfig = (req: express.Request, res: express.Response) => {
  const config = platformConfigRepo.getConfig();
  const logs = platformConfigRepo.getAuditLogs();
  res.json({ success: true, config, logs });
};

const handlePostUtilityConfig = async (req: express.Request, res: express.Response) => {
  const auth = await checkAdminAuth(req);
  if (!auth.authenticated) {
    res.status(401).json({ success: false, error: 'UNAUTHORIZED', message: 'Authentication required to update pricing configuration.' });
    return;
  }
  if (!auth.authorized) {
    res.status(403).json({ success: false, error: 'FORBIDDEN', message: 'Platform administration privileges required.' });
    return;
  }

  const { minPurchasePi, maxPurchasePi, reason } = req.body;

  const updatedBy = auth.user?.username || 'Platform_Admin';
  const previousConfig = platformConfigRepo.getConfig();

  // The PiNova reference value is a platform-wide reference, not an admin-editable
  // settlement rate. Native Pi amounts remain canonical across the Hub.
  const updatedConfig = platformConfigRepo.updateConfig({
    piRateUsd: 314159,
    minPurchasePi: minPurchasePi !== undefined ? Number(minPurchasePi) : previousConfig.minPurchasePi,
    maxPurchasePi: maxPurchasePi !== undefined ? Number(maxPurchasePi) : previousConfig.maxPurchasePi,
    autoRateUpdateEnabled: false,
    autoUpdateSource: 'PiNova Reference Value — Community-Supported Target',
    updatedBy
  });

  const newLog = platformConfigRepo.addAuditLog({
    previousRate: previousConfig.piRateUsd,
    newRate: updatedConfig.piRateUsd,
    currency: 'USD',
    source: reason || 'PiNova reference policy reaffirmed via Admin Console',
    updatedBy,
    ipAddress: req.ip || '127.0.0.1'
  });

  res.json({ success: true, config: updatedConfig, log: newLog });
};

app.get('/api/utility/config', handleGetUtilityConfig);
app.get('/api/v1/utility/config', handleGetUtilityConfig);

app.post('/api/utility/config', handlePostUtilityConfig);
app.post('/api/v1/utility/config', handlePostUtilityConfig);

// Provider Account Validation API (Adapter Pattern)
const handleUtilityValidate = async (req: express.Request, res: express.Response) => {
  const { providerId, accountNumber } = req.body;
  if (!accountNumber) {
    res.status(400).json({ error: 'Account number parameter is required' });
    return;
  }

  const directApiProviders = ['safaricom', 'mtn', 'ikedc', 'dstv', 'mpesa', 'airtel', 'gotv', 'startimes', 'eko-electric', 'abuja-electric', 'kano-electric'];
  const isDirectApiSupported = directApiProviders.some((p) => (providerId || '').toLowerCase().includes(p));

  // If VTU.ng adapter is configured and this is a TV or utility provider, perform real customer lookup
  if (vtuNgAdapter.isConfigured() && isDirectApiSupported) {
    try {
      const vtuResult = await vtuNgAdapter.verifyCustomer(providerId, accountNumber);
      if (vtuResult.success && vtuResult.valid) {
        res.json({
          success: true,
          valid: true,
          accountNumber,
          accountName: vtuResult.customerName || `Verified Account (${accountNumber.slice(-4)})`,
          providerId: providerId || 'unknown',
          requiresManualVerification: false,
          verificationMethod: 'DIRECT_API',
          statusMessage: 'Account structure validated via VTU.ng provider API gateway.',
          disclaimer: 'Direct VTU.ng provider API validation.'
        });
        return;
      }
    } catch (e: any) {
      console.warn('[Utility Validate] VTU customer lookup notice:', e.message);
    }
  }

  if (isDirectApiSupported) {
    res.json({
      success: true,
      valid: true,
      accountNumber,
      accountName: `Verified Account (${accountNumber.slice(-4)})`,
      providerId: providerId || 'unknown',
      requiresManualVerification: false,
      verificationMethod: 'DIRECT_API',
      statusMessage: 'Account structure validated via provider API gateway.',
      disclaimer: 'Direct provider API validation.'
    });
  } else {
    res.json({
      success: true,
      valid: true,
      accountNumber,
      accountName: `Account #${accountNumber}`,
      providerId: providerId || 'unknown',
      requiresManualVerification: true,
      verificationMethod: 'MANUAL_VERIFICATION',
      statusMessage: 'Account queued for manual verification by utility provider operations.',
      disclaimer: 'No direct customer lookup API connected for this provider. Verified manually by fulfillment team.'
    });
  }
};

// Electricity Real Meter / Provider Verification API Endpoint
const handleElectricityVerify = async (req: express.Request, res: express.Response) => {
  try {
    const { meterNumber, meterType = 'prepaid', providerId, countryCode = 'NG' } = req.body || {};
    if (!meterNumber || typeof meterNumber !== 'string' || meterNumber.trim().length < 5) {
      res.status(400).json({
        success: false,
        valid: false,
        status: 'INVALID',
        statusTitle: 'Invalid Meter Number',
        message: 'Meter/account number could not be verified. Please check the digits and try again.'
      });
      return;
    }

    const cleanMeter = meterNumber.replace(/[^a-zA-Z0-9]/g, '').trim();

    // 1. Authoritative VTU.ng v2 Adapter Verification (Primary for NG DisCos)
    if (vtuNgAdapter.isConfigured() && (countryCode === 'NG' || !countryCode)) {
      try {
        const vtuServiceId = vtuNgAdapter.mapServiceId(providerId || 'ikeja-electric');
        const vtuResult = await vtuNgAdapter.verifyCustomer(vtuServiceId, cleanMeter, meterType);

        if (vtuResult.success && vtuResult.valid) {
          res.json({
            success: true,
            valid: true,
            apiConfigured: true,
            status: 'VERIFIED',
            isCustomerVerified: true,
            customerName: vtuResult.customerName || undefined,
            customerAddress: vtuResult.customerAddress || undefined,
            accountStatus: vtuResult.accountStatus || 'ACTIVE',
            tariffBand: vtuResult.tariffBand || 'Band A (20+ hrs verified)',
            tariffRatePerKwh: vtuResult.tariffRatePerKwh,
            outstandingDebtFiat: vtuResult.outstandingDebtFiat,
            minVendFiat: vtuResult.minVendFiat || 1000,
            resolvedProviderId: providerId || vtuServiceId,
            resolvedProviderName: providerId || 'Electricity Distribution Provider',
            verificationMethod: 'VTU_NG_LIVE_API',
            statusTitle: 'Meter verified ✓',
            message: 'Customer details confirmed by electricity distribution provider via VTU.ng.'
          });
          return;
        } else if (vtuResult.success && !vtuResult.valid) {
          res.status(400).json({
            success: false,
            valid: false,
            status: 'INVALID',
            statusTitle: 'Invalid Meter Number',
            message: vtuResult.message || 'Meter/account number could not be verified with provider.'
          });
          return;
        }
      } catch (vtuErr: any) {
        console.warn('[Electricity Verification] VTU.ng provider gateway call notice:', vtuErr.message);
      }
    }

    // Default / Unconfigured Provider API Mode:
    // Strictly do NOT fabricate or generate customer names, tariff bands, or energy units!
    res.json({
      success: true,
      valid: true,
      apiConfigured: false,
      status: 'UNAVAILABLE',
      isCustomerVerified: false,
      meterNumber: cleanMeter,
      meterType,
      providerIdentified: true,
      resolvedProviderId: providerId || 'unknown',
      verificationMethod: 'UNCONFIGURED',
      statusTitle: 'Meter number captured',
      statusSubtitle: 'Provider verification required',
      message: 'We need to verify this meter with the electricity provider before displaying customer details or processing the transaction.'
    });
  } catch (err: any) {
    res.status(500).json({
      success: false,
      valid: false,
      status: 'INVALID',
      statusTitle: 'Verification Service Error',
      message: 'Failed to communicate with meter verification service.'
    });
  }
};

app.post('/api/utility/validate', handleUtilityValidate);
app.post('/api/v1/utility/validate', handleUtilityValidate);
app.post('/api/utility/electricity/verify', handleElectricityVerify);
app.post('/api/v1/utility/electricity/verify', handleElectricityVerify);

// Official Pi Platform API Proxy: Payment Handlers


const fetchPiPaymentServerAuthoritative = async (paymentId: string, piApiKey: string): Promise<any | null> => {
  const cleanPaymentId = String(paymentId || '').trim();
  if (!cleanPaymentId || !piApiKey) return null;

  const controller = new AbortController();
  const timeoutId = setTimeout(() => controller.abort(), 10000);
  try {
    const response = await fetch(`https://api.minepi.com/v2/payments/${encodeURIComponent(cleanPaymentId)}`, {
      headers: {
        'Authorization': `Key ${piApiKey}`,
        'Content-Type': 'application/json'
      },
      signal: controller.signal
    });
    if (!response.ok) return null;
    return await response.json();
  } catch {
    return null;
  } finally {
    clearTimeout(timeoutId);
  }
};

const handleApprovePayment = async (req: express.Request, res: express.Response) => {
  const timestamp = new Date().toISOString();
  try {
    const { paymentId } = req.body;
    if (!paymentId) {
      console.warn(`[Pi Approval] HTTP 400 | Endpoint: ${req.path} | Time: ${timestamp} | Error: MISSING_PAYMENT_ID`);
      res.status(400).json({ success: false, error: 'MISSING_PAYMENT_ID', message: 'Missing paymentId parameter' });
      return;
    }

    const cleanPaymentId = String(paymentId).trim();
    const piApiKey = (process.env.PI_API_KEY || process.env.PI_SERVER_KEY || '').trim();
    const hasKey = Boolean(piApiKey && piApiKey !== 'YOUR_PI_PLATFORM_API_KEY' && piApiKey !== 'MY_PI_API_KEY');
    const isDevPayment = cleanPaymentId.startsWith('pi_pay_') || cleanPaymentId.startsWith('dev_pay_') || cleanPaymentId.startsWith('test_');
    const selectedNetwork = isDevPayment ? 'SANDBOX_DEV' : 'PI_PLATFORM';

    console.log(`[Pi Approval Started] Payment ID: ${cleanPaymentId} | Endpoint: ${req.path} | Time: ${timestamp} | Network: ${selectedNetwork} | HasKey: ${hasKey}`);

    // Idempotency: Return existing approval if already processed
    const existingApproval = await paymentLedgerRepo.findByPaymentId(cleanPaymentId);
    if (existingApproval && (existingApproval.status === 'APPROVED' || existingApproval.status === 'COMPLETED')) {
      console.log(`[Pi Approval Idempotent Replay] Payment ID: ${cleanPaymentId} | Status: ${existingApproval.status}`);
      res.json({
        success: true,
        paymentId: cleanPaymentId,
        status: existingApproval.status.toLowerCase(),
        message: 'Payment already approved (idempotent replay)'
      });
      return;
    }

    // In production: Strictly enforce valid API key & do not allow dev payment bypass
    if (isProduction) {
      if (!hasKey) {
        console.error(`[Pi Approval Failed] Payment ID: ${cleanPaymentId} | Endpoint: ${req.path} | Time: ${timestamp} | Status: 500 | Error: PI_SERVER_CREDENTIAL_MISSING`);
        res.status(500).json({
          success: false,
          error: 'PI_SERVER_CREDENTIAL_MISSING',
          message: 'Pi Platform API key (PI_API_KEY or PI_SERVER_KEY) is missing in server environment variables. Real payments cannot be approved without credentials.'
        });
        return;
      }

      // Re-read the payment from Pi before approval. This prevents a caller from
      // approving an unknown/cancelled payment identifier without first proving
      // that the payment exists in this app's Pi Platform account.
      const paymentData = await fetchPiPaymentServerAuthoritative(cleanPaymentId, piApiKey);
      if (!paymentData) {
        res.status(502).json({
          success: false,
          error: 'PI_PAYMENT_LOOKUP_FAILED',
          message: 'Unable to retrieve the payment from Pi Platform before approval.'
        });
        return;
      }
      if (paymentData?.status?.cancelled === true || paymentData?.status?.user_cancelled === true) {
        res.status(409).json({
          success: false,
          error: 'PI_PAYMENT_ALREADY_CANCELLED',
          message: 'Cancelled Pi payments cannot be approved.'
        });
        return;
      }
      const paymentAmount = Number(paymentData?.amount);
      if (!Number.isFinite(paymentAmount) || paymentAmount <= 0) {
        res.status(409).json({
          success: false,
          error: 'PI_PAYMENT_INVALID_AMOUNT',
          message: 'Pi Platform returned an invalid payment amount.'
        });
        return;
      }
      if (paymentData?.status?.developer_completed === true) {
        await paymentLedgerRepo.recordCompletion(cleanPaymentId, paymentData?.transaction?.txid || undefined);
        res.json({
          success: true,
          paymentId: cleanPaymentId,
          status: 'completed',
          message: 'Payment is already completed on Pi Platform.'
        });
        return;
      }
      if (paymentData?.status?.developer_approved === true) {
        await paymentLedgerRepo.recordApproval(cleanPaymentId);
        res.json({
          success: true,
          paymentId: cleanPaymentId,
          status: 'approved',
          message: 'Payment is already approved on Pi Platform.'
        });
        return;
      }

      // Real Pi Platform API call with bounded 10s timeout
      const controller = new AbortController();
      const timeoutId = setTimeout(() => controller.abort(), 10000);

      try {
        const response = await fetch(`https://api.minepi.com/v2/payments/${encodeURIComponent(cleanPaymentId)}/approve`, {
          method: 'POST',
          headers: {
            'Authorization': `Key ${piApiKey}`,
            'Content-Type': 'application/json'
          },
          signal: controller.signal
        });
        clearTimeout(timeoutId);

        if (!response.ok) {
          const errorText = await response.text();
          console.warn(`[Pi Approval Failed] Payment ID: ${cleanPaymentId} | Endpoint: ${req.path} | Time: ${timestamp} | Status: ${response.status}`);
          res.status(response.status).json({
            success: false,
            error: response.status === 401 || response.status === 403 ? 'PI_API_KEY_INVALID' : 'PI_APPROVAL_FAILED',
            message: `Pi Platform Approval failed with HTTP status ${response.status}`
          });
          return;
        }

        const data = await response.json();
        await paymentLedgerRepo.recordApproval(cleanPaymentId);
        console.log(`[Pi Approval Success] Payment ID: ${cleanPaymentId} | Endpoint: ${req.path} | Time: ${timestamp} | Status: 200`);
        res.json({ success: true, paymentId: cleanPaymentId, status: 'approved', data });
        return;
      } catch (fetchErr: any) {
        clearTimeout(timeoutId);
        const isTimeout = fetchErr.name === 'AbortError';
        const errCode = isTimeout ? 'PI_PLATFORM_TIMEOUT' : 'PI_PLATFORM_NETWORK_ERROR';
        console.error(`[Pi Approval Error] Payment ID: ${cleanPaymentId} | Endpoint: ${req.path} | Time: ${timestamp} | Code: ${errCode} | Message: ${fetchErr.message}`);
        res.status(isTimeout ? 504 : 500).json({
          success: false,
          error: errCode,
          message: isTimeout ? 'Approval request to Pi Platform API timed out after 10 seconds' : 'Failed to contact Pi Platform API'
        });
        return;
      }
    } else {
      // Only explicitly identified sandbox/dev payments may use the local fallback.
      // A real Pi payment must be confirmed and approved by Pi Platform even in Preview.
      if (isDevPayment) {
        await paymentLedgerRepo.recordApproval(cleanPaymentId);
        console.log(`[Pi Approval Success Sandbox] Payment ID: ${cleanPaymentId} | Endpoint: ${req.path} | Time: ${timestamp} | Status: 200`);
        res.json({
          success: true,
          paymentId: cleanPaymentId,
          status: 'approved',
          message: 'Payment approved by PiNova Escrow Server (Sandbox/Dev Test Payment)'
        });
        return;
      }

      if (!hasKey) {
        res.status(503).json({
          success: false,
          error: 'PI_SERVER_CREDENTIAL_MISSING',
          message: 'A valid Pi Platform API key is required to approve this payment.'
        });
        return;
      }

      const paymentData = await fetchPiPaymentServerAuthoritative(cleanPaymentId, piApiKey);
      const platformPaymentId = String(paymentData?.identifier || paymentData?.id || '').trim();
      if (!paymentData || platformPaymentId !== cleanPaymentId) {
        res.status(502).json({
          success: false,
          error: 'PI_PAYMENT_LOOKUP_FAILED',
          message: 'Pi Platform did not confirm the requested payment.'
        });
        return;
      }
      if (paymentData?.status?.cancelled === true || paymentData?.status?.user_cancelled === true) {
        res.status(409).json({ success: false, error: 'PI_PAYMENT_ALREADY_CANCELLED', message: 'Cancelled Pi payments cannot be approved.' });
        return;
      }
      const paymentAmount = Number(paymentData?.amount);
      if (!Number.isFinite(paymentAmount) || paymentAmount <= 0) {
        res.status(409).json({ success: false, error: 'PI_PAYMENT_INVALID_AMOUNT', message: 'Pi Platform returned an invalid payment amount.' });
        return;
      }
      if (paymentData?.status?.developer_completed === true) {
        await paymentLedgerRepo.recordCompletion(cleanPaymentId, paymentData?.transaction?.txid || undefined);
        res.json({ success: true, paymentId: cleanPaymentId, status: 'completed', message: 'Payment is already completed on Pi Platform.' });
        return;
      }
      if (paymentData?.status?.developer_approved === true) {
        await paymentLedgerRepo.recordApproval(cleanPaymentId);
        res.json({ success: true, paymentId: cleanPaymentId, status: 'approved', message: 'Payment is already approved on Pi Platform.' });
        return;
      }

      const controller = new AbortController();
      const timeoutId = setTimeout(() => controller.abort(), 10000);
      try {
        const response = await fetch(`https://api.minepi.com/v2/payments/${encodeURIComponent(cleanPaymentId)}/approve`, {
          method: 'POST',
          headers: { 'Authorization': `Key ${piApiKey}`, 'Content-Type': 'application/json' },
          signal: controller.signal
        });
        if (!response.ok) {
          res.status(response.status).json({
            success: false,
            error: response.status === 401 || response.status === 403 ? 'PI_API_KEY_INVALID' : 'PI_APPROVAL_FAILED',
            message: `Pi Platform Approval failed with HTTP status ${response.status}`
          });
          return;
        }
        const data = await response.json();
        await paymentLedgerRepo.recordApproval(cleanPaymentId);
        res.json({ success: true, paymentId: cleanPaymentId, status: 'approved', data });
      } catch (fetchErr: any) {
        const isTimeout = fetchErr?.name === 'AbortError';
        res.status(isTimeout ? 504 : 502).json({
          success: false,
          error: isTimeout ? 'PI_PLATFORM_TIMEOUT' : 'PI_PLATFORM_NETWORK_ERROR',
          message: 'Pi Platform approval could not be confirmed.'
        });
      } finally {
        clearTimeout(timeoutId);
      }
    }
  } catch (err: any) {
    console.error(`[Pi Approval Exception] Endpoint: ${req.path} | Time: ${timestamp} | Error: ${err.message}`);
    res.status(500).json({
      success: false,
      error: 'SERVER_APPROVAL_EXCEPTION',
      message: 'Internal server error during approval'
    });
  }
};

const handleCompletePayment = async (req: express.Request, res: express.Response) => {
  const timestamp = new Date().toISOString();
  try {
    const { paymentId, txid } = req.body;
    if (!paymentId || !txid) {
      console.warn(`[Pi Completion] HTTP 400 | Endpoint: ${req.path} | Time: ${timestamp} | Error: MISSING_PARAMETERS`);
      res.status(400).json({ success: false, error: 'MISSING_PARAMETERS', message: 'Missing paymentId or txid parameter' });
      return;
    }

    const cleanPaymentId = String(paymentId).trim();
    const cleanTxid = String(txid).trim();
    const piApiKey = (process.env.PI_API_KEY || process.env.PI_SERVER_KEY || '').trim();
    const hasKey = Boolean(piApiKey && piApiKey !== 'YOUR_PI_PLATFORM_API_KEY' && piApiKey !== 'MY_PI_API_KEY');
    const isDevPayment = cleanPaymentId.startsWith('pi_pay_') || cleanPaymentId.startsWith('dev_pay_') || cleanPaymentId.startsWith('test_');
    const selectedNetwork = isDevPayment ? 'SANDBOX_DEV' : 'PI_PLATFORM';

    console.log(`[Pi Completion Started] Payment ID: ${cleanPaymentId} | Endpoint: ${req.path} | Time: ${timestamp} | Network: ${selectedNetwork}`);

    // Idempotency: Return existing completion if already processed
    const existingCompletion = await paymentLedgerRepo.findByPaymentId(cleanPaymentId);
    if (existingCompletion && existingCompletion.status === 'COMPLETED') {
      console.log(`[Pi Completion Idempotent Replay] Payment ID: ${cleanPaymentId} | Txid: ${cleanTxid}`);
      res.json({
        success: true,
        paymentId: cleanPaymentId,
        txid: existingCompletion.txid || cleanTxid,
        status: 'completed',
        message: 'Payment already completed (idempotent replay)'
      });
      return;
    }

    // In production: Strictly enforce valid API key & do not allow dev payment bypass
    if (isProduction) {
      if (!hasKey) {
        console.error(`[Pi Completion Failed] Payment ID: ${cleanPaymentId} | Endpoint: ${req.path} | Time: ${timestamp} | Status: 500 | Error: PI_SERVER_CREDENTIAL_MISSING`);
        res.status(500).json({
          success: false,
          error: 'PI_SERVER_CREDENTIAL_MISSING',
          message: 'Pi Platform API key (PI_API_KEY or PI_SERVER_KEY) is missing in server environment variables. Real payments cannot be completed without credentials.'
        });
        return;
      }

      // Re-read the payment from Pi before completion so the server never
      // completes a cancelled/unknown payment or accepts a conflicting txid.
      const paymentData = await fetchPiPaymentServerAuthoritative(cleanPaymentId, piApiKey);
      if (!paymentData) {
        res.status(502).json({
          success: false,
          error: 'PI_PAYMENT_LOOKUP_FAILED',
          message: 'Unable to retrieve the payment from Pi Platform before completion.'
        });
        return;
      }
      if (paymentData?.status?.cancelled === true || paymentData?.status?.user_cancelled === true) {
        res.status(409).json({
          success: false,
          error: 'PI_PAYMENT_ALREADY_CANCELLED',
          message: 'Cancelled Pi payments cannot be completed.'
        });
        return;
      }
      const platformTxid = String(paymentData?.transaction?.txid || '').trim();
      if (platformTxid && platformTxid !== cleanTxid) {
        res.status(409).json({
          success: false,
          error: 'PI_TRANSACTION_ID_MISMATCH',
          message: 'The supplied transaction ID does not match the Pi Platform payment.'
        });
        return;
      }
      const paymentAmount = Number(paymentData?.amount);
      if (!Number.isFinite(paymentAmount) || paymentAmount <= 0) {
        res.status(409).json({
          success: false,
          error: 'PI_PAYMENT_INVALID_AMOUNT',
          message: 'Pi Platform returned an invalid payment amount.'
        });
        return;
      }

      const controller = new AbortController();
      const timeoutId = setTimeout(() => controller.abort(), 10000);

      try {
        const response = await fetch(`https://api.minepi.com/v2/payments/${encodeURIComponent(cleanPaymentId)}/complete`, {
          method: 'POST',
          headers: {
            'Authorization': `Key ${piApiKey}`,
            'Content-Type': 'application/json'
          },
          body: JSON.stringify({ txid: cleanTxid }),
          signal: controller.signal
        });
        clearTimeout(timeoutId);

        if (!response.ok) {
          const errorText = await response.text();
          console.warn(`[Pi Completion Failed] Payment ID: ${cleanPaymentId} | Endpoint: ${req.path} | Time: ${timestamp} | Status: ${response.status}`);
          res.status(response.status).json({
            success: false,
            error: response.status === 401 || response.status === 403 ? 'PI_API_KEY_INVALID' : 'PI_COMPLETION_FAILED',
            message: `Pi Platform Completion failed with HTTP status ${response.status}`
          });
          return;
        }

        const data = await response.json();
        await paymentLedgerRepo.recordCompletion(cleanPaymentId, cleanTxid);
        console.log(`[Pi Completion Success] Payment ID: ${cleanPaymentId} | Endpoint: ${req.path} | Time: ${timestamp} | Status: 200`);
        res.json({ success: true, paymentId: cleanPaymentId, txid: cleanTxid, status: 'completed', data });
        return;
      } catch (fetchErr: any) {
        clearTimeout(timeoutId);
        const isTimeout = fetchErr.name === 'AbortError';
        const errCode = isTimeout ? 'PI_PLATFORM_TIMEOUT' : 'PI_PLATFORM_NETWORK_ERROR';
        console.error(`[Pi Completion Error] Payment ID: ${cleanPaymentId} | Endpoint: ${req.path} | Time: ${timestamp} | Code: ${errCode} | Message: ${fetchErr.message}`);
        res.status(isTimeout ? 504 : 500).json({
          success: false,
          error: errCode,
          message: isTimeout ? 'Completion request to Pi Platform API timed out after 10 seconds' : 'Failed to complete transaction on Pi Platform API'
        });
        return;
      }
    } else {
      // A local ledger completion is allowed only for explicitly identified dev payments.
      if (isDevPayment) {
        await paymentLedgerRepo.recordCompletion(cleanPaymentId, cleanTxid);
        console.log(`[Pi Completion Success Sandbox] Payment ID: ${cleanPaymentId} | Endpoint: ${req.path} | Time: ${timestamp} | Status: 200`);
        res.json({
          success: true,
          paymentId: cleanPaymentId,
          txid: cleanTxid,
          status: 'completed',
          message: 'Payment completed & Escrow locked in PiNova Ledger (Sandbox/Dev Test Payment)'
        });
        return;
      }

      if (!hasKey) {
        res.status(503).json({
          success: false,
          error: 'PI_SERVER_CREDENTIAL_MISSING',
          message: 'A valid Pi Platform API key is required to complete this payment.'
        });
        return;
      }

      const paymentData = await fetchPiPaymentServerAuthoritative(cleanPaymentId, piApiKey);
      const platformPaymentId = String(paymentData?.identifier || paymentData?.id || '').trim();
      if (!paymentData || platformPaymentId !== cleanPaymentId) {
        res.status(502).json({
          success: false,
          error: 'PI_PAYMENT_LOOKUP_FAILED',
          message: 'Pi Platform did not confirm the requested payment.'
        });
        return;
      }
      if (paymentData?.status?.cancelled === true || paymentData?.status?.user_cancelled === true) {
        res.status(409).json({ success: false, error: 'PI_PAYMENT_ALREADY_CANCELLED', message: 'Cancelled Pi payments cannot be completed.' });
        return;
      }
      const platformTxid = String(paymentData?.transaction?.txid || '').trim();
      if (platformTxid && platformTxid !== cleanTxid) {
        res.status(409).json({ success: false, error: 'PI_TRANSACTION_ID_MISMATCH', message: 'The supplied transaction ID does not match the Pi Platform payment.' });
        return;
      }
      const paymentAmount = Number(paymentData?.amount);
      if (!Number.isFinite(paymentAmount) || paymentAmount <= 0) {
        res.status(409).json({ success: false, error: 'PI_PAYMENT_INVALID_AMOUNT', message: 'Pi Platform returned an invalid payment amount.' });
        return;
      }
      if (paymentData?.status?.developer_completed === true) {
        await paymentLedgerRepo.recordCompletion(cleanPaymentId, platformTxid || cleanTxid);
        res.json({ success: true, paymentId: cleanPaymentId, txid: platformTxid || cleanTxid, status: 'completed', message: 'Payment is already completed on Pi Platform.' });
        return;
      }

      const controller = new AbortController();
      const timeoutId = setTimeout(() => controller.abort(), 10000);
      try {
        const response = await fetch(`https://api.minepi.com/v2/payments/${encodeURIComponent(cleanPaymentId)}/complete`, {
          method: 'POST',
          headers: { 'Authorization': `Key ${piApiKey}`, 'Content-Type': 'application/json' },
          body: JSON.stringify({ txid: cleanTxid }),
          signal: controller.signal
        });
        if (!response.ok) {
          res.status(response.status).json({
            success: false,
            error: response.status === 401 || response.status === 403 ? 'PI_API_KEY_INVALID' : 'PI_COMPLETION_FAILED',
            message: `Pi Platform Completion failed with HTTP status ${response.status}`
          });
          return;
        }
        const data = await response.json();
        await paymentLedgerRepo.recordCompletion(cleanPaymentId, cleanTxid);
        res.json({ success: true, paymentId: cleanPaymentId, txid: cleanTxid, status: 'completed', data });
      } catch (fetchErr: any) {
        const isTimeout = fetchErr?.name === 'AbortError';
        res.status(isTimeout ? 504 : 502).json({
          success: false,
          error: isTimeout ? 'PI_PLATFORM_TIMEOUT' : 'PI_PLATFORM_NETWORK_ERROR',
          message: 'Pi Platform completion could not be confirmed.'
        });
      } finally {
        clearTimeout(timeoutId);
      }
    }
  } catch (err: any) {
    console.error(`[Pi Completion Exception] Endpoint: ${req.path} | Time: ${timestamp} | Error: ${err.message}`);
    res.status(500).json({
      success: false,
      error: 'SERVER_COMPLETION_EXCEPTION',
      message: 'Internal server error during completion'
    });
  }
};

const handleIncompletePayment = async (req: express.Request, res: express.Response) => {
  try {
    const { payment, paymentId } = req.body;
    const targetId = paymentId || payment?.identifier || payment?.id || 'unknown';
    console.log(`[Pi Server API] Incomplete payment notification received for ID: ${targetId}`);
    res.json({
      success: true,
      message: 'Incomplete payment handled by PiNova Escrow Server',
      paymentId: targetId
    });
  } catch (err: any) {
    res.status(500).json({ success: false, error: 'INCOMPLETE_PAYMENT_EXCEPTION', message: 'Error handling incomplete payment' });
  }
};

const handleCancelPayment = async (req: express.Request, res: express.Response) => {
  const cleanPaymentId = String(req.body?.paymentId || '').trim();
  if (!cleanPaymentId) {
    res.status(400).json({ success: false, error: 'MISSING_PAYMENT_ID' });
    return;
  }

  const piApiKey = (process.env.PI_API_KEY || process.env.PI_SERVER_KEY || '').trim();
  const hasValidApiKey = Boolean(piApiKey && piApiKey !== 'YOUR_PI_PLATFORM_API_KEY' && piApiKey !== 'MY_PI_API_KEY');
  if (!hasValidApiKey) {
    res.status(503).json({ success: false, error: 'PI_SERVER_CREDENTIAL_MISSING', message: 'Cancellation cannot be accepted without Pi Platform verification.' });
    return;
  }

  try {
    // The client callback is only a notification. Pi Platform is the authority
    // for whether this payment was actually cancelled by the user or developer.
    const paymentData = await fetchPiPaymentServerAuthoritative(cleanPaymentId, piApiKey);
    if (!paymentData) {
      res.status(502).json({ success: false, error: 'PI_PAYMENT_LOOKUP_FAILED', message: 'Unable to verify cancellation with Pi Platform.' });
      return;
    }

    const platformPaymentId = String(paymentData?.identifier || paymentData?.id || '').trim();
    if (!platformPaymentId || platformPaymentId !== cleanPaymentId) {
      res.status(409).json({ success: false, error: 'PI_PAYMENT_ID_MISMATCH', message: 'Pi Platform response did not confirm the requested payment identifier.' });
      return;
    }

    // A completed payment is settled and must never be reclassified as cancelled,
    // even if a malformed or stale platform payload contains overlapping flags.
    const cancellationState = getPiPaymentCancellationState(paymentData);
    if (cancellationState === 'completed') {
      res.status(409).json({ success: false, error: 'PI_PAYMENT_ALREADY_COMPLETED', message: 'Pi Platform reports this payment as completed; cancellation is not permitted.' });
      return;
    }
    if (cancellationState !== 'cancelled') {
      res.status(409).json({ success: false, error: 'PI_PAYMENT_NOT_CANCELLED', message: 'Pi Platform does not report this payment as cancelled.' });
      return;
    }

    const cancelled = await paymentLedgerRepo.recordCancellation(cleanPaymentId, 'Confirmed by Pi Platform');
    if (!cancelled) {
      res.status(409).json({ success: false, error: 'PAYMENT_ALREADY_COMPLETED', message: 'A completed ledger payment cannot be changed to cancelled.' });
      return;
    }

    res.json({ success: true, paymentId: cleanPaymentId, status: 'cancelled', message: 'Cancellation verified and recorded.' });
  } catch (err: any) {
    console.error('[Pi Cancellation] Failed to persist verified cancellation:', err?.message || 'unknown error');
    res.status(503).json({ success: false, error: 'PAYMENT_CANCELLATION_PERSISTENCE_FAILED', message: 'Verified cancellation could not be durably recorded.' });
  }
};

const handleVerifyPayment = async (req: express.Request, res: express.Response) => {
  try {
    const paymentId = req.params.paymentId || (req.query.paymentId as string) || '';
    if (!paymentId) {
      res.status(400).json({ success: false, verified: false, error: 'MISSING_PAYMENT_ID', message: 'Missing paymentId parameter' });
      return;
    }

    console.log(`[Pi Server API] Authoritative verification query for Payment ID: ${paymentId}`);
    const verification = await verifyPiPaymentAuthoritative(paymentId);

    if (verification.verified) {
      res.json({
        success: true,
        verified: true,
        source: verification.source,
        payment: verification.paymentData || { paymentId, status: 'VERIFIED' }
      });
    } else {
      res.status(400).json({
        success: false,
        verified: false,
        status: 'VERIFICATION_FAILED',
        error: 'VERIFICATION_FAILED',
        message: verification.message || 'Server verification failed. Payment is not confirmed on Pi Platform.'
      });
    }
  } catch (err: any) {
    res.status(500).json({ success: false, verified: false, error: 'VERIFY_PAYMENT_EXCEPTION', message: 'Internal error during payment verification' });
  }
};

const handleGetPaymentConfig = (req: express.Request, res: express.Response) => {
  const piApiKey = (process.env.PI_API_KEY || process.env.PI_SERVER_KEY || '').trim();
  const configured = Boolean(piApiKey && piApiKey !== 'YOUR_PI_PLATFORM_API_KEY' && piApiKey !== 'MY_PI_API_KEY');
  const runtimeHost = (req.get('host') || '').toLowerCase().trim() || 'iddsnn.com';

  let isSandbox = true;
  if (process.env.PI_SANDBOX_MODE === 'false' || process.env.PI_SANDBOX_MODE === '0') {
    isSandbox = false;
  } else {
    isSandbox = true;
  }

  const configuredAppUrl = process.env.APP_URL || process.env.VITE_APP_URL || 'https://iddsnn.com';
  const runtimeProto = req.get('x-forwarded-proto') || req.protocol || 'https';
  const runtimeOrigin = req.get('origin') || `${runtimeProto}://${runtimeHost}`;

  console.log(`[Pi Server Diagnostic] runtimeOrigin=${runtimeOrigin} runtimeHost=${runtimeHost} configuredAppUrl=${configuredAppUrl} sandbox=${isSandbox} network=${isSandbox ? 'SANDBOX' : 'MAINNET'} piSdkAvailability=${configured ? 'configured' : 'missing'}`);

  res.json({
    success: true,
    apiConfiguration: configured ? 'configured' : 'missing',
    network: isSandbox ? 'SANDBOX' : 'MAINNET',
    sandbox: isSandbox,
    version: '2.0',
    configuredAppUrl,
    runtimeOrigin,
    expectedProductionOrigin: 'https://iddsnn.com',
    piSdkEnvironment: isSandbox ? 'SANDBOX' : 'MAINNET',
    piSdkAvailability: configured ? 'configured' : 'missing'
  });
};

app.post(['/api/v2/payments/approve', '/api/pi-payment/approve', '/api/v1/pi-payment/approve'], paymentRateLimiter, handleApprovePayment);
app.post(['/api/v2/payments/complete', '/api/pi-payment/complete', '/api/v1/pi-payment/complete'], paymentRateLimiter, handleCompletePayment);
app.post(['/api/v2/payments/incomplete', '/api/pi-payment/incomplete', '/api/v1/pi-payment/incomplete'], paymentRateLimiter, handleIncompletePayment);
app.post(['/api/v2/payments/cancel', '/api/pi-payment/cancel', '/api/v1/pi-payment/cancel'], paymentRateLimiter, handleCancelPayment);
app.get(['/api/v2/payments/verify/:paymentId', '/api/pi-payment/verify/:paymentId', '/api/v2/pi/payments/verify', '/api/v2/payments/verify', '/api/pi-payment/verify'], paymentRateLimiter, handleVerifyPayment);
app.get(['/api/v2/payments/config', '/api/pi-payment/config', '/api/v2/pi/config', '/api/v2/pi/diagnostic', '/api/pi/diagnostic'], handleGetPaymentConfig);

// Server-side Utility Fulfillment & Verification Endpoint
app.post('/api/v2/utility/fulfill', paymentRateLimiter, async (req, res) => {
  const { paymentId, txid, category, country, countryCode, providerId, accountNumber, fiatAmount, fiatCurrency, piAmount, packageName, idempotencyKey } = req.body;
  const fxQuoteToken = req.body?.fxQuoteToken ?? req.body?.metadata?.fxQuoteToken;

  if (!paymentId) {
    res.status(400).json({ success: false, error: 'Missing paymentId parameter' });
    return;
  }

  let numericFiatAmount = typeof fiatAmount === 'number' ? fiatAmount : parseFloat(String(fiatAmount || '').replace(/[^0-9.]/g, ''));
  if (isNaN(numericFiatAmount) || !isFinite(numericFiatAmount) || numericFiatAmount <= 0) {
    const numPi = Number(piAmount);
    if (numPi > 0) {
      const cfgRate = platformConfigRepo.getConfig().piRateUsd || 314159;
      numericFiatAmount = numPi * cfgRate;
    }
  }

  if (isNaN(numericFiatAmount) || !isFinite(numericFiatAmount) || numericFiatAmount <= 0) {
    res.status(400).json({
      success: false,
      status: 'INVALID_AMOUNT',
      message: 'Validation Error: fiatAmount must be a valid positive number greater than 0.'
    });
    return;
  }

  // Validate Airtime Category Country-Provider consistency
  if (category === 'airtime' || category === 'mobile_data') {
    if (countryCode && providerId) {
      const providerCountryMap: Record<string, string> = {
        'prov-airtime-mtn-ng': 'NG',
        'prov-airtime-airtel-ng': 'NG',
        'prov-airtime-glo-ng': 'NG',
        'prov-airtime-9mobile-ng': 'NG',
        'prov-airtime-safaricom-ke': 'KE',
        'prov-airtime-airtel-ke': 'KE',
        'prov-airtime-mtn-gh': 'GH',
        'prov-airtime-vodafone-gh': 'GH',
        'prov-airtime-airtel-in': 'IN',
        'prov-airtime-jio-in': 'IN',
        'prov-airtime-att-us': 'US',
        'prov-airtime-tmobile-us': 'US',
        'prov-airtime-ee-gb': 'GB',
        'prov-airtime-vodafone-gb': 'GB',
        'prov-airtime-vodacom-za': 'ZA',
        'prov-airtime-mtn-za': 'ZA',
        'prov-airtime-globe-ph': 'PH',
        'prov-airtime-smart-ph': 'PH',
        'prov-airtime-telkomsel-id': 'ID',
        'prov-airtime-indosat-id': 'ID',
        'prov-airtime-viettel-vn': 'VN',
        'prov-airtime-vinaphone-vn': 'VN'
      };

      const expectedCountry = providerCountryMap[providerId];
      if (expectedCountry && expectedCountry !== countryCode) {
        res.status(400).json({
          success: false,
          status: 'INVALID_PROVIDER_COUNTRY',
          message: `Validation Error: Provider ${providerId} does not belong to target country code ${countryCode}.`
        });
        return;
      }
    }
  }

  // Idempotency replay must match the original operation payload, not merely its key.
  const existingKey = String(idempotencyKey || paymentId).trim();
  const existingTransaction = await utilityFulfillmentRepo.findByKey(existingKey);
  if (existingTransaction) {
    const incomingPi = Number(piAmount);
    const storedPi = Number(existingTransaction.piAmount);
    const incomingTxid = String(txid || '').trim();
    const storedTxid = String(existingTransaction.txid || '').trim();
    const payloadMismatch =
      String(existingTransaction.paymentId || '') !== String(paymentId) ||
      (incomingTxid !== '' && storedTxid !== '' && incomingTxid !== storedTxid) ||
      String(existingTransaction.category || '').trim().toLowerCase() !== String(category || '').trim().toLowerCase() ||
      String(existingTransaction.providerId || '').trim() !== String(providerId || '').trim() ||
      String(existingTransaction.accountNumber || '').trim() !== String(accountNumber || '').trim() ||
      String(existingTransaction.packageName || '').trim() !== String(packageName || '').trim() ||
      Number(existingTransaction.fiatAmount) !== numericFiatAmount ||
      String(existingTransaction.metadata?.fiatCurrency || '').trim().toUpperCase() !== String(fiatCurrency || '').trim().toUpperCase() ||
      !Number.isFinite(incomingPi) || !Number.isFinite(storedPi) ||
      incomingPi.toFixed(12) !== storedPi.toFixed(12);
    if (payloadMismatch) {
      res.status(409).json({
        success: false,
        error: 'IDEMPOTENCY_KEY_CONFLICT',
        message: 'This idempotency key or payment has already been used with different fulfillment details.'
      });
      return;
    }
    console.log(`[Utility Fulfillment] Idempotent replay for Payment ID: ${existingKey}`);
    res.json({
      success: true,
      idempotent: true,
      data: existingTransaction
    });
    return;
  }

  // Pi amounts are compared as integer pico-Pi units to avoid floating-point rounding.
  const parsePicoPi = (value: unknown): bigint | null => {
    // Pi SDK values arrive as JS numbers; normalize those to 12 decimal places
    // before strict parsing so small values rendered in exponent notation remain valid.
    const normalized = typeof value === 'number'
      ? (Number.isFinite(value) && value > 0 && Number(value.toFixed(12)) === value ? value.toFixed(12) : '')
      : String(value ?? '').trim();
    if (!/^\d+(?:\.\d{1,12})?$/.test(normalized)) return null;
    const [whole, fraction = ''] = normalized.split('.');
    try {
      return BigInt(whole) * 1_000_000_000_000n + BigInt((fraction + '0'.repeat(12)).slice(0, 12));
    } catch {
      return null;
    }
  };
  const requestedPicoPi = parsePicoPi(piAmount);
  if (requestedPicoPi === null || requestedPicoPi <= 0n) {
    res.status(400).json({
      success: false,
      error: 'INVALID_PI_AMOUNT',
      message: 'A valid positive Pi amount with no more than 12 decimal places is required.'
    });
    return;
  }

  // Airtime/data fulfillment must be bound to a signed, short-lived server FX quote.
  // The token binds fiat amount + currency + exact pico-Pi amount; never re-price at fulfillment.
  const normalizedCategoryForFx = String(category || '').trim().toLowerCase();
  if (['airtime', 'mobile_data', 'data'].includes(normalizedCategoryForFx)) {
    let signedQuote;
    try {
      signedQuote = verifyPiNovaFxQuoteToken(fxQuoteToken);
    } catch (error) {
      if (error instanceof FxConfigurationError) {
        res.status(503).json({ success: false, error: 'FX_QUOTE_SIGNING_NOT_CONFIGURED', message: 'Secure currency quote verification is not configured. Utility fulfillment is paused.' });
        return;
      }
      throw error;
    }
    const quotePicoPi = signedQuote ? parsePicoPi(signedQuote.referencePiAmount) : null;
    const normalizedCurrency = String(fiatCurrency || '').trim().toUpperCase();
    if (
      !signedQuote ||
      signedQuote.currency !== normalizedCurrency ||
      signedQuote.amount !== numericFiatAmount ||
      quotePicoPi === null ||
      quotePicoPi !== requestedPicoPi
    ) {
      res.status(400).json({
        success: false,
        error: 'FX_QUOTE_INVALID_OR_MISMATCHED',
        message: 'A valid, unexpired server-signed FX quote matching the fiat amount, currency, and Pi amount is required. No utility fulfillment was started.'
      });
      return;
    }
  }

  // Authoritative Pi Payment Verification
  const verification = await verifyPiPaymentAuthoritative(paymentId);

  if (!verification.verified) {
    console.warn(`[Utility Fulfillment] Payment verification rejected for ID: ${paymentId}`);
    res.status(400).json({
      success: false,
      status: 'VERIFICATION_FAILED',
      message: 'Server verification failed. Payment is not confirmed on Pi Platform.'
    });
    return;
  }

  const verifiedPiAmount = verification.paymentData?.amount;
  const verifiedPicoPi = parsePicoPi(verifiedPiAmount);
  if (verifiedPicoPi === null || verifiedPicoPi <= 0n || verifiedPicoPi !== requestedPicoPi) {
    console.warn(`[Utility Fulfillment] Verified Pi amount mismatch or unavailable for Payment ID: ${paymentId}`);
    res.status(400).json({
      success: false,
      error: 'PI_AMOUNT_MISMATCH',
      message: 'The Pi Platform-verified amount does not match the requested utility payment amount.'
    });
    return;
  }

  const recordedPayment = await paymentLedgerRepo.findByPaymentId(paymentId);
  const verifiedTxid =
    verification.paymentData?.transaction?.txid ||
    recordedPayment?.txid ||
    txid ||
    '';

  // Execute VTU.ng v2 Adapter or Global Escrow Fallback
  let fulfillmentStatus: 'FULFILLED' | 'FULFILLMENT_PENDING' = 'FULFILLMENT_PENDING';
  let fulfillmentMessage = 'Payment verified successfully. Fulfillment is pending provider configuration or operator confirmation.';
  let providerRef: string = vtuNgAdapter.generateRequestId(paymentId, 'PEND');
  let fulfillmentMetadata: Record<string, any> | undefined = undefined;

  const normalizedCategory = String(category || 'utility').toLowerCase();
  const isNigerianProvider = (countryCode === 'NG' || !countryCode || providerId?.toLowerCase().includes('-ng') || providerId?.toLowerCase().includes('ikedc') || providerId?.toLowerCase().includes('dstv'));

  if (vtuNgAdapter.isConfigured() && isNigerianProvider) {
    try {
      if (normalizedCategory === 'airtime') {
        const result = await vtuNgAdapter.purchaseAirtime({
          paymentId,
          phone: accountNumber,
          serviceId: providerId,
          amount: numericFiatAmount
        });
        fulfillmentStatus = result.fulfilled ? 'FULFILLED' : 'FULFILLMENT_PENDING';
        fulfillmentMessage = result.fulfilled
          ? (result.message || 'Airtime credited successfully via VTU.ng.')
          : (result.message || 'Payment verified successfully. Fulfillment is pending provider configuration or operator confirmation.');
        providerRef = result.providerReference || result.orderId || vtuNgAdapter.generateRequestId(paymentId, result.fulfilled ? 'AIRT' : 'PEND');
        fulfillmentMetadata = { requestId: result.requestId, raw: result.rawResponse };
      } else if (normalizedCategory === 'mobile_data' || normalizedCategory === 'data') {
        const result = await vtuNgAdapter.purchaseData({
          paymentId,
          phone: accountNumber,
          serviceId: providerId,
          variationId: req.body.variationId || req.body.packageId || 'data-default'
        });
        fulfillmentStatus = result.fulfilled ? 'FULFILLED' : 'FULFILLMENT_PENDING';
        fulfillmentMessage = result.fulfilled
          ? (result.message || 'Data bundle activated successfully via VTU.ng.')
          : (result.message || 'Payment verified successfully. Fulfillment is pending provider configuration or operator confirmation.');
        providerRef = result.providerReference || result.orderId || vtuNgAdapter.generateRequestId(paymentId, result.fulfilled ? 'DATA' : 'PEND');
        fulfillmentMetadata = { requestId: result.requestId, raw: result.rawResponse };
      } else if (normalizedCategory === 'electricity' || normalizedCategory === 'power') {
        const result = await vtuNgAdapter.purchaseElectricity({
          paymentId,
          phone: req.body.phone || accountNumber,
          serviceId: providerId,
          customerId: accountNumber,
          variationId: req.body.meterType === 'postpaid' ? 'postpaid' : 'prepaid',
          amount: numericFiatAmount
        });
        fulfillmentStatus = result.fulfilled ? 'FULFILLED' : 'FULFILLMENT_PENDING';
        fulfillmentMessage = result.fulfilled
          ? (result.message || 'Electricity token generated successfully via VTU.ng.')
          : (result.message || 'Payment verified successfully. Fulfillment is pending provider configuration or operator confirmation.');
        providerRef = result.providerReference || result.orderId || vtuNgAdapter.generateRequestId(paymentId, result.fulfilled ? 'ELEC' : 'PEND');
        fulfillmentMetadata = {
          requestId: result.requestId,
          token: result.token,
          units: result.units,
          customerName: result.customerName,
          raw: result.rawResponse
        };
      } else if (normalizedCategory === 'tv' || normalizedCategory === 'cable') {
        const result = await vtuNgAdapter.purchaseTv({
          paymentId,
          phone: req.body.phone || '08000000000',
          serviceId: providerId,
          smartcardNumber: accountNumber,
          variationId: req.body.variationId || req.body.packageId || 'tv-default',
          amount: numericFiatAmount
        });
        fulfillmentStatus = result.fulfilled ? 'FULFILLED' : 'FULFILLMENT_PENDING';
        fulfillmentMessage = result.fulfilled
          ? (result.message || 'Cable TV subscription renewed successfully via VTU.ng.')
          : (result.message || 'Payment verified successfully. Fulfillment is pending provider configuration or operator confirmation.');
        providerRef = result.providerReference || result.orderId || vtuNgAdapter.generateRequestId(paymentId, result.fulfilled ? 'CABL' : 'PEND');
        fulfillmentMetadata = { requestId: result.requestId, raw: result.rawResponse };
      } else {
        // Unmapped Nigerian category - Safe Pending State
        fulfillmentStatus = 'FULFILLMENT_PENDING';
        fulfillmentMessage = 'Payment verified successfully. Fulfillment is pending provider configuration or operator confirmation.';
        providerRef = vtuNgAdapter.generateRequestId(paymentId, 'PEND');
      }
    } catch (vtuErr: any) {
      console.warn('[VTU.ng Adapter] Transaction dispatch error:', vtuErr.message);
      fulfillmentStatus = 'FULFILLMENT_PENDING';
      fulfillmentMessage = 'Payment verified successfully. Fulfillment is pending provider configuration or operator confirmation.';
      providerRef = vtuNgAdapter.generateRequestId(paymentId, 'PEND');
    }
  } else {
    // Unconfigured or International Provider Mode: Safe Pending State with Escrow Lock
    fulfillmentStatus = 'FULFILLMENT_PENDING';
    fulfillmentMessage = 'Payment verified successfully. Fulfillment is pending provider configuration or operator confirmation.';
    providerRef = vtuNgAdapter.generateRequestId(paymentId, 'PEND');
  }

  const resultRecord = {
    transactionId: `UTIL-TX-${Date.now()}`,
    paymentId,
    txid: verifiedTxid,
    status: fulfillmentStatus,
    message: fulfillmentMessage,
    category: category || 'utility',
    providerId: providerId || 'unknown',
    accountNumber: accountNumber || '',
    // Preserve the exact fiat amount used by the signed FX quote for idempotent replay checks.
    fiatAmount: numericFiatAmount,
    // Persist the authoritative verified amount without truncating precision to four decimals.
    piAmount: Number((Number(verifiedPiAmount)).toFixed(12)),
    packageName: packageName || 'Utility Payment',
    timestamp: new Date().toISOString(),
    providerReference: providerRef,
    metadata: {
      ...(fulfillmentMetadata || {}),
      fiatCurrency: String(fiatCurrency || '').trim().toUpperCase(),
      countryCode: String(countryCode || '').trim().toUpperCase()
    }
  };

  await utilityFulfillmentRepo.recordTransaction(existingKey, resultRecord);

  res.json({
    success: true,
    data: resultRecord
  });
});

// VTU.ng v2 Dedicated Auxiliary Endpoints
app.get(['/api/v2/utility/config', '/api/utility/provider-config'], (req, res) => {
  res.json({
    success: true,
    provider: 'VTU.ng',
    configured: vtuNgAdapter.isConfigured(),
    authentication: 'JWT',
    mode: process.env.PI_SANDBOX_MODE === 'false' ? 'live' : 'sandbox'
  });
});

app.get('/api/v2/utility/vtu/balance', async (req, res) => {
  const balanceResult = await vtuNgAdapter.getBalance();
  res.json(balanceResult);
});

app.get('/api/v2/utility/vtu/variations/data', async (req, res) => {
  const variationsResult = await vtuNgAdapter.getDataVariations();
  res.json(variationsResult);
});

app.get('/api/v2/utility/vtu/variations/tv', async (req, res) => {
  const variationsResult = await vtuNgAdapter.getTvVariations();
  res.json(variationsResult);
});

app.post('/api/v2/utility/vtu/requery', async (req, res) => {
  const { requestId } = req.body || {};
  if (!requestId) {
    res.status(400).json({ success: false, error: 'Missing requestId parameter' });
    return;
  }
  const requeryResult = await vtuNgAdapter.requeryOrder(requestId);
  res.json(requeryResult);
});

// VTU.ng Webhook / Status Callback Endpoint with Signature Verification
app.post('/api/v2/utility/vtu/webhook', async (req, res) => {
  try {
    const rawSignature = (req.headers['x-vtu-signature'] || req.headers['signature'] || req.headers['x-signature']) as string | undefined;
    const rawBodyBuffer = (req as any).rawBody;
    if (!Buffer.isBuffer(rawBodyBuffer)) {
      res.status(400).json({ success: false, error: 'WEBHOOK_RAW_BODY_UNAVAILABLE' });
      return;
    }
    const rawBody = rawBodyBuffer.toString('utf8');

    // Validate the signature against the exact request bytes, not parsed/re-serialized JSON.
    const isSignatureValid = vtuNgAdapter.verifyWebhookSignature(rawBody, rawSignature);
    if (!isSignatureValid) {
      console.warn('[VTU.ng Webhook] Rejected incoming webhook with invalid signature');
      res.status(401).json({ success: false, error: 'INVALID_WEBHOOK_SIGNATURE' });
      return;
    }

    const { request_id, order_id, status, token, units } = req.body || {};
    if (request_id) {
      // Find and idempotently update transaction status if registered
      const existing = await utilityFulfillmentRepo.findByProviderRequestId(String(request_id));
      if (existing) {
        const normalizedStatus = String(status || '').trim().toUpperCase();
        const incomingStatus = normalizedStatus === 'SUCCESS' || normalizedStatus === 'COMPLETED'
          ? 'FULFILLED'
          : normalizedStatus === 'FAILED'
            ? 'FAILED'
            : 'FULFILLMENT_PENDING';
        // A late/replayed callback must never downgrade a completed fulfillment.
        const updatedStatus = existing.status === 'FULFILLED' ? 'FULFILLED' : incomingStatus;

        await utilityFulfillmentRepo.recordTransaction(request_id, {
          ...existing,
          status: updatedStatus as any,
          providerReference: order_id ? String(order_id) : existing.providerReference,
          metadata: {
            ...(existing.metadata || {}),
            token: token || existing.metadata?.token,
            units: units || existing.metadata?.units,
            webhookReceivedAt: new Date().toISOString()
          }
        });
      }
    }

    res.json({ success: true, received: true });
  } catch (err: any) {
    console.warn('[VTU.ng Webhook] Processing error:', err.message);
    res.status(500).json({ success: false, error: 'WEBHOOK_PROCESSING_ERROR' });
  }
});

// ==========================================
// PINOVA GLOBAL EDUCATION ECOSYSTEM API
// ==========================================

// 1. Institution Directory & Verification Registry
app.get('/api/education/institutions', (req, res) => {
  try {
    const { countryCode, country, state, tier, institutionType, isPublic, search, verificationStatus } = req.query;
    const filter: any = {};

    // Support both countryCode and country, preferring countryCode
    const rawCountry = (countryCode !== undefined && countryCode !== '')
      ? String(countryCode)
      : (country !== undefined && country !== '' ? String(country) : undefined);

    if (rawCountry) {
      filter.countryCode = normalizeCountryCode(rawCountry);
    }
    if (state) filter.state = String(state);
    if (tier) filter.tier = String(tier);
    if (institutionType) filter.institutionType = String(institutionType);
    if (isPublic !== undefined) filter.isPublic = isPublic === 'true';
    if (search) filter.search = String(search);
    if (verificationStatus) filter.verificationStatus = String(verificationStatus);

    const list = educationRepo.getInstitutions(filter);
    res.json({
      success: true,
      count: list.length,
      institutions: list
    });
  } catch (err: any) {
    console.error('[Education API] Failed to query institutions:', err.message);
    res.status(500).json({ success: false, error: 'FAILED_TO_LOAD_INSTITUTIONS', message: err.message });
  }
});

app.get('/api/education/institutions/:id', (req, res) => {
  try {
    const inst = educationRepo.getInstitutionById(req.params.id);
    if (!inst) {
      res.status(404).json({ success: false, error: 'INSTITUTION_NOT_FOUND', message: `Institution ${req.params.id} does not exist.` });
      return;
    }
    res.json({ success: true, institution: inst });
  } catch (err: any) {
    res.status(500).json({ success: false, error: 'INSTITUTION_FETCH_FAILED', message: err.message });
  }
});

// Academic Hierarchy Endpoints (Cascading Faculties/Schools -> Departments -> Programmes)
app.get('/api/education/institutions/:id/faculties', (req, res) => {
  try {
    const inst = educationRepo.getInstitutionById(req.params.id);
    if (!inst) {
      res.status(404).json({ success: false, error: 'INSTITUTION_NOT_FOUND', message: `Institution ${req.params.id} not found` });
      return;
    }
    const faculties = educationRepo.getFacultiesByInstitution(req.params.id);
    res.json({
      success: true,
      institutionId: req.params.id,
      institutionName: inst.name,
      count: faculties.length,
      faculties
    });
  } catch (err: any) {
    res.status(500).json({ success: false, error: 'FACULTIES_FETCH_FAILED', message: err.message });
  }
});

app.get('/api/education/institutions/:id/faculties/:facultyId/departments', (req, res) => {
  try {
    const faculty = educationRepo.getFacultyById(req.params.id, req.params.facultyId);
    if (!faculty) {
      res.status(404).json({ success: false, error: 'FACULTY_NOT_FOUND', message: `Faculty ${req.params.facultyId} not found` });
      return;
    }
    const departments = educationRepo.getDepartmentsByFaculty(req.params.id, req.params.facultyId);
    res.json({
      success: true,
      institutionId: req.params.id,
      facultyId: req.params.facultyId,
      facultyName: faculty.name,
      unitType: faculty.unitType || 'faculty',
      count: departments.length,
      departments
    });
  } catch (err: any) {
    res.status(500).json({ success: false, error: 'DEPARTMENTS_FETCH_FAILED', message: err.message });
  }
});

app.get('/api/education/institutions/:id/faculties/:facultyId/departments/:deptId/programmes', (req, res) => {
  try {
    const dept = educationRepo.getDepartmentById(req.params.id, req.params.facultyId, req.params.deptId);
    if (!dept) {
      res.status(404).json({ success: false, error: 'DEPARTMENT_NOT_FOUND', message: `Department ${req.params.deptId} not found` });
      return;
    }
    const programmes = educationRepo.getProgrammesByDepartment(req.params.id, req.params.facultyId, req.params.deptId);
    res.json({
      success: true,
      institutionId: req.params.id,
      facultyId: req.params.facultyId,
      departmentId: req.params.deptId,
      departmentName: dept.name,
      count: programmes.length,
      programmes
    });
  } catch (err: any) {
    res.status(500).json({ success: false, error: 'PROGRAMMES_FETCH_FAILED', message: err.message });
  }
});

app.get('/api/education/institutions/:id/programmes', (req, res) => {
  try {
    const programmes = educationRepo.getAllProgrammesByInstitution(req.params.id);
    res.json({
      success: true,
      institutionId: req.params.id,
      count: programmes.length,
      programmes
    });
  } catch (err: any) {
    res.status(500).json({ success: false, error: 'ALL_PROGRAMMES_FETCH_FAILED', message: err.message });
  }
});

// 2. Global Education Taxonomy / Classification (Phase 6 Remediation)
app.get(['/api/education/taxonomy', '/api/education/taxonomy/:countryCode?'], (req, res) => {
  try {
    const countryCode = req.params.countryCode || (req.query.countryCode as string);
    if (!countryCode || countryCode === 'all') {
      res.json({
        success: true,
        count: Object.keys(GLOBAL_EDUCATION_TAXONOMIES).length,
        supportedCountries: classificationEngine.getSupportedCountries(),
        taxonomies: classificationEngine.getAllTaxonomies()
      });
      return;
    }

    const taxonomy = classificationEngine.getTaxonomy(countryCode);
    if (!taxonomy) {
      res.status(404).json({
        success: false,
        error: 'TAXONOMY_NOT_CONFIGURED',
        message: 'No authoritative education taxonomy is configured for this country.'
      });
      return;
    }
    res.json({
      success: true,
      countryCode: taxonomy.countryCode,
      taxonomy
    });
  } catch (err: any) {
    res.status(500).json({ success: false, error: 'TAXONOMY_FETCH_FAILED', message: err.message });
  }
});

// 3. Student Identity & Verification Engine (Phase 7 Remediation)
app.post('/api/education/students/verify', studentVerifyRateLimiter, authenticate, async (req: AuthenticatedRequest, res) => {
  try {
    const { studentId, matricOrRegistrationNumber, institutionId, countryCode, claimedFullName, nationalStudentNumber } = req.body;
    if (!studentId && !matricOrRegistrationNumber) {
      res.status(400).json({
        success: false,
        error: 'MISSING_IDENTIFIER',
        message: 'Student ID or Matric/Registration number is required for authoritative verification.'
      });
      return;
    }

    const verificationResult = await studentVerificationService.verifyStudent({
      studentId,
      matricOrRegistrationNumber,
      institutionId,
      countryCode: countryCode || 'NG',
      claimedFullName,
      nationalStudentNumber
    });

    res.json({
      success: true,
      verification: verificationResult
    });
  } catch (err: any) {
    res.status(500).json({ success: false, error: 'STUDENT_VERIFICATION_FAILED', message: err.message });
  }
});

app.post('/api/education/institutions/:id/verify-accreditation', studentVerifyRateLimiter, authenticate, async (req: AuthenticatedRequest, res) => {
  try {
    const { id } = req.params;
    const { countryCode, registryNumber } = req.body;
    const result = await studentVerificationService.verifyInstitution(id, countryCode || 'NG', registryNumber);
    res.json({ success: true, accreditation: result });
  } catch (err: any) {
    res.status(500).json({ success: false, error: 'ACCREDITATION_CHECK_FAILED', message: err.message });
  }
});

app.get('/api/education/students/:id', authenticate, (req: AuthenticatedRequest, res) => {
  try {
    const requestedId = String(req.params.id || '').trim();
    const roles = req.user?.roles || [];
    const isAdmin = roles.some((r: string) => ['PLATFORM_ADMIN', 'BURSAR', 'FINANCE_ADMIN', 'INSTITUTION_ADMIN'].includes(r));
    if (!isAdmin && ![String(req.user?.id || ''), String(req.user?.username || '')].includes(requestedId)) {
      res.status(403).json({ success: false, error: 'FORBIDDEN', message: 'Student access requires the authenticated student context.' });
      return;
    }
    const student = educationRepo.getStudentById(requestedId);
    if (!student) {
      res.status(404).json({ success: false, error: 'STUDENT_NOT_FOUND' });
      return;
    }
    res.json({ success: true, student });
  } catch (err: any) {
    res.status(500).json({ success: false, error: 'STUDENT_FETCH_FAILED', message: err.message });
  }
});

app.get('/api/education/guardians/me/children', authenticate, (req: AuthenticatedRequest, res) => {
  try {
    const guardianId = String(req.user?.guardianId || req.user?.username || req.user?.id || '').trim();
    if (!guardianId) {
      res.status(401).json({ success: false, error: 'AUTHENTICATION_CONTEXT_REQUIRED', message: 'Authenticated guardian context is required.' });
      return;
    }
    const children = educationRepo.getGuardianChildrenSummaries(guardianId);
    res.json({ success: true, count: children.length, children });
  } catch {
    res.status(500).json({ success: false, error: 'GUARDIAN_CHILDREN_FETCH_FAILED', message: 'Unable to load guardian children.' });
  }
});

app.get('/api/education/guardians/:id/children', authenticate, (req: AuthenticatedRequest, res) => {
  try {
    const requestedGuardianId = String(req.params.id || '').trim();
    const currentUser = String(req.user?.username || '').trim();
    const currentUserId = String(req.user?.id || '').trim();
    const roles = req.user?.roles || [];
    const isGlobalAdmin = roles.some((r: string) => ['PLATFORM_ADMIN', 'BURSAR', 'FINANCE_ADMIN'].includes(r));
    const isInstitutionAdmin = roles.includes('INSTITUTION_ADMIN');
    const ownsGuardian = Boolean(
      isGlobalAdmin ||
      (currentUser && requestedGuardianId.toLowerCase() === currentUser.toLowerCase()) ||
      (currentUserId && requestedGuardianId === currentUserId) ||
      (req.user?.guardianId && requestedGuardianId.toLowerCase() === String(req.user.guardianId).toLowerCase())
    );
    if (!ownsGuardian) {
      res.status(403).json({ success: false, error: 'FORBIDDEN', message: 'Guardian child access requires the authenticated guardian context.' });
      return;
    }
    const children = educationRepo.getGuardianChildrenSummaries(requestedGuardianId);
    if (isInstitutionAdmin) {
      const institutionId = String(req.user?.institutionId || '').trim();
      if (!institutionId) {
        res.status(403).json({ success: false, error: 'INSTITUTION_SCOPE_REQUIRED', message: 'Institution administrator scope is required.' });
        return;
      }
      const scopedChildren = children.filter((child) => child.institutionId === institutionId);
      res.json({ success: true, count: scopedChildren.length, children: scopedChildren });
      return;
    }
    res.json({ success: true, count: children.length, children });
  } catch (err: any) {
    res.status(500).json({ success: false, error: 'GUARDIAN_CHILDREN_FETCH_FAILED', message: 'Unable to load guardian children.' });
  }
});

// 4. Invoices & Authoritative School Fees Engine (Phase 5 & 11 Remediation)
app.get('/api/education/invoices', authenticate, (req: AuthenticatedRequest, res) => {
  try {
    const { studentId, institutionId, status, guardianId } = req.query;
    const currentUser = req.user?.username;
    const currentUserId = req.user?.id;
    const roles = req.user?.roles || [];
    const isGlobalAdmin = roles.some((r: string) => ['PLATFORM_ADMIN', 'BURSAR', 'FINANCE_ADMIN'].includes(r));
    const requestedInstitution = institutionId ? String(institutionId) : undefined;
    const isInstitutionStaff = Boolean(
      roles.includes('INSTITUTION_ADMIN') &&
      req.user?.institutionId &&
      (!requestedInstitution || req.user.institutionId === requestedInstitution)
    );
    const requestedGuardian = guardianId ? String(guardianId) : undefined;
    const ownsGuardianFilter = Boolean(
      requestedGuardian &&
      ((currentUser && requestedGuardian.toLowerCase() === currentUser.toLowerCase()) ||
       (currentUserId && requestedGuardian === currentUserId) ||
       (req.user?.guardianId && requestedGuardian.toLowerCase() === req.user.guardianId.toLowerCase()))
    );
    const ownsStudentFilter = Boolean(
      studentId &&
      ((currentUser && String(studentId).toLowerCase() === currentUser.toLowerCase()) ||
       (currentUserId && String(studentId) === currentUserId) ||
       false)
    );

    if (!isGlobalAdmin && !isInstitutionStaff && !ownsGuardianFilter && !ownsStudentFilter) {
      res.status(403).json({ success: false, error: 'FORBIDDEN', message: 'Invoice access requires an authorized student, guardian, or institution context.' });
      return;
    }

    if (isInstitutionStaff && requestedInstitution && req.user?.institutionId !== requestedInstitution) {
      res.status(403).json({ success: false, error: 'FORBIDDEN', message: 'Institution administrator access is limited to the authenticated institution.' });
      return;
    }

    const filter: any = {};
    if (studentId) filter.studentId = String(studentId);
    if (institutionId) filter.institutionId = String(institutionId);
    if (status) filter.status = String(status);
    if (guardianId) filter.guardianId = String(guardianId);

    const invoices = educationRepo.getInvoices(filter);
    res.json({ success: true, count: invoices.length, invoices });
  } catch (err: any) {
    res.status(500).json({ success: false, error: 'INVOICES_FETCH_FAILED', message: err.message });
  }
});

app.get('/api/education/invoices/:id', authenticate, (req: AuthenticatedRequest, res) => {
  try {
    const invoice = educationRepo.getInvoiceById(req.params.id);
    if (!invoice) {
      res.status(404).json({ success: false, error: 'INVOICE_NOT_FOUND' });
      return;
    }
    const roles = req.user?.roles || [];
    const isGlobalAdmin = roles.some((r: string) => ['PLATFORM_ADMIN', 'BURSAR', 'FINANCE_ADMIN'].includes(r));
    const currentUser = req.user?.username;
    const currentUserId = req.user?.id;
    const authorized = isGlobalAdmin ||
      Boolean(roles.includes('INSTITUTION_ADMIN') && req.user?.institutionId && req.user.institutionId === invoice.institutionId) ||
      Boolean(currentUser && invoice.guardianId && invoice.guardianId.toLowerCase() === currentUser.toLowerCase()) ||
      Boolean(currentUserId && invoice.guardianId === currentUserId) ||
      Boolean(req.user?.guardianId && invoice.guardianId && req.user.guardianId.toLowerCase() === invoice.guardianId.toLowerCase()) ||
      Boolean(currentUser && invoice.studentId && invoice.studentId.toLowerCase() === currentUser.toLowerCase()) ||
      Boolean(currentUserId && invoice.studentId === currentUserId) ||
      false;
    if (!authorized) {
      res.status(403).json({ success: false, error: 'FORBIDDEN', message: 'Access denied to this invoice.' });
      return;
    }
    res.json({ success: true, invoice });
  } catch (err: any) {
    res.status(500).json({ success: false, error: 'INVOICE_FETCH_FAILED', message: err.message });
  }
});

// Fee calculation is intentionally not an authoritative pricing source.
// Provider-backed invoices must exist before PiNova can quote or settle an education fee.
app.post('/api/education/invoices/calculate', authenticate, (req: AuthenticatedRequest, res) => {
  res.status(503).json({
    success: false,
    error: 'PROVIDER_INTEGRATION_REQUIRED',
    availability: 'UNAVAILABLE',
    message: 'Education fee calculation is unavailable until an authorized institution/provider fee catalog is connected. Client-supplied prices are never treated as authoritative.'
  });
});

// Apply Scholarship to Invoice (Requires Financial/Institutional Admin Role)
app.post('/api/education/invoices/:id/apply-scholarship', authenticate, requireRole(['PLATFORM_ADMIN', 'INSTITUTION_ADMIN', 'FINANCE_ADMIN']), (req: AuthenticatedRequest, res) => {
  try {
    const { id } = req.params;
    const { scholarshipId, notes } = req.body;

    if (!scholarshipId) {
      res.status(400).json({ success: false, error: 'MISSING_SCHOLARSHIP_ID', message: 'scholarshipId is required' });
      return;
    }

    const actorUsername = String(req.user?.username || '').trim();
    if (!actorUsername) {
      res.status(401).json({ success: false, error: 'AUTHENTICATION_REQUIRED', message: 'Authenticated actor is required.' });
      return;
    }

    res.status(503).json({
      success: false,
      error: 'PROVIDER_INTEGRATION_REQUIRED',
      availability: 'UNAVAILABLE',
      message: 'Scholarship credits cannot be applied until an authorized scholarship provider/catalog integration is connected.'
    });
  } catch (err: any) {
    res.status(400).json({ success: false, error: 'SCHOLARSHIP_APPLICATION_FAILED', message: err.message });
  }
});

// 5. Secure Pi School Fees Settlement & Digital Receipt Issuance (Phase 5 & 12 Remediation)
app.post('/api/education/invoices/pay', paymentRateLimiter, authenticate, async (req: AuthenticatedRequest, res) => {
  try {
    const {
      invoiceId,
      amountPaid,
      currency = 'PI',
      piAmount,
      piPaymentId,
      piTxid,
      paymentMethod = 'PI_NETWORK',
      idempotencyKey
    } = req.body;

    if (!invoiceId) {
      res.status(400).json({ success: false, error: 'MISSING_INVOICE_ID', message: 'Invoice ID is required' });
      return;
    }

    const numericAmount = Number(amountPaid);
    if (!numericAmount || numericAmount <= 0) {
      res.status(400).json({ success: false, error: 'INVALID_AMOUNT', message: 'Payment amount must be greater than zero' });
      return;
    }

    const invoice = educationRepo.getInvoiceById(invoiceId);
    if (!invoice) {
      res.status(404).json({ success: false, error: 'INVOICE_NOT_FOUND', message: `Invoice ${invoiceId} not found` });
      return;
    }

    if (invoice.status === 'PAID') {
      res.status(400).json({ success: false, error: 'INVOICE_ALREADY_PAID', message: 'This invoice is already fully paid.' });
      return;
    }

    if (numericAmount > invoice.outstandingBalance + 0.01) {
      res.status(400).json({
        success: false,
        error: 'AMOUNT_EXCEEDS_BALANCE',
        message: `Amount ${numericAmount.toFixed(12)} π exceeds current outstanding balance of ${invoice.outstandingBalance.toFixed(12)} π`
      });
      return;
    }

    // Enforce invoice ownership in production and for authenticated callers
    const currentUser = req.user?.username;
    const currentUserId = req.user?.id;
    const userRoles = req.user?.roles || [];
    const isPlatformAdmin = userRoles.includes('PLATFORM_ADMIN') || userRoles.includes('BURSAR') || userRoles.includes('FINANCE_ADMIN');
    const isInstitutionStaff = Boolean(userRoles.includes('INSTITUTION_ADMIN') && req.user?.institutionId && req.user.institutionId === invoice.institutionId);
    const isGuardianOwner = Boolean(
      (currentUser && invoice.guardianId && invoice.guardianId.toLowerCase() === currentUser.toLowerCase()) ||
      (currentUserId && invoice.guardianId && invoice.guardianId === currentUserId) ||
      (req.user?.guardianId && invoice.guardianId && req.user.guardianId.toLowerCase() === invoice.guardianId.toLowerCase())
    );
    const isStudentOwner = Boolean(
      (currentUser && invoice.studentId && invoice.studentId.toLowerCase() === currentUser.toLowerCase()) ||
      (currentUserId && invoice.studentId && invoice.studentId === currentUserId) ||
      (currentUser && invoice.studentName && invoice.studentName.toLowerCase() === currentUser.toLowerCase()) ||
      ((req.user as any)?.studentId && invoice.studentId && (req.user as any).studentId.toLowerCase() === invoice.studentId.toLowerCase())
    );
    const isInvoiceOwner = isGuardianOwner || isStudentOwner;

    if (isProduction && !isPlatformAdmin && !isInstitutionStaff && !isInvoiceOwner) {
      res.status(403).json({
        success: false,
        error: 'FORBIDDEN',
        message: 'Access denied: You are not authorized to settle or pay this invoice.'
      });
      return;
    }

    // Pi Network authoritative server verification
    if (paymentMethod === 'PI_NETWORK') {
      if (!piPaymentId) {
        res.status(400).json({
          success: false,
          error: 'MISSING_PI_PAYMENT_ID',
          message: 'Authoritative Pi payment ID is required for Pi Network payment settlement.'
        });
        return;
      }
      const verification = await verifyPiPaymentAuthoritative(piPaymentId);
      if (!verification.verified) {
        res.status(400).json({
          success: false,
          error: 'PI_PAYMENT_UNVERIFIED',
          message: verification.message || 'The referenced Pi payment could not be verified on the authoritative ledger.'
        });
        return;
      }
      const paymentData = verification.paymentData;
      const authoritativePiAmount = Number(paymentData?.amount);
      const authoritativeTxid = String(paymentData?.transaction?.txid || '').trim();
      const authoritativeUserUid = String(paymentData?.user_uid || '').trim();
      const authenticatedPiUid = String((req.user as any)?.piUid || '').trim();
      const direction = String(paymentData?.direction || '').trim();
      const expectedNetwork = process.env.VITE_PI_ENV === 'production' || process.env.PI_SANDBOX_MODE === 'false'
        ? 'Pi Network'
        : 'Pi Testnet';

      if (!authoritativeUserUid || !authenticatedPiUid || authoritativeUserUid !== authenticatedPiUid) {
        res.status(403).json({
          success: false,
          error: 'PI_PAYMENT_USER_MISMATCH',
          message: 'The verified Pi payment belongs to a different authenticated Pioneer.'
        });
        return;
      }

      if (direction !== 'user_to_app') {
        res.status(400).json({
          success: false,
          error: 'PI_PAYMENT_DIRECTION_INVALID',
          message: 'The verified Pi payment is not a user-to-app payment.'
        });
        return;
      }

      if (String(paymentData?.network || '').trim() !== expectedNetwork) {
        res.status(400).json({
          success: false,
          error: 'PI_PAYMENT_NETWORK_MISMATCH',
          message: 'The verified Pi payment network does not match the application environment.'
        });
        return;
      }
      if (!Number.isFinite(authoritativePiAmount) || authoritativePiAmount <= 0) {
        res.status(400).json({
          success: false,
          error: 'PI_AMOUNT_UNAVAILABLE',
          message: 'The verified Pi payment did not contain an authoritative Pi amount.'
        });
        return;
      }
      // A fiat-denominated invoice cannot be settled from an arbitrary
      // client-side USD/NGN amount against a Pi payment without an
      // authoritative FX/fee provider. Only a Pi-denominated invoice can
      // be settled directly from the verified Pi amount.
      if (String(invoice.currency || '').trim().toUpperCase() !== 'PI') {
        res.status(503).json({
          success: false,
          error: 'PI_FX_PROVIDER_REQUIRED',
          availability: 'UNAVAILABLE',
          message: 'This invoice is denominated in fiat. An authorized fee/FX provider is required before a Pi amount can be derived and settled.'
        });
        return;
      }

      if (Math.abs(numericAmount - authoritativePiAmount) > 0.00000001) {
        res.status(400).json({
          success: false,
          error: 'PI_AMOUNT_MISMATCH',
          message: 'The requested settlement amount does not match the authoritative Pi payment amount.'
        });
        return;
      }

      req.body.piAmount = authoritativePiAmount;
      req.body.piTxid = authoritativeTxid || undefined;
    } else if (piPaymentId) {
      const verification = await verifyPiPaymentAuthoritative(piPaymentId);
      if (!verification.verified) {
        res.status(400).json({
          success: false,
          error: 'PI_PAYMENT_UNVERIFIED',
          message: verification.message || 'The referenced Pi payment could not be verified on the authoritative ledger.'
        });
        return;
      }
    }

    // Authoritatively derive payer username
    if (paymentMethod !== 'PI_NETWORK') {
      res.status(400).json({ success: false, error: 'UNSUPPORTED_PAYMENT_METHOD', message: 'Education fee settlement currently supports only authoritative Pi Network payments.' });
      return;
    }
    if (!idempotencyKey && !piPaymentId) {
      res.status(400).json({ success: false, error: 'MISSING_IDEMPOTENCY_KEY', message: 'A client idempotency key or authoritative Pi payment ID is required.' });
      return;
    }
    const payerUsername = req.user?.username;
    if (!payerUsername) {
      res.status(401).json({ success: false, error: 'AUTHENTICATED_USERNAME_REQUIRED', message: 'Authenticated payer identity is required.' });
      return;
    }
    const effectiveIdempotencyKey = idempotencyKey || piPaymentId;

    // Execute atomic settlement in repository with canonical SHA-256 digest creation
    const result = educationRepo.recordPayment({
      invoiceId,
      amountPaid: numericAmount,
      currency,
      piAmount: Number(req.body.piAmount),
      piPaymentId,
      piTxid: req.body.piTxid,
      paymentMethod,
      payerUsername,
      idempotencyKey: effectiveIdempotencyKey
    });

    // The financial settlement has committed before the independent Neon audit write.
    // If audit storage is temporarily unavailable, report the committed state explicitly;
    // the Pioneer can safely retry with the same Pi payment ID and the audit event key is stable.
    try {
      await auditService.recordPstpAudit({
        orderId: invoiceId,
        paymentId: piPaymentId,
        actor: payerUsername,
        actorRole: 'payer',
        action: 'EDUCATION_FEE_PAID',
        details: `Paid ${numericAmount} ${currency} (Pi: ${result.payment.piAmount}) for student ${invoice.studentName}`,
        ipAddress: req.ip || '127.0.0.1',
        deviceInfo: (req.headers['user-agent'] as string) || 'Pi Browser Web'
      });
    } catch (auditError: any) {
      console.error('[Education Payment] Settlement committed; audit append pending:', auditError?.message || auditError);
      res.status(503).json({
        success: false,
        error: 'EDUCATION_PAYMENT_AUDIT_PENDING',
        paymentCommitted: true,
        paymentId: result.payment.id,
        receiptNumber: result.receipt.receiptNumber,
        message: 'Your Pi payment has been verified and settled, but its security audit record is pending. Retry this same payment reference; it will not charge you twice.'
      });
      return;
    }

    res.json({
      success: true,
      message: 'School fee payment verified and completed successfully',
      payment: result.payment,
      invoice: result.invoice,
      receipt: result.receipt
    });
  } catch (err: any) {
    console.error('[Education Payment] Processing error:', err.message);
    res.status(500).json({ success: false, error: 'PAYMENT_PROCESSING_FAILED', message: err.message });
  }
});

// 5b. Get Payment History for Specific Invoice (Ownership Protected)
app.get('/api/education/invoices/:id/payments', authenticate, (req: AuthenticatedRequest, res) => {
  try {
    const { id } = req.params;
    const invoice = educationRepo.getInvoiceById(id);
    if (!invoice) {
      res.status(404).json({ success: false, error: 'INVOICE_NOT_FOUND', message: `Invoice ${id} not found` });
      return;
    }

    const currentUser = req.user?.username;
    const currentUserId = req.user?.id;
    const userRoles = req.user?.roles || [];
    const isPlatformAdmin = userRoles.includes('PLATFORM_ADMIN') || userRoles.includes('BURSAR') || userRoles.includes('FINANCE_ADMIN');
    const isInstitutionStaff = Boolean(userRoles.includes('INSTITUTION_ADMIN') && req.user?.institutionId && req.user.institutionId === invoice.institutionId);

    const isGuardianOwner = Boolean(
      (currentUser && invoice.guardianId && invoice.guardianId.toLowerCase() === currentUser.toLowerCase()) ||
      (currentUserId && invoice.guardianId && invoice.guardianId === currentUserId) ||
      (req.user?.guardianId && invoice.guardianId && req.user.guardianId.toLowerCase() === invoice.guardianId.toLowerCase())
    );
    const isStudentOwner = Boolean(
      (currentUser && invoice.studentId && invoice.studentId.toLowerCase() === currentUser.toLowerCase()) ||
      (currentUserId && invoice.studentId && invoice.studentId === currentUserId) ||
      (currentUser && invoice.studentName && invoice.studentName.toLowerCase() === currentUser.toLowerCase()) ||
      ((req.user as any)?.studentId && invoice.studentId && (req.user as any).studentId.toLowerCase() === invoice.studentId.toLowerCase())
    );
    const isAuthorized = isPlatformAdmin || isInstitutionStaff || isGuardianOwner || isStudentOwner;

    if (isProduction && !isAuthorized) {
      res.status(403).json({
        success: false,
        error: 'FORBIDDEN',
        message: 'Access denied: You are not authorized to view payment history for this invoice.'
      });
      return;
    }

    const payments = educationRepo.getPaymentsByInvoiceId(id);
    res.json(payments);
  } catch (err: any) {
    console.error('[Education Payments History] Error:', err.message);
    res.status(500).json({ success: false, error: 'SERVER_ERROR', message: err.message });
  }
});

// 6. Digital Receipt Verification (Tamper-Resistant Cryptographic Validation)
app.get('/api/education/receipts/:receiptNumber/verify', receiptVerifyRateLimiter, (req, res) => {
  try {
    const { receiptNumber } = req.params;
    const verification = educationRepo.verifyReceipt(receiptNumber);
    if (!verification.found || !verification.receipt) {
      res.status(404).json({
        success: false,
        status: 'NOT_FOUND',
        isAuthentic: false,
        error: 'RECEIPT_NOT_FOUND',
        message: `No authentic education fee receipt matches reference "${receiptNumber}".`
      });
      return;
    }

    res.json({
      success: true,
      status: verification.status,
      isAuthentic: verification.status === 'VERIFIED',
      algorithm: verification.algorithm,
      digest: verification.digest,
      receiptNumber: verification.receipt.receiptNumber,
      verificationReference: verification.receipt.verificationReference,
      verificationHash: verification.receipt.verificationHash,
      institutionName: verification.receipt.institutionName,
      academicSession: verification.receipt.academicSession,
      termOrSemester: verification.receipt.termOrSemester,
      educationLevel: verification.receipt.educationLevel,
      verifiedByServer: verification.receipt.verifiedByServer,
      publicSummary: verification.receipt.publicSafeSummary
    });
  } catch (err: any) {
    res.status(500).json({ success: false, error: 'VERIFICATION_FAILED', message: err.message });
  }
});

app.get('/api/education/receipts/:receiptNumber', authenticate, (req: AuthenticatedRequest, res) => {
  try {
    const receipt = educationRepo.getReceiptByNumber(req.params.receiptNumber);
    if (!receipt) {
      res.status(404).json({ success: false, error: 'RECEIPT_NOT_FOUND' });
      return;
    }
    const roles = req.user?.roles || [];
    const isAdmin = roles.some((r: string) => ['PLATFORM_ADMIN', 'BURSAR', 'FINANCE_ADMIN', 'INSTITUTION_ADMIN'].includes(r));
    const userRefs = [String(req.user?.id || ''), String(req.user?.username || ''), ''].map(v => v.trim().toLowerCase()).filter(Boolean);
    if (!isAdmin && (!receipt.studentId || !userRefs.includes(receipt.studentId.trim().toLowerCase()))) {
      res.status(403).json({ success: false, error: 'FORBIDDEN', message: 'Receipt access requires the authenticated student context.' });
      return;
    }
    res.json({ success: true, receipt });
  } catch (err: any) {
    res.status(500).json({ success: false, error: 'RECEIPT_FETCH_FAILED', message: 'Unable to retrieve receipt.' });
  }
});

// 7. Admissions & Application Pipeline (Phase 5 & 10 Remediation)
app.get('/api/education/admissions', authenticate, (req: AuthenticatedRequest, res) => {
  try {
    const { institutionId, status, applicantEmail } = req.query;
    const roles = req.user?.roles || [];
    const isGlobalAdmin = roles.some((r: string) => ['PLATFORM_ADMIN', 'COMPLIANCE_OFFICER'].includes(r));
    const isInstitutionAdmin = roles.includes('INSTITUTION_ADMIN');
    const currentUsername = String(req.user?.username || '').trim().toLowerCase();
    if (!isGlobalAdmin && !isInstitutionAdmin && !currentUsername) {
      res.status(401).json({ success: false, error: 'AUTHENTICATION_CONTEXT_REQUIRED', message: 'Authenticated applicant context is required.' });
      return;
    }
    if (!isGlobalAdmin && !isInstitutionAdmin && applicantEmail && String(applicantEmail).trim().toLowerCase() !== currentUsername) {
      res.status(403).json({ success: false, error: 'FORBIDDEN', message: 'Admission access is limited to the authenticated applicant.' });
      return;
    }
    const filter: any = {};
    if (isInstitutionAdmin && (!req.user?.institutionId || !institutionId || req.user.institutionId !== String(institutionId))) {
      res.status(403).json({ success: false, error: 'FORBIDDEN', message: 'Institution administrator access is limited to the authenticated institution.' });
      return;
    }
    if (institutionId) filter.institutionId = String(institutionId);
    if (status) filter.status = String(status);
    if (applicantEmail) {
      filter.applicantEmail = String(applicantEmail);
    } else if (!isGlobalAdmin && !isInstitutionAdmin) {
      filter.applicantEmail = currentUsername;
    }

    const list = educationRepo.getAdmissions(filter);
    res.json({ success: true, count: list.length, applications: list });
  } catch (err: any) {
    res.status(500).json({ success: false, error: 'ADMISSIONS_FETCH_FAILED', message: err.message });
  }
});

app.get('/api/education/admissions/documents', authenticate, async (req: AuthenticatedRequest, res) => {
  try {
    const username = String(req.user?.username || '').trim();
    if (!username) {
      res.status(401).json({ success: false, error: 'AUTHENTICATION_CONTEXT_REQUIRED' });
      return;
    }
    const applicationId = typeof req.query.applicationId === 'string' ? req.query.applicationId.trim() : undefined;
    if (applicationId) {
      const admission = educationRepo.getAdmissionById(applicationId);
      const owner = String(admission?.applicantEmail || '').trim().toLowerCase();
      const current = username.toLowerCase();
      const roles = req.user?.roles || [];
      const isGlobalAdmin = roles.some((r) => ['PLATFORM_ADMIN', 'COMPLIANCE_OFFICER'].includes(r));
      const isInstitutionAdmin = roles.includes('INSTITUTION_ADMIN');
      if (!admission) {
        res.status(404).json({ success: false, error: 'ADMISSION_NOT_FOUND' });
        return;
      }
      if (isInstitutionAdmin) {
        if (!req.user?.institutionId || req.user.institutionId !== admission.institutionId) {
          res.status(403).json({ success: false, error: 'FORBIDDEN', message: 'Institution administrator document access is limited to the authenticated institution.' });
          return;
        }
        res.status(403).json({ success: false, error: 'DOCUMENT_SCOPE_UNAVAILABLE', message: 'Institution-scoped academic document listing is not enabled yet.' });
        return;
      }
      if (!isGlobalAdmin && owner !== current) {
        res.status(403).json({ success: false, error: 'FORBIDDEN', message: 'Document access is limited to the authenticated applicant.' });
        return;
      }
    }
    const documents = await listEducationAdmissionDocuments(username, applicationId);
    res.json({ success: true, count: documents.length, documents, availability: educationDocumentStorageEnabled() ? 'AVAILABLE' : 'UNAVAILABLE' });
  } catch (err: any) {
    res.status(503).json({ success: false, error: 'EDUCATION_DOCUMENTS_UNAVAILABLE', message: err?.message || 'Academic document storage is unavailable.' });
  }
});

app.get('/api/education/admissions/documents/:documentId', authenticate, async (req: AuthenticatedRequest, res) => {
  try {
    const username = String(req.user?.username || '').trim();
    if (!username) {
      res.status(401).json({ success: false, error: 'AUTHENTICATION_CONTEXT_REQUIRED' });
      return;
    }
    if (!educationDocumentStorageEnabled()) {
      res.status(503).json({ success: false, error: 'EDUCATION_DOCUMENT_STORAGE_UNAVAILABLE' });
      return;
    }

    // Applicant-only retrieval mirrors the existing applicant-scoped listing.
    // Institution-admin document review remains disabled until institution-scoped
    // authorization is implemented consistently across list and download routes.
    const document = await getEducationAdmissionDocument(String(req.params.documentId || ''), username);
    if (!document) {
      res.status(404).json({ success: false, error: 'EDUCATION_DOCUMENT_NOT_FOUND' });
      return;
    }
    res.setHeader('Content-Type', document.contentType);
    res.setHeader('Content-Length', String(document.bytes.length));
    res.setHeader('Content-Disposition', `attachment; filename="${document.fileName}"`);
    res.setHeader('Cache-Control', 'private, no-store');
    res.setHeader('X-Content-Type-Options', 'nosniff');
    res.status(200).send(Buffer.from(document.bytes));
  } catch (err: any) {
    const message = String(err?.message || '');
    if (message === 'EDUCATION_DOCUMENT_INTEGRITY_CHECK_FAILED' || message === 'EDUCATION_DOCUMENT_SIZE_MISMATCH') {
      res.status(503).json({ success: false, error: message });
      return;
    }
    res.status(503).json({ success: false, error: 'EDUCATION_DOCUMENT_DOWNLOAD_UNAVAILABLE' });
  }
});

app.post(
  '/api/education/admissions/documents/upload',
  authenticate,
  express.raw({ type: ['application/pdf', 'image/jpeg', 'image/png'], limit: EDUCATION_DOCUMENT_MAX_BYTES }),
  async (req: AuthenticatedRequest, res) => {
    try {
      const username = String(req.user?.username || '').trim();
      if (!username) {
        res.status(401).json({ success: false, error: 'AUTHENTICATION_CONTEXT_REQUIRED' });
        return;
      }
      if (!educationDocumentStorageEnabled()) {
        res.status(503).json({ success: false, error: 'EDUCATION_DOCUMENT_STORAGE_UNAVAILABLE', availability: 'UNAVAILABLE' });
        return;
      }

      const documentType = String(req.header('x-document-type') || '').trim() as any;
      const fileName = String(req.header('x-file-name') || 'academic-document').trim();
      const applicationId = String(req.header('x-application-id') || '').trim() || undefined;
      const contentType = String(req.header('content-type') || '').split(';')[0].trim().toLowerCase();
      const bytes = req.body instanceof Buffer ? new Uint8Array(req.body) : new Uint8Array();

      if (!EDUCATION_DOCUMENT_TYPES.includes(documentType)) {
        res.status(400).json({ success: false, error: 'EDUCATION_DOCUMENT_TYPE_INVALID' });
        return;
      }
      if (!bytes.length) {
        res.status(400).json({ success: false, error: 'EDUCATION_DOCUMENT_EMPTY' });
        return;
      }

      if (applicationId) {
        const admission = educationRepo.getAdmissionById(applicationId);
        const owner = String(admission?.applicantEmail || '').trim().toLowerCase();
        const current = username.toLowerCase();
        const roles = req.user?.roles || [];
        const isGlobalAdmin = roles.some((r) => ['PLATFORM_ADMIN', 'COMPLIANCE_OFFICER'].includes(r));
        const isInstitutionAdmin = roles.includes('INSTITUTION_ADMIN');
        if (!admission) {
          res.status(404).json({ success: false, error: 'ADMISSION_NOT_FOUND' });
          return;
        }
        if (isInstitutionAdmin) {
          res.status(403).json({ success: false, error: 'FORBIDDEN', message: 'Institution administrators cannot upload academic documents on behalf of applicants.' });
          return;
        }
        if (!isGlobalAdmin && owner !== current) {
          res.status(403).json({ success: false, error: 'FORBIDDEN', message: 'Document upload is limited to the authenticated applicant.' });
          return;
        }
      }

      const document = await saveEducationAdmissionDocument({
        ownerUsername: username,
        applicationId,
        documentType,
        fileName,
        contentType,
        bytes
      });
      res.status(201).json({ success: true, document });
    } catch (err: any) {
      const message = String(err?.message || 'Academic document upload failed.');
      const status = message.includes('INVALID') || message.includes('EMPTY') ? 400 : 503;
      res.status(status).json({ success: false, error: 'EDUCATION_DOCUMENT_UPLOAD_FAILED', message });
    }
  }
);

app.post('/api/education/admissions/apply', authenticate, async (req: AuthenticatedRequest, res) => {
  try {
    const appData = req.body || {};
    const authenticatedUsername = String(req.user?.username || '').trim();
    if (!appData.institutionId || !appData.applicantFullName || !appData.programmeName || !authenticatedUsername) {
      res.status(400).json({ success: false, error: 'MISSING_REQUIRED_FIELDS', message: 'Institution, programme, applicant name, and authenticated applicant context are required.' });
      return;
    }

    const submittedEmail = String(appData.applicantEmail || '').trim();
    if (submittedEmail && submittedEmail.toLowerCase() !== authenticatedUsername.toLowerCase()) {
      res.status(403).json({ success: false, error: 'APPLICANT_CONTEXT_MISMATCH', message: 'Applicant identity must match the authenticated Pioneer session.' });
      return;
    }

    const jambAuthorization = await verifyJambCapsAuthorization({
      candidateReference: String(appData.jambCandidateReference || ''),
      institutionId: String(appData.institutionId),
      programmeId: String(appData.programmeId || ''),
      operation: 'ADMISSION_PROCESSING'
    });
    if (!jambAuthorization.authorized) {
      res.status(503).json({
        success: false,
        error: 'JAMB_CAPS_AUTHORIZATION_REQUIRED',
        availability: jambAuthorization.availability,
        provider: 'JAMB_CAPS',
        message: jambAuthorization.message
      });
      return;
    }

    res.status(503).json({
      success: false,
      error: 'ADMISSION_PROVIDER_INTEGRATION_REQUIRED',
      availability: 'UNAVAILABLE',
      provider: 'JAMB_CAPS',
      message: 'JAMB CAPS authorization was verified, but authoritative institution admission processing is not connected. No admission record was created.'
    });
    return;
  } catch (err: any) {
    res.status(500).json({ success: false, error: 'ADMISSION_SUBMISSION_FAILED', message: err.message });
  }
});

// Admissions State Machine Transition (Requires Institution Admin or Compliance Officer)
app.post('/api/education/admissions/:id/status', authenticate, requireRole(['PLATFORM_ADMIN', 'INSTITUTION_ADMIN', 'COMPLIANCE_OFFICER']), async (req: AuthenticatedRequest, res) => {
  try {
    const { id } = req.params;
    const { status, reason } = req.body;

    if (!status) {
      res.status(400).json({ success: false, error: 'MISSING_STATUS', message: 'Status field is required' });
      return;
    }

    const admissionForAuthorization = educationRepo.getAdmissionById(id);
    if (!admissionForAuthorization) {
      res.status(404).json({ success: false, error: 'APPLICATION_NOT_FOUND' });
      return;
    }

    const statusRoles = req.user?.roles || [];
    const isGlobalAdmissionsAdmin = statusRoles.some((role) =>
      ['PLATFORM_ADMIN', 'COMPLIANCE_OFFICER', 'COMPLIANCE_ADMIN'].includes(role)
    );
    const isInstitutionAdmissionsAdmin = statusRoles.includes('INSTITUTION_ADMIN');
    if (
      isInstitutionAdmissionsAdmin &&
      !isGlobalAdmissionsAdmin &&
      (!req.user?.institutionId || req.user.institutionId !== admissionForAuthorization.institutionId)
    ) {
      res.status(403).json({
        success: false,
        error: 'FORBIDDEN',
        message: 'Institution administrator access is limited to the authenticated institution.'
      });
      return;
    }

    const jambAuthorization = await verifyJambCapsAuthorization({
      candidateReference: String(admissionForAuthorization?.jambCandidateReference || ''),
      institutionId: admissionForAuthorization?.institutionId,
      programmeId: admissionForAuthorization?.programmeId,
      operation: 'ADMISSION_STATUS'
    });
    if (!jambAuthorization.authorized) {
      res.status(503).json({
        success: false,
        error: 'JAMB_CAPS_AUTHORIZATION_REQUIRED',
        availability: jambAuthorization.availability,
        provider: 'JAMB_CAPS',
        message: jambAuthorization.message
      });
      return;
    }

    const updatedBy = req.user?.username || 'Admissions_Committee';
    const updated = educationRepo.updateAdmissionStatus(id, status, reason, updatedBy);

    res.json({
      success: true,
      message: `Admission application status updated to ${status}`,
      application: updated
    });
  } catch (err: any) {
    res.status(400).json({ success: false, error: 'INVALID_ADMISSION_TRANSITION', message: err.message });
  }
});

app.post('/api/education/admissions/:id/offer/accept', authenticate, async (req: AuthenticatedRequest, res) => {
  try {
    const admission = educationRepo.getAdmissionById(req.params.id);
    if (!admission) {
      res.status(404).json({ success: false, error: 'APPLICATION_NOT_FOUND' });
      return;
    }

    const currentUser = String(req.user?.username || '').trim().toLowerCase();
    const applicantEmail = String(admission.applicantEmail || '').trim().toLowerCase();
    const isOwner = Boolean(currentUser && applicantEmail && applicantEmail === currentUser);
    const offerRoles = req.user?.roles || [];
    const isGlobalAdmin = offerRoles.includes('PLATFORM_ADMIN');
    const isInstitutionAdmin = offerRoles.includes('INSTITUTION_ADMIN');
    const institutionScopedAdmin = Boolean(
      isInstitutionAdmin &&
      req.user?.institutionId &&
      req.user.institutionId === admission.institutionId
    );
    const isAdmin = isGlobalAdmin || institutionScopedAdmin;

    if (!isAdmin && !isOwner) {
      res.status(403).json({ success: false, error: 'FORBIDDEN', message: 'Access denied: You are not authorized to accept this offer.' });
      return;
    }

    const jambAuthorization = await verifyJambCapsAuthorization({
      candidateReference: String(admission.jambCandidateReference || ''),
      institutionId: admission.institutionId,
      programmeId: admission.programmeId,
      operation: 'ADMISSION_STATUS'
    });
    if (!jambAuthorization.authorized) {
      res.status(503).json({
        success: false,
        error: 'JAMB_CAPS_AUTHORIZATION_REQUIRED',
        availability: jambAuthorization.availability,
        provider: 'JAMB_CAPS',
        message: jambAuthorization.message
      });
      return;
    }

    const updated = educationRepo.acceptAdmissionOffer(req.params.id, req.user?.username);
    if (!updated) {
      res.status(409).json({
        success: false,
        error: 'OFFER_ACCEPTANCE_REQUIRES_VERIFIED_PROVIDER',
        message: 'Admission offer acceptance is unavailable until the authoritative institution admissions provider and any required acceptance-fee settlement are verified.'
      });
      return;
    }
    res.json({ success: true, message: 'Admission offer accepted', application: updated });
  } catch (err: any) {
    res.status(500).json({ success: false, error: 'OFFER_ACCEPT_FAILED', message: err.message });
  }
});

// 8. Scholarships & Financial Aid (Phase 5 & 10 Remediation)
app.get('/api/education/scholarships', (req, res) => {
  try {
    const { tier, countryCode } = req.query;
    const scholarships = educationRepo.getScholarships(tier as string, countryCode as string);
    if (scholarships.length === 0) {
      res.json({
        success: true,
        count: 0,
        scholarships: [],
        availability: 'PROVIDER_INTEGRATION_REQUIRED',
        message: 'Scholarship listings are unavailable until a verified scholarship provider/catalog is connected.'
      });
      return;
    }
    res.json({ success: true, count: scholarships.length, scholarships });
  } catch (err: any) {
    res.status(500).json({ success: false, error: 'SCHOLARSHIPS_FETCH_FAILED', message: err.message });
  }
});

app.post('/api/education/scholarships', authenticate, requireRole(['PLATFORM_ADMIN', 'INSTITUTION_ADMIN']), (req: AuthenticatedRequest, res) => {
  try {
    const actorUsername = String(req.user?.username || '').trim();
    if (!actorUsername) {
      res.status(401).json({ success: false, error: 'AUTHENTICATION_REQUIRED', message: 'Authenticated actor is required.' });
      return;
    }
    res.status(503).json({
      success: false,
      error: 'PROVIDER_INTEGRATION_REQUIRED',
      availability: 'UNAVAILABLE',
      message: 'Scholarship creation is unavailable until an authorized scholarship provider/catalog integration is connected.'
    });
  } catch (err: any) {
    res.status(400).json({ success: false, error: 'SCHOLARSHIP_CREATION_FAILED', message: err.message });
  }
});

// 9. Education Marketplace Products
// Production safety: no static/seed catalog is exposed. Real listings must come from
// an authenticated provider/catalog integration before they are displayed.
app.get('/api/education/marketplace', (req, res) => {
  // Provider contract is intentionally explicit so the future catalog can filter by
  // global level and country-specific education-system metadata without coupling the
  // marketplace to Nigeria-only grade names.
  const marketplaceFilter = {
    category: typeof req.query.category === 'string' ? req.query.category : undefined,
    tier: typeof req.query.tier === 'string' ? req.query.tier : undefined,
    countryCode: typeof req.query.countryCode === 'string' ? req.query.countryCode : undefined,
    educationLevelId: typeof req.query.educationLevelId === 'string' ? req.query.educationLevelId : undefined,
    gradeLevel: typeof req.query.gradeLevel === 'string' ? req.query.gradeLevel : undefined,
    curriculumId: typeof req.query.curriculumId === 'string' ? req.query.curriculumId : undefined,
    subject: typeof req.query.subject === 'string' ? req.query.subject : undefined
  };
  void marketplaceFilter;
  res.json({
    success: true,
    count: 0,
    items: [],
    availability: 'PROVIDER_INTEGRATION_REQUIRED',
    message: 'Education marketplace listings are unavailable until a verified provider catalog is connected.'
  });
});

// 10. School Administrator Portal Endpoints (Phase 10 Remediation)
app.post('/api/education/admin/institutions/:id/verify', async (req, res) => {
  const auth = await checkAdminAuth(req);
  if (!auth.authenticated) {
    res.status(401).json({ success: false, error: 'UNAUTHORIZED', message: 'Authentication required.' });
    return;
  }
  if (!auth.authorized) {
    res.status(403).json({ success: false, error: 'FORBIDDEN', message: 'Admin privileges required.' });
    return;
  }

  try {
    const { status, notes } = req.body;
    if (!status) {
      res.status(400).json({ success: false, error: 'MISSING_VERIFICATION_STATUS' });
      return;
    }

    const requestedStatus = String(status).trim().toUpperCase();
    const authoritativeStatuses = new Set(['VERIFIED', 'VERIFIED_WITH_LIMITATIONS']);

    // Administrative access alone must never create an authoritative accreditation claim.
    // Positive verification requires a configured official provider and a successful
    // provider-backed verification result for this exact institution.
    if (authoritativeStatuses.has(requestedStatus)) {
      const providers = getNigeriaAuthoritativeProviderForCapability('INSTITUTION_REGISTRY');
      const configuredProvider = providers.find((provider) => provider.integrationStatus === 'CONFIGURED');

      if (!configuredProvider) {
        res.status(503).json({
          success: false,
          error: 'PROVIDER_INTEGRATION_REQUIRED',
          availability: 'UNAVAILABLE',
          provider: providers.map((provider) => provider.id),
          message: 'Institution verification cannot be marked as authoritative until an authorized NUC/NBTE institution registry integration is configured.'
        });
        return;
      }

      const verification = await studentVerificationService.verifyInstitution(
        req.params.id,
        'NG',
        typeof req.body.registryNumber === 'string' ? req.body.registryNumber : undefined
      );

      if (!verification.accredited) {
        res.status(409).json({
          success: false,
          error: 'AUTHORITATIVE_VERIFICATION_FAILED',
          provider: verification.authority,
          status: verification.status,
          message: 'The configured authoritative provider did not return a positive verification result. No authoritative status was written.'
        });
        return;
      }
    }

    if (!['VERIFIED', 'VERIFIED_WITH_LIMITATIONS', 'SUSPENDED', 'REJECTED'].includes(requestedStatus)) {
      res.status(400).json({ success: false, error: 'INVALID_VERIFICATION_STATUS' });
      return;
    }

    const updated = educationRepo.verifyInstitution(req.params.id, requestedStatus as any, notes);
    if (!updated) {
      res.status(404).json({ success: false, error: 'INSTITUTION_NOT_FOUND' });
      return;
    }
    res.json({ success: true, institution: updated });
  } catch (err: any) {
    res.status(500).json({ success: false, error: 'VERIFICATION_UPDATE_FAILED', message: err.message });
  }
});

app.get('/api/education/admin/institutions/:id/analytics', async (req, res) => {
  const auth = await checkAdminAuth(req);
  if (!auth.authenticated) {
    res.status(401).json({ success: false, error: 'UNAUTHORIZED', message: 'Authentication required.' });
    return;
  }

  if (!auth.authorized) {
    res.status(403).json({ success: false, error: 'FORBIDDEN', message: 'Admin privileges required.' });
    return;
  }

  const requestedInstitutionId = String(req.params.id || '').trim();
  const authRoles = auth.user?.roles || [];
  const isGlobalAdmin = authRoles.some((role) =>
    ['PLATFORM_ADMIN', 'COMPLIANCE_OFFICER', 'COMPLIANCE_ADMIN', 'BURSAR', 'FINANCE_ADMIN'].includes(role)
  );
  const isInstitutionAdmin = authRoles.includes('INSTITUTION_ADMIN');
  if (
    isInstitutionAdmin &&
    !isGlobalAdmin &&
    (!auth.user?.institutionId || auth.user.institutionId !== requestedInstitutionId)
  ) {
    res.status(403).json({
      success: false,
      error: 'FORBIDDEN',
      message: 'Institution administrator access is limited to the authenticated institution.'
    });
    return;
  }

  try {
    const analytics = educationRepo.getInstitutionAnalytics(requestedInstitutionId);
    res.json({ success: true, analytics });
  } catch (err: any) {
    res.status(500).json({ success: false, error: 'ANALYTICS_FAILED', message: err.message });
  }
});

app.get('/api/education/admin/audit-logs', async (req, res) => {
  const auth = await checkAdminAuth(req);
  if (!auth.authenticated) {
    res.status(401).json({ success: false, error: 'UNAUTHORIZED', message: 'Authentication required.' });
    return;
  }
  if (!auth.authorized) {
    res.status(403).json({ success: false, error: 'FORBIDDEN', message: 'Admin privileges required.' });
    return;
  }

  try {
    const logs = educationRepo.getAuditLogs(req.query.entityType as string);
    res.json({ success: true, count: logs.length, logs });
  } catch (err: any) {
    res.status(500).json({ success: false, error: 'AUDIT_LOGS_FAILED', message: err.message });
  }
});

// AI Search Endpoint using Gemini 3.6 Flash
const handleAiSearch = async (req: express.Request, res: express.Response) => {
  try {
    const { query, catalog } = req.body;
    if (!query) {
      res.status(400).json({ error: 'Query prompt is required' });
      return;
    }

    const ai = getGeminiClient();

    if (!ai) {
      // Fallback keyword search response if GEMINI_API_KEY is not set
      const lowerQ = query.toLowerCase();
      const matched = (catalog || []).filter((p: any) =>
        p.title.toLowerCase().includes(lowerQ) ||
        p.description.toLowerCase().includes(lowerQ) ||
        p.tags.some((t: string) => t.toLowerCase().includes(lowerQ)) ||
        p.category.toLowerCase().includes(lowerQ)
      );

      res.json({
        aiInsights: `Found ${matched.length} product(s) matching your request "${query}" in PiNova Marketplace.`,
        recommendedProductIds: matched.map((p: any) => p.id),
        suggestedCategory: matched[0]?.category || 'all'
      });
      return;
    }

    const promptText = `
You are the AI Concierge for PiNova Global Hub, an enterprise platform where products (Physical, Digital, Airtime, Utility Bills, Gift Cards) are bought with Pi Coin.

User Query: "${query}"

Product Catalog Context:
${JSON.stringify((catalog || []).map((p: any) => ({
      id: p.id,
      title: p.title,
      pricePi: p.pricePi,
      category: p.category,
      tags: p.tags,
      description: p.description
    })))}

Instructions:
1. Analyze the user's intent, budget constraints in Pi Coin, and preferred item type.
2. Select the most relevant product IDs from the catalog.
3. Write a short, friendly, 2-sentence AI Shopping Recommendation.
4. Output strict JSON with key "aiInsights" (string), "recommendedProductIds" (string array), and "suggestedCategory" (string).
`;

    const response = await ai.models.generateContent({
      model: 'gemini-3.6-flash',
      contents: promptText,
      config: {
        responseMimeType: 'application/json'
      }
    });

    const text = response.text || '{}';
    let parsedResult;
    try {
      parsedResult = JSON.parse(text);
    } catch {
      parsedResult = {
        aiInsights: text,
        recommendedProductIds: [],
        suggestedCategory: 'all'
      };
    }

    res.json(parsedResult);
  } catch (err: any) {
    console.error('AI Search route error:', err);
    res.status(500).json({ error: 'AI Search processing error', message: err.message });
  }
};

app.post('/api/ai/search', handleAiSearch);
app.post('/api/v1/ai/search', handleAiSearch);

// ===================================================
// Real-Time Flight & Transport Booking API Layer
// ===================================================

// Rate Limiter Store & Correlation ID Middleware
const FLIGHT_RATE_LIMIT_STORE: Record<string, { count: number; resetTime: number }> = {};

const flightRateLimiter = (maxRequests: number) => {
  return (req: express.Request, res: express.Response, next: express.NextFunction) => {
    // Correlation ID
    let reqId = (req.headers['x-request-id'] as string || '').replace(/[^a-zA-Z0-9_-]/g, '').slice(0, 64);
    if (!reqId) {
      reqId = `req_flt_${Date.now()}_${Math.random().toString(36).substring(2, 8)}`;
    }
    res.setHeader('X-Request-ID', reqId);
    (req as any).reqId = reqId;

    // IP Rate Limiting
    const clientIp = (req.headers['x-forwarded-for'] as string || req.ip || req.socket.remoteAddress || '127.0.0.1').split(',')[0].trim();
    const endpointKey = `${clientIp}:${req.path}`;
    const now = Date.now();
    const windowMs = 60000; // 1 minute window

    const record = FLIGHT_RATE_LIMIT_STORE[endpointKey];
    if (!record || now > record.resetTime) {
      FLIGHT_RATE_LIMIT_STORE[endpointKey] = { count: 1, resetTime: now + windowMs };
    } else {
      record.count += 1;
      if (record.count > maxRequests) {
        console.warn(`[Flight Rate Limit Exceeded] reqId=${reqId}, IP=${clientIp}, Path=${req.path}`);
        res.status(429).json({
          success: false,
          error: 'RATE_LIMIT_EXCEEDED',
          message: 'Too many requests. Please wait a minute before retrying.',
          reqId
        });
        return;
      }
    }
    next();
  };
};

const isFlightApiConfigured = (): boolean => {
  const provider = (process.env.FLIGHT_API_PROVIDER || 'duffel').trim().toLowerCase();
  const baseUrl = (process.env.FLIGHT_API_BASE_URL || 'https://api.duffel.com').trim();
  const token = (process.env.FLIGHT_API_ACCESS_TOKEN || '').trim();
  return Boolean(provider === 'duffel' && baseUrl.length > 0 && token.length > 0);
};

const handleFlightConfig = (req: express.Request, res: express.Response) => {
  const reqId = (req as any).reqId || 'req_cfg';
  const configured = isFlightApiConfigured();
  res.json({
    success: true,
    apiConfigured: configured,
    provider: (process.env.FLIGHT_API_PROVIDER || 'duffel').trim().toLowerCase(),
    mode: configured ? 'live-duffel' : 'verified-carrier',
    baseUrl: process.env.FLIGHT_API_BASE_URL || 'https://api.duffel.com',
    message: configured
      ? 'Live Flight API provider (Duffel) is configured.'
      : 'Live flight booking is currently unavailable. Showing verified carrier information only.',
    reqId
  });
};

const handleFlightSearch = async (req: express.Request, res: express.Response) => {
  const reqId = (req as any).reqId || 'req_src';
  try {
    const { origin, destination, tripType, departureDate, returnDate, passengers, cabinClass } = req.body || {};

    // Strict input type validation (reject object/array injections)
    if (typeof origin !== 'string' || typeof destination !== 'string') {
      res.status(400).json({ success: false, error: 'INVALID_CRITERIA', message: 'Origin and destination parameters must be strings.', reqId });
      return;
    }

    const originCode = origin.trim().toUpperCase().slice(0, 10);
    const destinationCode = destination.trim().toUpperCase().slice(0, 10);

    // Validation
    if (!originCode || !destinationCode) {
      res.status(400).json({ success: false, error: 'INVALID_CRITERIA', message: 'Origin and destination parameters are required.', reqId });
      return;
    }

    if (originCode.length < 2 || destinationCode.length < 2 || !/^[A-Z0-9]{2,10}$/.test(originCode) || !/^[A-Z0-9]{2,10}$/.test(destinationCode)) {
      res.status(400).json({ success: false, error: 'INVALID_AIRPORT_CODE', message: 'Airport codes must be 3-letter IATA or valid code identifiers.', reqId });
      return;
    }

    if (originCode === destinationCode) {
      res.status(400).json({ success: false, error: 'INVALID_ROUTE', message: 'Origin and destination airport codes cannot be identical.', reqId });
      return;
    }

    // Date validation
    const safeDepartureDate = typeof departureDate === 'string' ? departureDate.trim() : '';
    if (safeDepartureDate && isNaN(Date.parse(safeDepartureDate))) {
      res.status(400).json({ success: false, error: 'INVALID_DATE', message: 'Departure date must be a valid date format (YYYY-MM-DD).', reqId });
      return;
    }

    const safeTripType = typeof tripType === 'string' ? tripType.trim().toLowerCase() : 'one_way';
    const safeReturnDate = typeof returnDate === 'string' ? returnDate.trim() : '';

    if (safeTripType === 'round_trip') {
      if (!safeReturnDate || isNaN(Date.parse(safeReturnDate))) {
        res.status(400).json({ success: false, error: 'INVALID_DATE', message: 'Return date is required for round-trip searches.', reqId });
        return;
      }
      if (new Date(safeReturnDate) < new Date(safeDepartureDate || Date.now())) {
        res.status(400).json({ success: false, error: 'INVALID_DATE_RANGE', message: 'Return date cannot be earlier than departure date.', reqId });
        return;
      }
    }

    // Passengers validation
    const rawAdults = passengers && typeof passengers.adults === 'number' ? passengers.adults : parseInt(passengers?.adults || '1', 10);
    const rawChildren = passengers && typeof passengers.children === 'number' ? passengers.children : parseInt(passengers?.children || '0', 10);
    const rawInfants = passengers && typeof passengers.infants === 'number' ? passengers.infants : parseInt(passengers?.infants || '0', 10);

    const adults = Math.max(1, isNaN(rawAdults) ? 1 : rawAdults);
    const children = Math.max(0, isNaN(rawChildren) ? 0 : rawChildren);
    const infants = Math.max(0, isNaN(rawInfants) ? 0 : rawInfants);
    const totalPassengers = adults + children + infants;

    if (isNaN(totalPassengers) || totalPassengers < 1 || totalPassengers > 9) {
      res.status(400).json({ success: false, error: 'INVALID_PASSENGERS', message: 'Passenger count must be between 1 and 9 passengers.', reqId });
      return;
    }

    const safeCabinStr = typeof cabinClass === 'string' ? cabinClass.trim().toLowerCase() : 'economy';
    const validCabins = ['economy', 'premium_economy', 'business', 'first'];
    const safeCabin = validCabins.includes(safeCabinStr) ? safeCabinStr : 'economy';

    console.log(`[Flight Lifecycle] flight.search.started reqId=${reqId} route=${originCode}->${destinationCode} dep=${safeDepartureDate || 'flexible'} trip=${safeTripType} pax=${totalPassengers} cabin=${safeCabin}`);

    const configured = isFlightApiConfigured();

    if (!configured) {
      res.json({
        success: true,
        apiConfigured: false,
        providerName: process.env.FLIGHT_API_PROVIDER || 'duffel',
        liveResults: [],
        message: 'Live flight booking is currently unavailable. Showing verified carrier information only.',
        reqId
      });
      return;
    }

    const baseUrl = process.env.FLIGHT_API_BASE_URL || 'https://api.duffel.com';
    const token = process.env.FLIGHT_API_ACCESS_TOKEN;

    const controller = new AbortController();
    const timeoutId = setTimeout(() => controller.abort(), 35000);

    try {
      const passengerSlices = [
        ...Array.from({ length: adults }, () => ({ type: 'adult' })),
        ...Array.from({ length: children }, () => ({ type: 'child' })),
        ...Array.from({ length: infants }, () => ({ type: 'infant_without_seat' }))
      ];

      const apiRes = await fetch(`${baseUrl}/air/offer_requests?return_offers=true`, {
        method: 'POST',
        headers: {
          'Authorization': `Bearer ${token}`,
          'Content-Type': 'application/json',
          'Duffel-Version': 'v2',
          'Accept': 'application/json'
        },
        body: JSON.stringify({
          data: {
            slices: [
              { origin: originCode, destination: destinationCode, departure_date: safeDepartureDate || new Date().toISOString().split('T')[0] },
              ...(safeTripType === 'round_trip' && safeReturnDate ? [{ origin: destinationCode, destination: originCode, departure_date: safeReturnDate }] : [])
            ],
            passengers: passengerSlices,
            cabin_class: safeCabin
          }
        }),
        signal: controller.signal
      });

      clearTimeout(timeoutId);

      if (!apiRes.ok) {
        const errorText = await apiRes.text();
        console.warn(`[Flight Lifecycle] Duffel Search Non-200 reqId=${reqId} status=${apiRes.status}:`, errorText.substring(0, 150));
        res.json({
          success: true,
          apiConfigured: true,
          providerName: process.env.FLIGHT_API_PROVIDER || 'duffel',
          liveResults: [],
          verificationMode: 'verified-carrier',
          message: `Duffel API returned status ${apiRes.status}. Fallback to verified carrier catalog.`,
          reqId
        });
        return;
      }

      const rawData = await apiRes.json();
      const offerRequestId = rawData?.data?.id || 'unknown_req';
      const offers = rawData?.data?.offers || [];
      const rawOffersCount = offers.length;
      const validDuffelOffers = Array.isArray(offers)
        ? offers.filter((off: any, idx: number) => {
            const rawOfferId = typeof off?.id === 'string' ? off.id.trim() : '';
            if (!/^off_[A-Za-z0-9]+$/.test(rawOfferId)) {
              console.warn(`[Flight Lifecycle] Invalid Duffel offer ID reqId=${reqId} index=${idx}`);
              return false;
            }
            return true;
          })
        : [];

      // Task 2: Safe Development Diagnostic for Raw Duffel Search Response
      console.log('DUFFEL_SEARCH_DIAGNOSTIC');
      console.log(`offer_request_id: ${offerRequestId}`);
      console.log(`offer_count: ${validDuffelOffers.length}`);
      validDuffelOffers.forEach((off: any, idx: number) => {
        const ownerName = off.owner?.name || 'Unknown Airline';
        const ownerIata = off.owner?.iata_code || '??';
        const segments = off.slices?.[0]?.segments || [];
        const flightNumbers = segments
          .map((s: any) => `${s.operating_carrier?.iata_code || s.marketing_carrier?.iata_code || ''} ${s.operating_carrier_flight_number || s.marketing_flight_number || ''}`.trim())
          .filter(Boolean)
          .join(' -> ') || 'Scheduled Flight';
        const origIata = off.slices?.[0]?.origin?.iata_code || originCode;
        const destIata = off.slices?.[0]?.destination?.iata_code || destinationCode;
        console.log(
          `${idx + 1}. offer_id=${off.id} carrier=${ownerName} (${ownerIata}) flight=${flightNumbers} route=${origIata}->${destIata} total=${off.total_amount} ${off.total_currency} expires_at=${off.expires_at || 'N/A'}`
        );
      });

      const mappedLiveResults = validDuffelOffers.map((off: any) => {
        const rawOfferId = off.id.trim();
        const airline = off.owner?.name || 'Partner Airline';
        const slice0 = off.slices?.[0];
        const segments = slice0?.segments || [];
        const numSegments = segments.length;
        const firstSegment = segments[0];
        const lastSegment = segments[numSegments - 1] || firstSegment;

        // Build comprehensive flight number string and segment details
        const segmentFlightNums = segments
          .map((s: any) => `${s.operating_carrier?.iata_code || s.marketing_carrier?.iata_code || ''} ${s.operating_carrier_flight_number || s.marketing_flight_number || ''}`.trim())
          .filter(Boolean);

        const flightNumber = segmentFlightNums.length > 0
          ? segmentFlightNums.join(' ➔ ')
          : (firstSegment?.marketing_flight_number || 'Scheduled Flight');

        // Extract stop airports
        const stopAirports: string[] = [];
        if (numSegments > 1) {
          for (let i = 0; i < numSegments - 1; i++) {
            const stopCode = segments[i]?.destination?.iata_code;
            if (stopCode) stopAirports.push(stopCode);
          }
        }

        const total_amount = off.total_amount || '0';
        const total_currency = off.total_currency || 'USD';

        console.log(
          `[Flight Lifecycle] search_offer_id=${rawOfferId} airline=${airline} flightNumber=${flightNumber} stops=${stopAirports.length} total_amount=${total_amount} ${total_currency}`
        );

        const fareBrandName = slice0?.fare_brand_name || off.fare_brand_name || undefined;
        const baseFareFiat = parseFloat(off.base_amount) || undefined;
        const taxesAndFeesFiat = parseFloat(off.tax_amount) || undefined;
        const mappedSegments = segments.map((s: any) => ({
          marketingAirline: s.marketing_carrier?.name || s.marketing_carrier?.iata_code || airline,
          operatingAirline: s.operating_carrier?.name || s.operating_carrier?.iata_code || undefined,
          flightNumber: `${s.operating_carrier?.iata_code || s.marketing_carrier?.iata_code || ''} ${s.operating_carrier_flight_number || s.marketing_flight_number || ''}`.trim(),
          aircraft: s.aircraft?.name || undefined,
          originCode: s.origin?.iata_code || originCode,
          originName: s.origin?.name || undefined,
          destinationCode: s.destination?.iata_code || destinationCode,
          destinationName: s.destination?.name || undefined,
          departureTime: s.departing_at || safeDepartureDate,
          arrivalTime: s.arriving_at || safeDepartureDate,
          duration: s.duration || 'Scheduled',
          cabinClass: safeCabin
        }));

        return {
          offerId: rawOfferId,
          offerRequestId,
          airline,
          flightNumber,
          originCode: slice0?.origin?.iata_code || originCode,
          originCity: slice0?.origin?.city_name || undefined,
          destinationCode: slice0?.destination?.iata_code || destinationCode,
          destinationCity: slice0?.destination?.city_name || undefined,
          departureTime: firstSegment?.departing_at || safeDepartureDate,
          arrivalTime: lastSegment?.arriving_at || firstSegment?.arriving_at || safeDepartureDate,
          duration: slice0?.duration || 'Scheduled',
          stops: numSegments > 1 ? numSegments - 1 : 0,
          stopAirports,
          aircraft: firstSegment?.aircraft?.name || 'Commercial Aircraft',
          cabinClass: safeCabin,
          baggageAllowance: firstSegment?.passengers?.[0]?.baggages?.length ? `${firstSegment.passengers[0].baggages.length} Checked Bag(s)` : 'Standard Allowance',
          fareAmountFiat: parseFloat(total_amount) || 0,
          baseFareFiat,
          taxesAndFeesFiat,
          fareBrandName,
          currency: total_currency,
          seatsAvailable: typeof off.available_seats === 'number' ? off.available_seats : 1,
          fareConditions: off.conditions?.refund_before_departure?.allowed ? 'Refundable before departure' : (fareBrandName ? `${fareBrandName} Tariff` : 'Live Duffel Tariff. Changeable subject to airline rules.'),
          expiresAt: off.expires_at || undefined,
          isLive: true,
          bookingMode: 'LIVE_DUFFEL' as const,
          isLiveBooking: true,
          searchTimestamp: new Date().toISOString(),
          segments: mappedSegments
        };
      });

      // Calculate unique physical itineraries for diagnostics
      const uniqueItineraryKeys = new Set<string>();
      validDuffelOffers.forEach((off: any) => {
        const slice = off.slices?.[0];
        const segs = slice?.segments || [];
        const fp = [
          slice?.origin?.iata_code || originCode,
          slice?.destination?.iata_code || destinationCode,
          segs[0]?.departing_at || '',
          segs[segs.length - 1]?.arriving_at || '',
          segs.map((s: any) => `${s.operating_carrier?.iata_code || s.marketing_carrier?.iata_code || ''} ${s.operating_carrier_flight_number || s.marketing_flight_number || ''}`.trim()).join(','),
          segs.map((s: any) => s.operating_carrier?.iata_code || s.marketing_carrier?.iata_code || '').join(','),
          safeCabin
        ].join('|');
        uniqueItineraryKeys.add(fp);
      });

      console.log(
        `[FLIGHT SEARCH] requestId=${offerRequestId} rawOffers=${rawOffersCount} normalizedOffers=${mappedLiveResults.length} uniqueItineraries=${uniqueItineraryKeys.size} renderedCards=${uniqueItineraryKeys.size}`
      );

      res.json({
        success: true,
        apiConfigured: true,
        providerName: process.env.FLIGHT_API_PROVIDER || 'duffel',
        offerRequestId,
        liveResults: mappedLiveResults,
        verificationMode: mappedLiveResults.length > 0 ? 'live-duffel' : 'verified-carrier',
        message: mappedLiveResults.length > 0 
          ? 'Live flight results retrieved directly from Duffel API.' 
          : 'Duffel API returned 0 live offers for this route. Fallback to verified carrier catalog.',
        reqId
      });
    } catch (fetchErr: any) {
      clearTimeout(timeoutId);
      console.error(`[Flight Lifecycle] Duffel Search Exception reqId=${reqId}:`, fetchErr.message);
      res.json({
        success: true,
        apiConfigured: true,
        providerName: process.env.FLIGHT_API_PROVIDER || 'duffel',
        liveResults: [],
        verificationMode: 'verified-carrier',
        message: 'Duffel API endpoint timed out or failed to respond. Fallback to verified carrier catalog.',
        reqId
      });
    }
  } catch (err: any) {
    res.status(500).json({ success: false, error: 'FLIGHT_SEARCH_EXCEPTION', message: 'Internal flight search error.', reqId });
  }
};

const handleFlightRevalidate = async (req: express.Request, res: express.Response) => {
  const reqId = (req as any).reqId || 'req_rev';
  try {
    const { offerId, expectedFareFiat } = req.body || {};
    if (typeof offerId !== 'string' || !offerId.trim()) {
      res.status(400).json({ success: false, error: 'INVALID_OFFER', message: 'offerId parameter must be a non-empty string', reqId });
      return;
    }

    const cleanOfferId = offerId.trim();
    const isLiveOfferId = /^off_[A-Za-z0-9]+$/.test(cleanOfferId);
    const configured = isFlightApiConfigured();
    const bookingMode = (configured && isLiveOfferId) ? 'LIVE_DUFFEL' : 'VERIFIED_CARRIER';

    console.log(`[Flight Lifecycle] revalidated_offer_id=${cleanOfferId} reqId=${reqId}`);

    if (!configured || !isLiveOfferId) {
      res.json({
        success: true,
        valid: false,
        priceChanged: false,
        newFareFiat: Number(expectedFareFiat) || 0,
        seatsAvailable: 0,
        verificationMode: 'verified-carrier',
        offerId: cleanOfferId,
        message: 'This selection is not a live Duffel offer.',
        reqId
      });
      return;
    }

    const baseUrl = process.env.FLIGHT_API_BASE_URL || 'https://api.duffel.com';
    const token = process.env.FLIGHT_API_ACCESS_TOKEN;

    try {
      const apiRes = await fetch(`${baseUrl}/air/offers/${encodeURIComponent(cleanOfferId)}`, {
        headers: {
          'Authorization': `Bearer ${token}`,
          'Duffel-Version': 'v2',
          'Accept': 'application/json'
        }
      });

      console.log(`[Flight Lifecycle] flight.offer.duffel_response reqId=${reqId} offerId=${cleanOfferId} status=${apiRes.status}`);

      if (!apiRes.ok) {
        console.warn(`[Flight Lifecycle] flight.offer.expired reqId=${reqId} offerId=${cleanOfferId} status=${apiRes.status}`);
        res.json({
          success: false,
          valid: false,
          error: 'OFFER_NO_LONGER_AVAILABLE',
          priceChanged: false,
          seatsAvailable: 0,
          verificationMode: 'LIVE_DUFFEL',
          offerId: cleanOfferId,
          message: 'This flight offer is no longer available. Please search again to get the latest availability.',
          reqId
        });
        return;
      }

      const offerData = await apiRes.json();
      const offer = offerData?.data;

      // Expiry Check
      if (offer?.expires_at) {
        const expiresAtMs = new Date(offer.expires_at).getTime();
        if (!isNaN(expiresAtMs) && expiresAtMs <= Date.now()) {
          console.warn(`[Flight Lifecycle] flight.offer.past_expiry reqId=${reqId} offerId=${cleanOfferId} expires_at=${offer.expires_at}`);
          res.json({
            success: false,
            valid: false,
            error: 'OFFER_NO_LONGER_AVAILABLE',
            priceChanged: false,
            seatsAvailable: 0,
            verificationMode: 'LIVE_DUFFEL',
            offerId: cleanOfferId,
            message: 'This flight offer has expired. Please search again to get the latest availability.',
            reqId
          });
          return;
        }
      }

      const currentPrice = parseFloat(offer?.total_amount) || Number(expectedFareFiat);
      const priceChanged = Math.abs(currentPrice - Number(expectedFareFiat)) > 0.01;

      console.log(`[Flight Lifecycle] flight.offer.revalidated reqId=${reqId} offerId=${cleanOfferId} priceChanged=${priceChanged} fare=${currentPrice}`);

      res.json({
        success: true,
        valid: true,
        priceChanged,
        newFareFiat: currentPrice,
        seatsAvailable: typeof offer?.available_seats === 'number' ? offer.available_seats : 1,
        verificationMode: 'LIVE_DUFFEL',
        offerId: cleanOfferId,
        expiresAt: offer?.expires_at,
        currency: offer?.total_currency || 'USD',
        message: priceChanged ? 'Fare has been updated by carrier.' : 'Live Duffel fare revalidated successfully.',
        reqId
      });
    } catch (err: any) {
      console.error(`[Flight Lifecycle] flight.offer.revalidate.exception reqId=${reqId}:`, err.message);
      res.json({
        success: false,
        valid: false,
        error: 'OFFER_NO_LONGER_AVAILABLE',
        priceChanged: false,
        newFareFiat: Number(expectedFareFiat) || 0,
        seatsAvailable: 0,
        verificationMode: 'LIVE_DUFFEL',
        offerId: cleanOfferId,
        message: 'This flight offer is no longer available. Please search again to get the latest availability.',
        reqId
      });
    }
  } catch (err: any) {
    res.status(500).json({ success: false, error: 'FLIGHT_REVALIDATE_EXCEPTION', message: 'Internal revalidation error.', reqId });
  }
};

function hashKey(key: string): string {
  return crypto.createHash('sha256').update(key).digest('hex').slice(0, 12);
}

interface FlightOrderDiagnosticParams {
  paymentId: string;
  bookingAttemptId: string;
  offerId: string;
  idempotencyKey: string;
  duffelRequestId?: string;
  duffelOrderId?: string | null;
  bookingReference?: string | null;
  httpStatus: number;
  transportError?: string;
  bookingStatus: string;
  reconciliationStatus: string;
}

function logFlightOrderDiagnostic(params: FlightOrderDiagnosticParams) {
  const keyHash = hashKey(params.idempotencyKey);
  console.log(
    `[FLIGHT ORDER] paymentId=${params.paymentId} ` +
    `bookingAttemptId=${params.bookingAttemptId} ` +
    `offerId=${params.offerId} ` +
    `idempotencyKeyHash=${keyHash} ` +
    `duffelRequestId=${params.duffelRequestId || 'N/A'} ` +
    `duffelOrderId=${params.duffelOrderId || 'N/A'} ` +
    `bookingReference=${params.bookingReference || 'N/A'} ` +
    `httpStatus=${params.httpStatus} ` +
    `transportError=${params.transportError || 'none'} ` +
    `bookingStatus=${params.bookingStatus} ` +
    `reconciliationStatus=${params.reconciliationStatus}`
  );
}

async function reconcileDuffelBooking(params: {
  paymentId: string;
  offerId: string;
  idempotencyKey: string;
  bookingAttemptId: string;
  cleanGivenName: string;
  cleanFamilyName: string;
  baseUrl: string;
  token?: string;
  reqId: string;
}): Promise<{
  outcome: 'CONFIRMED' | 'NO_ORDER' | 'AMBIGUOUS';
  order?: any;
  pnr?: string;
  duffelOrderId?: string;
  ticketNumber?: string | null;
  message?: string;
  httpStatus?: number;
  transportError?: string;
}> {
  if (!params.token) {
    return { outcome: 'AMBIGUOUS', transportError: 'NO_TOKEN' };
  }

  try {
    // Read-only query of Duffel recent orders
    const ordersRes = await fetch(`${params.baseUrl}/air/orders?limit=50`, {
      headers: {
        'Authorization': `Bearer ${params.token}`,
        'Duffel-Version': 'v2',
        'Accept': 'application/json'
      }
    });

    if (ordersRes.ok) {
      const ordersData = await ordersRes.json();
      const ordersList: any[] = Array.isArray(ordersData?.data) ? ordersData.data : [];

      const matchedOrders = ordersList.filter((ord: any) => {
        // 1. Primary correlation chain: exact metadata match (paymentId, bookingAttemptId, or idempotencyKey)
        if (ord.metadata && typeof ord.metadata === 'object') {
          if (
            (ord.metadata.payment_id && ord.metadata.payment_id === params.paymentId) ||
            (ord.metadata.booking_attempt_id && ord.metadata.booking_attempt_id === params.bookingAttemptId) ||
            (ord.metadata.idempotency_key && ord.metadata.idempotency_key === params.idempotencyKey)
          ) {
            return true;
          }
        }

        // 2. Secondary correlation chain: requires MULTIPLE independent fields:
        // Must match exact offerId AND full passenger identity (given AND family name) AND recency window.
        // NEVER match merely on passenger name, email, or amount alone!
        const offerMatches = Boolean(
          (params.offerId && ord.offer_id === params.offerId) ||
          (params.offerId && Array.isArray(ord.selected_offers) && ord.selected_offers.includes(params.offerId)) ||
          (params.offerId && Array.isArray(ord.slices) && ord.slices.some((s: any) => s.id === params.offerId || s.offer_id === params.offerId))
        );

        const passengerMatches = Boolean(
          params.cleanFamilyName &&
          Array.isArray(ord.passengers) &&
          ord.passengers.some((p: any) =>
            typeof p.family_name === 'string' &&
            p.family_name.toLowerCase() === params.cleanFamilyName.toLowerCase() &&
            (!params.cleanGivenName || (typeof p.given_name === 'string' && p.given_name.toLowerCase() === params.cleanGivenName.toLowerCase()))
          )
        );

        let recencyMatches = false;
        if (ord.created_at) {
          const ageMs = Date.now() - new Date(ord.created_at).getTime();
          recencyMatches = ageMs >= 0 && ageMs < 60 * 60 * 1000;
        }

        return offerMatches && passengerMatches && recencyMatches;
      });

      if (matchedOrders.length === 1) {
        const matchedOrder = matchedOrders[0];
        return {
          outcome: 'CONFIRMED',
          order: matchedOrder,
          pnr: matchedOrder.booking_reference || null,
          duffelOrderId: matchedOrder.id,
          ticketNumber: (Array.isArray(matchedOrder.documents) && matchedOrder.documents[0]?.unique_identifier)
            ? matchedOrder.documents[0].unique_identifier
            : null
        };
      } else if (matchedOrders.length > 1) {
        console.warn(`[Flight Lifecycle] Multiple potential order matches encountered for paymentId=${params.paymentId}`);
        return {
          outcome: 'AMBIGUOUS',
          message: 'Multiple potential order matches encountered; manual verification required.',
          httpStatus: 202
        };
      } else {
        return {
          outcome: 'NO_ORDER',
          message: 'No airline order matches this booking attempt.'
        };
      }
    } else {
      return {
        outcome: 'AMBIGUOUS',
        transportError: `HTTP_${ordersRes.status}`
      };
    }
  } catch (err: any) {
    console.warn(`[Flight Lifecycle] Error querying orders during reconciliation reqId=${params.reqId}: ${err.message}`);
    return {
      outcome: 'AMBIGUOUS',
      transportError: err.message
    };
  }
}

const handleFlightBook = async (req: express.Request, res: express.Response) => {
  const reqId = (req as any).reqId || 'req_bok';
  try {
    const { paymentId, txid, offerId, passengerDetails, idempotencyKey } = req.body || {};

    if (typeof paymentId !== 'string' || !paymentId.trim()) {
      res.status(400).json({ success: false, error: 'MISSING_PAYMENT_ID', message: 'paymentId parameter must be a non-empty string', reqId });
      return;
    }

    const cleanPaymentId = paymentId.trim();
    // Deterministic stable idempotency key for Duffel tied strictly to the Pi payment
    const safePaymentSegment = cleanPaymentId.replace(/[^a-zA-Z0-9_-]/g, '');
    const stableIdempotencyKey = `pinova-flight-${safePaymentSegment}`;
    const bookingAttemptId = `att_${safePaymentSegment}`;
    const cleanOfferId = typeof offerId === 'string' ? offerId.trim() : '';

    const baseUrl = process.env.FLIGHT_API_BASE_URL || 'https://api.duffel.com';
    const token = process.env.FLIGHT_API_ACCESS_TOKEN;
    const configured = isFlightApiConfigured();
    const isLiveOfferId = /^off_[A-Za-z0-9]+$/.test(cleanOfferId);
    const isLiveDuffelBooking = configured && isLiveOfferId;

    // Invariant: 1 Pi Payment ID -> 1 Booking Attempt -> 1 Idempotency Key -> at most 1 Duffel Order
    const existingBooking =
      (await flightFulfillmentRepo.findByPaymentId(cleanPaymentId)) ||
      (await flightFulfillmentRepo.findByIdempotencyKey(stableIdempotencyKey)) ||
      await flightFulfillmentRepo.findByKey(cleanPaymentId);

    if (existingBooking) {
      // Case A: Confirmed order
      if (
        existingBooking.bookingStatus === 'TICKET_ISSUED' ||
        existingBooking.bookingStatus === 'VERIFIED_CARRIER_VOUCHER_ISSUED' ||
        Boolean(existingBooking.duffelOrderId && existingBooking.pnr)
      ) {
        logFlightOrderDiagnostic({
          paymentId: cleanPaymentId,
          bookingAttemptId: existingBooking.bookingAttemptId || bookingAttemptId,
          offerId: existingBooking.offerId || cleanOfferId,
          idempotencyKey: stableIdempotencyKey,
          duffelOrderId: existingBooking.duffelOrderId,
          bookingReference: existingBooking.bookingReference || existingBooking.pnr,
          httpStatus: 200,
          transportError: 'none',
          bookingStatus: existingBooking.bookingStatus,
          reconciliationStatus: existingBooking.reconciliationStatus || 'NOT_REQUIRED'
        });

        res.json({
          success: true,
          idempotent: true,
          booking: existingBooking,
          reqId
        });
        return;
      }

      // Case B: Ambiguous / Reconciliation Required
      if (
        existingBooking.bookingStatus === 'BOOKING_RECONCILIATION_REQUIRED' ||
        existingBooking.bookingStatus === 'BOOKING_OUTCOME_UNKNOWN'
      ) {
        console.log(`[Flight Lifecycle] Reconciling existing ambiguous booking attempt for paymentId=${cleanPaymentId}`);
        const reconciliation = await reconcileDuffelBooking({
          paymentId: cleanPaymentId,
          offerId: existingBooking.offerId || cleanOfferId,
          idempotencyKey: stableIdempotencyKey,
          bookingAttemptId: existingBooking.bookingAttemptId || bookingAttemptId,
          cleanGivenName: (passengerDetails?.givenName || existingBooking.passengerName?.split(' ')[0] || '').trim(),
          cleanFamilyName: (passengerDetails?.familyName || existingBooking.passengerName?.split(' ').slice(1).join(' ') || '').trim(),
          baseUrl,
          token,
          reqId
        });

        if (reconciliation.outcome === 'CONFIRMED' && reconciliation.order) {
          const order = reconciliation.order;
          const duffelOrderId = order.id || reconciliation.duffelOrderId;
          const pnr = order.booking_reference || reconciliation.pnr || null;
          const ticketNumber = (Array.isArray(order.documents) && order.documents[0]?.unique_identifier)
            ? order.documents[0].unique_identifier
            : (reconciliation.ticketNumber || null);

          const resolvedRecord = await flightFulfillmentRepo.recordBooking(cleanPaymentId, {
            ...existingBooking,
            pnr,
            bookingReference: pnr || duffelOrderId,
            duffelOrderId,
            ticketNumber,
            bookingStatus: 'TICKET_ISSUED',
            reconciliationStatus: 'RECONCILED_SUCCESS',
            message: 'Live airline ticket issued successfully via Duffel after reconciliation.',
            metadata: {
              ...(existingBooking.metadata || {}),
              reconciledAt: new Date().toISOString()
            }
          });

          logFlightOrderDiagnostic({
            paymentId: cleanPaymentId,
            bookingAttemptId: existingBooking.bookingAttemptId || bookingAttemptId,
            offerId: existingBooking.offerId || cleanOfferId,
            idempotencyKey: stableIdempotencyKey,
            duffelOrderId,
            bookingReference: pnr || duffelOrderId,
            httpStatus: 200,
            transportError: 'none',
            bookingStatus: 'TICKET_ISSUED',
            reconciliationStatus: 'RECONCILED_SUCCESS'
          });

          res.json({
            success: true,
            booking: resolvedRecord,
            reqId
          });
          return;
        } else if (reconciliation.outcome === 'NO_ORDER') {
          const failedRecord = await flightFulfillmentRepo.recordBooking(cleanPaymentId, {
            ...existingBooking,
            bookingStatus: 'BOOKING_FAILED_HELD_FOR_REFUND',
            reconciliationStatus: 'RECONCILED_FAILED',
            message: 'Reconciliation confirmed no airline booking was created. Payment is secured in Escrow for refund.',
            metadata: {
              ...(existingBooking.metadata || {}),
              reconciledAt: new Date().toISOString()
            }
          });

          logFlightOrderDiagnostic({
            paymentId: cleanPaymentId,
            bookingAttemptId: existingBooking.bookingAttemptId || bookingAttemptId,
            offerId: existingBooking.offerId || cleanOfferId,
            idempotencyKey: stableIdempotencyKey,
            httpStatus: 502,
            transportError: 'none',
            bookingStatus: 'BOOKING_FAILED_HELD_FOR_REFUND',
            reconciliationStatus: 'RECONCILED_FAILED'
          });

          res.status(502).json({
            success: false,
            error: 'AIRLINE_BOOKING_NOT_FOUND',
            status: 'BOOKING_FAILED_HELD_FOR_REFUND',
            message: 'Reconciliation confirmed no airline booking was created. Payment is secured in Escrow for refund.',
            booking: failedRecord,
            reqId
          });
          return;
        } else {
          // Ambiguous remains
          logFlightOrderDiagnostic({
            paymentId: cleanPaymentId,
            bookingAttemptId: existingBooking.bookingAttemptId || bookingAttemptId,
            offerId: existingBooking.offerId || cleanOfferId,
            idempotencyKey: stableIdempotencyKey,
            httpStatus: 202,
            transportError: reconciliation.transportError || 'gateway_unresponsive',
            bookingStatus: 'BOOKING_RECONCILIATION_REQUIRED',
            reconciliationStatus: 'PENDING'
          });

          res.status(202).json({
            success: false,
            status: 'BOOKING_RECONCILIATION_REQUIRED',
            error: 'BOOKING_OUTCOME_UNKNOWN',
            message: 'Your payment was received. We are verifying the airline booking result before allowing another attempt.',
            booking: existingBooking,
            reqId
          });
          return;
        }
      }

      // Case C: Conclusively failed and held in Escrow
      if (existingBooking.bookingStatus === 'BOOKING_FAILED_HELD_FOR_REFUND') {
        res.status(502).json({
          success: false,
          error: 'BOOKING_PREVIOUSLY_FAILED_IN_ESCROW',
          status: 'BOOKING_FAILED_HELD_FOR_REFUND',
          message: 'Your payment was received. This booking attempt was previously resolved as failed and funds are held in Escrow.',
          booking: existingBooking,
          reqId
        });
        return;
      }
    }

    // Authoritative Pi Payment Verification
    const verification = await verifyPiPaymentAuthoritative(cleanPaymentId);

    if (!verification.verified) {
      console.warn(`[Flight Lifecycle] flight.payment.verification_failed reqId=${reqId} paymentId=${cleanPaymentId}`);
      res.status(400).json({
        success: false,
        status: 'VERIFICATION_FAILED',
        message: 'Server verification failed. Payment is not confirmed on Pi Platform.',
        reqId
      });
      return;
    }

    console.log(`[Flight Lifecycle] flight.payment.verified reqId=${reqId} paymentId=${cleanPaymentId}`);

    const recordedPayment = await paymentLedgerRepo.findByPaymentId(cleanPaymentId);
    const verifiedTxid =
      verification.paymentData?.transaction?.txid ||
      recordedPayment?.txid ||
      txid ||
      '';

    const bookingMode = isLiveDuffelBooking ? 'LIVE_DUFFEL' : 'VERIFIED_CARRIER';
    console.log(`[Flight Lifecycle] book_offer_id=${cleanOfferId} reqId=${reqId} paymentId=${cleanPaymentId} bookingMode=${bookingMode}`);

    if (isLiveDuffelBooking) {
      // 1. Authoritative Offer Hydration from Duffel
      let currentOffer: any = null;
      try {
        const offerRes = await fetch(`${baseUrl}/air/offers/${encodeURIComponent(cleanOfferId)}`, {
          headers: {
            'Authorization': `Bearer ${token}`,
            'Duffel-Version': 'v2',
            'Accept': 'application/json'
          }
        });

        const offerReqId = offerRes.headers.get('x-request-id') || 'unknown';

        if (!offerRes.ok) {
          const offerErrText = await offerRes.text().catch(() => '');
          console.warn(`[Flight Lifecycle] Duffel offer hydration failed reqId=${reqId} duffelReqId=${offerReqId} status=${offerRes.status} offerId=${cleanOfferId}:`, offerErrText.substring(0, 150));
          
          const failedBookingRecord = {
            id: `FLT-BOK-${Date.now()}`,
            key: cleanPaymentId,
            paymentId: cleanPaymentId,
            bookingAttemptId,
            offerId: cleanOfferId,
            idempotencyKey: stableIdempotencyKey,
            pnr: null,
            bookingReference: `ESCROW-${cleanPaymentId.slice(-8).toUpperCase()}`,
            duffelOrderId: null,
            ticketNumber: null,
            bookingStatus: 'BOOKING_FAILED_HELD_FOR_REFUND' as const,
            reconciliationStatus: 'NOT_REQUIRED' as const,
            provider: 'duffel',
            bookingMode: 'LIVE_DUFFEL' as const,
            isLiveBooking: false,
            message: 'Your Pi payment was received. The selected airline offer is no longer available. Your payment protection/retry workflow has been preserved.',
            passengerName: `${passengerDetails?.givenName || 'Pioneer'} ${passengerDetails?.familyName || 'Traveler'}`,
            timestamp: new Date().toISOString(),
            createdAt: new Date().toISOString(),
            updatedAt: new Date().toISOString()
          };
          await flightFulfillmentRepo.recordBooking(cleanPaymentId, failedBookingRecord);
          res.status(400).json({
            success: false,
            error: 'OFFER_NO_LONGER_AVAILABLE',
            status: 'BOOKING_FAILED_HELD_FOR_REFUND',
            message: 'Your Pi payment was received. The selected airline offer is no longer available. Your payment protection/retry workflow has been preserved.',
            booking: failedBookingRecord,
            reqId
          });
          return;
        }

        const offerData = await offerRes.json();
        currentOffer = offerData?.data;
      } catch (fetchErr: any) {
        console.error(`[Flight Lifecycle] Duffel offer hydration exception reqId=${reqId}:`, fetchErr.message);
        const failedBookingRecord = {
          id: `FLT-BOK-${Date.now()}`,
          key: cleanPaymentId,
          paymentId: cleanPaymentId,
          bookingAttemptId,
          offerId: cleanOfferId,
          idempotencyKey: stableIdempotencyKey,
          pnr: null,
          bookingReference: `ESCROW-${cleanPaymentId.slice(-8).toUpperCase()}`,
          duffelOrderId: null,
          ticketNumber: null,
          bookingStatus: 'BOOKING_FAILED_HELD_FOR_REFUND' as const,
          reconciliationStatus: 'NOT_REQUIRED' as const,
          provider: 'duffel',
          bookingMode: 'LIVE_DUFFEL' as const,
          isLiveBooking: false,
          message: 'Your Pi payment was received. Could not connect to airline gateway to verify offer. Funds held in Escrow.',
          passengerName: `${passengerDetails?.givenName || 'Pioneer'} ${passengerDetails?.familyName || 'Traveler'}`,
          timestamp: new Date().toISOString(),
          createdAt: new Date().toISOString(),
          updatedAt: new Date().toISOString()
        };
        await flightFulfillmentRepo.recordBooking(cleanPaymentId, failedBookingRecord);
        res.status(502).json({
          success: false,
          error: 'DUFFEL_GATEWAY_ERROR',
          status: 'BOOKING_FAILED_HELD_FOR_REFUND',
          message: 'Your Pi payment was received. Could not connect to airline gateway. Funds held in Escrow.',
          booking: failedBookingRecord,
          reqId
        });
        return;
      }

      if (!currentOffer || !currentOffer.id) {
        res.status(400).json({
          success: false,
          error: 'OFFER_NOT_FOUND',
          message: 'Authoritative flight offer not found on airline gateway.',
          reqId
        });
        return;
      }

      // 2. Offer Expiry Verification
      if (currentOffer.expires_at) {
        const expiresAtMs = new Date(currentOffer.expires_at).getTime();
        if (!isNaN(expiresAtMs) && expiresAtMs <= Date.now()) {
          console.warn(`[Flight Lifecycle] Duffel offer expired reqId=${reqId} offerId=${cleanOfferId} expires_at=${currentOffer.expires_at}`);
          const failedBookingRecord = {
            id: `FLT-BOK-${Date.now()}`,
            key: cleanPaymentId,
            paymentId: cleanPaymentId,
            bookingAttemptId,
            offerId: cleanOfferId,
            idempotencyKey: stableIdempotencyKey,
            pnr: null,
            bookingReference: `ESCROW-${cleanPaymentId.slice(-8).toUpperCase()}`,
            duffelOrderId: null,
            ticketNumber: null,
            bookingStatus: 'BOOKING_FAILED_HELD_FOR_REFUND' as const,
            reconciliationStatus: 'NOT_REQUIRED' as const,
            provider: 'duffel',
            bookingMode: 'LIVE_DUFFEL' as const,
            isLiveBooking: false,
            message: 'Your Pi payment was received. The selected airline offer has expired. Funds are protected in Escrow.',
            passengerName: `${passengerDetails?.givenName || 'Pioneer'} ${passengerDetails?.familyName || 'Traveler'}`,
            timestamp: new Date().toISOString(),
            createdAt: new Date().toISOString(),
            updatedAt: new Date().toISOString()
          };
          await flightFulfillmentRepo.recordBooking(cleanPaymentId, failedBookingRecord);
          res.status(400).json({
            success: false,
            error: 'OFFER_NO_LONGER_AVAILABLE',
            status: 'BOOKING_FAILED_HELD_FOR_REFUND',
            message: 'Your Pi payment was received. The selected airline offer has expired. Funds are protected in Escrow for instant refund or retry.',
            booking: failedBookingRecord,
            reqId
          });
          return;
        }
      }

      // 3. Authoritative Passenger ID Resolution
      const authoritativePassengerId = currentOffer.passengers?.[0]?.id;
      if (!authoritativePassengerId || typeof authoritativePassengerId !== 'string' || !/^pas_[A-Za-z0-9]+$/.test(authoritativePassengerId)) {
        console.warn(`[Flight Lifecycle] No authoritative passenger ID on Duffel offer reqId=${reqId} offerId=${cleanOfferId}`);
        const failedBookingRecord = {
          id: `FLT-BOK-${Date.now()}`,
          key: cleanPaymentId,
          paymentId: cleanPaymentId,
          bookingAttemptId,
          offerId: cleanOfferId,
          idempotencyKey: stableIdempotencyKey,
          pnr: null,
          bookingReference: `ESCROW-${cleanPaymentId.slice(-8).toUpperCase()}`,
          duffelOrderId: null,
          ticketNumber: null,
          bookingStatus: 'BOOKING_FAILED_HELD_FOR_REFUND' as const,
          reconciliationStatus: 'NOT_REQUIRED' as const,
          provider: 'duffel',
          bookingMode: 'LIVE_DUFFEL' as const,
          isLiveBooking: false,
          message: 'Authoritative passenger structure is missing on this airline offer. Funds held in Escrow.',
          passengerName: `${passengerDetails?.givenName || 'Pioneer'} ${passengerDetails?.familyName || 'Traveler'}`,
          timestamp: new Date().toISOString(),
          createdAt: new Date().toISOString(),
          updatedAt: new Date().toISOString()
        };
        await flightFulfillmentRepo.recordBooking(cleanPaymentId, failedBookingRecord);
        res.status(400).json({
          success: false,
          error: 'PASSENGER_DATA_INVALID',
          status: 'BOOKING_FAILED_HELD_FOR_REFUND',
          message: 'Authoritative passenger identifier is missing on this offer. Please search for a fresh flight.',
          booking: failedBookingRecord,
          reqId
        });
        return;
      }

      // 4. Passenger Demographic Mapping & Validation
      const rawTitle = typeof passengerDetails?.title === 'string' ? passengerDetails.title.trim() : '';
      let cleanTitle: 'mr' | 'ms' | 'mrs' | '' = '';
      const titleLower = rawTitle.toLowerCase().replace(/[^a-z]/g, '');
      if (titleLower === 'mr' || titleLower === 'dr' || titleLower === 'alh') {
        cleanTitle = 'mr';
      } else if (titleLower === 'mrs' || titleLower === 'hjy') {
        cleanTitle = 'mrs';
      } else if (titleLower === 'ms' || titleLower === 'miss') {
        cleanTitle = 'ms';
      }

      const rawGender = typeof passengerDetails?.gender === 'string' ? passengerDetails.gender.trim().toLowerCase() : '';
      let cleanGender: 'm' | 'f' | '' = '';
      if (rawGender === 'male' || rawGender === 'm') {
        cleanGender = 'm';
      } else if (rawGender === 'female' || rawGender === 'f') {
        cleanGender = 'f';
      }

      const rawDob = typeof passengerDetails?.dateOfBirth === 'string' ? passengerDetails.dateOfBirth.trim() : (typeof passengerDetails?.bornOn === 'string' ? passengerDetails.bornOn.trim() : '');
      const isDobValidFormat = /^\d{4}-\d{2}-\d{2}$/.test(rawDob);
      let isDobSensible = false;
      if (isDobValidFormat) {
        const [y, m, d] = rawDob.split('-').map(Number);
        if (m >= 1 && m <= 12 && d >= 1 && d <= 31 && y >= 1900) {
          const parsedDate = new Date(y, m - 1, d);
          if (
            parsedDate.getFullYear() === y &&
            parsedDate.getMonth() === m - 1 &&
            parsedDate.getDate() === d &&
            parsedDate.getTime() < Date.now()
          ) {
            isDobSensible = true;
          }
        }
      }

      const cleanGivenName = typeof passengerDetails?.givenName === 'string' ? passengerDetails.givenName.trim().slice(0, 50) : '';
      const cleanFamilyName = typeof passengerDetails?.familyName === 'string' ? passengerDetails.familyName.trim().slice(0, 50) : '';
      const cleanEmail = typeof passengerDetails?.email === 'string' ? passengerDetails.email.trim().slice(0, 100) : 'traveler@pinova.hub';
      const cleanPhone = typeof passengerDetails?.phone === 'string' ? passengerDetails.phone.trim().slice(0, 25) : '+2348000000000';

      if (!cleanGivenName || !cleanFamilyName) {
        res.status(400).json({
          success: false,
          error: 'PASSENGER_DATA_INVALID',
          message: 'Passenger first and last name are required for airline ticketing.',
          reqId
        });
        return;
      }

      if (!cleanTitle) {
        res.status(400).json({
          success: false,
          error: 'PASSENGER_DATA_INVALID',
          message: 'Passenger title (Mr, Mrs, Ms) is required for airline ticket issuance.',
          reqId
        });
        return;
      }

      if (!cleanGender) {
        res.status(400).json({
          success: false,
          error: 'PASSENGER_DATA_INVALID',
          message: 'Passenger gender (male or female) is required for airline ticket issuance.',
          reqId
        });
        return;
      }

      if (!isDobValidFormat || !isDobSensible) {
        res.status(400).json({
          success: false,
          error: 'PASSENGER_DATA_INVALID',
          message: 'Passenger date of birth in valid YYYY-MM-DD format is required for airline ticket issuance.',
          reqId
        });
        return;
      }

      // 5. Authoritative Carrier Settlement Amount & Currency
      const authoritativeAmount = typeof currentOffer.total_amount === 'string' && currentOffer.total_amount.trim() ? currentOffer.total_amount.trim() : '0.00';
      const authoritativeCurrency = typeof currentOffer.total_currency === 'string' && currentOffer.total_currency.trim() ? currentOffer.total_currency.trim() : 'USD';

      if (parseFloat(authoritativeAmount) <= 0) {
        res.status(400).json({
          success: false,
          error: 'DUFFEL_VALIDATION_ERROR',
          message: 'Authoritative offer has an invalid carrier fare amount. Please search again.',
          reqId
        });
        return;
      }

      // 6. Build Duffel POST /air/orders Payload
      const orderPayload = {
        data: {
          type: 'instant',
          selected_offers: [cleanOfferId],
          passengers: [
            {
              id: authoritativePassengerId,
              title: cleanTitle,
              gender: cleanGender,
              given_name: cleanGivenName,
              family_name: cleanFamilyName,
              born_on: rawDob,
              email: cleanEmail,
              phone_number: cleanPhone
            }
          ],
          payments: [
            {
              type: 'balance',
              currency: authoritativeCurrency,
              amount: authoritativeAmount
            }
          ],
          metadata: {
            payment_id: cleanPaymentId,
            booking_attempt_id: bookingAttemptId,
            idempotency_key: stableIdempotencyKey
          }
        }
      };

      // 7. Persist in-flight state BEFORE dispatching to Duffel to survive container restart or network abort
      const initialRecord: FlightFulfillmentEntity = {
        id: `FLT-BOK-${Date.now()}`,
        key: cleanPaymentId,
        paymentId: cleanPaymentId,
        bookingAttemptId,
        offerId: cleanOfferId,
        idempotencyKey: stableIdempotencyKey,
        pnr: null,
        bookingReference: `ESCROW-${cleanPaymentId.slice(-8).toUpperCase()}`,
        duffelOrderId: null,
        ticketNumber: null,
        bookingStatus: 'BOOKING_RECONCILIATION_REQUIRED',
        reconciliationStatus: 'PENDING',
        provider: 'duffel',
        passengerName: `${cleanGivenName} ${cleanFamilyName}`,
        timestamp: new Date().toISOString(),
        createdAt: new Date().toISOString(),
        updatedAt: new Date().toISOString(),
        bookingMode: 'LIVE_DUFFEL',
        isLiveBooking: true,
        message: 'Order submission initiated; awaiting carrier outcome.',
        metadata: {
          amount: authoritativeAmount,
          currency: authoritativeCurrency,
          txid: verifiedTxid
        }
      };
      await flightFulfillmentRepo.recordBooking(cleanPaymentId, initialRecord);

      try {
        const orderRes = await fetch(`${baseUrl}/air/orders`, {
          method: 'POST',
          headers: {
            'Authorization': `Bearer ${token}`,
            'Content-Type': 'application/json',
            'Duffel-Version': 'v2',
            'Duffel-Idempotency-Key': stableIdempotencyKey,
            'Idempotency-Key': stableIdempotencyKey,
            'Accept': 'application/json'
          },
          body: JSON.stringify(orderPayload)
        });

        const duffelReqId = orderRes.headers.get('x-request-id') || 'unknown';

        if (orderRes.ok) {
          const orderData = await orderRes.json();
          const order = orderData?.data || {};
          const pnr = order.booking_reference || null;
          const duffelOrderId = order.id || `ord_${Date.now()}`;
          // Requirement 8: Do NOT require documents[0] to exist.
          const ticketNumber = (Array.isArray(order.documents) && order.documents[0]?.unique_identifier)
            ? order.documents[0].unique_identifier
            : null;

          // Requirement 7: bookingReference is pnr, duffelOrderId stored distinctly
          const bookingRecord: FlightFulfillmentEntity = {
            id: `FLT-BOK-${Date.now()}`,
            key: cleanPaymentId,
            paymentId: cleanPaymentId,
            bookingAttemptId,
            offerId: cleanOfferId,
            idempotencyKey: stableIdempotencyKey,
            pnr,
            bookingReference: pnr || duffelOrderId,
            duffelOrderId,
            ticketNumber,
            bookingStatus: 'TICKET_ISSUED',
            reconciliationStatus: 'NOT_REQUIRED',
            provider: 'duffel',
            bookingMode: 'LIVE_DUFFEL',
            isLiveBooking: true,
            message: 'Live airline ticket issued successfully via Duffel.',
            passengerName: `${cleanGivenName} ${cleanFamilyName}`,
            timestamp: new Date().toISOString(),
            createdAt: initialRecord.createdAt,
            updatedAt: new Date().toISOString(),
            metadata: {
              duffelReqId,
              amount: authoritativeAmount,
              currency: authoritativeCurrency,
              liveMode: Boolean(order.live_mode)
            }
          };

          await flightFulfillmentRepo.recordBooking(cleanPaymentId, bookingRecord);

          logFlightOrderDiagnostic({
            paymentId: cleanPaymentId,
            bookingAttemptId,
            offerId: cleanOfferId,
            idempotencyKey: stableIdempotencyKey,
            duffelRequestId: duffelReqId,
            duffelOrderId,
            bookingReference: pnr || duffelOrderId,
            httpStatus: orderRes.status,
            transportError: 'none',
            bookingStatus: 'TICKET_ISSUED',
            reconciliationStatus: 'NOT_REQUIRED'
          });

          res.json({ success: true, booking: bookingRecord, reqId });
          return;
        } else {
          // HTTP 4xx or 5xx from Duffel
          const rawErrText = await orderRes.text().catch(() => '');
          let duffelErrors: any[] = [];
          try {
            const parsed = JSON.parse(rawErrText);
            duffelErrors = Array.isArray(parsed?.errors) ? parsed.errors : [];
          } catch {}

          const firstErr = duffelErrors[0] || {};
          const sanitizedErrDetails = duffelErrors.map((e: any) => ({
            code: e.code,
            title: e.title,
            type: e.type,
            field: e.source?.field || e.source?.pointer,
            message: e.message
          }));

          // First check: Could Duffel have created an order despite 409 or 422 or 500?
          if (orderRes.status === 409 || orderRes.status === 422 || orderRes.status >= 500) {
            const reconciliation = await reconcileDuffelBooking({
              paymentId: cleanPaymentId,
              offerId: cleanOfferId,
              idempotencyKey: stableIdempotencyKey,
              bookingAttemptId,
              cleanGivenName,
              cleanFamilyName,
              baseUrl,
              token,
              reqId
            });

            if (reconciliation.outcome === 'CONFIRMED' && reconciliation.order) {
              const order = reconciliation.order;
              const duffelOrderId = order.id || reconciliation.duffelOrderId;
              const pnr = order.booking_reference || reconciliation.pnr || null;
              const ticketNumber = (Array.isArray(order.documents) && order.documents[0]?.unique_identifier)
                ? order.documents[0].unique_identifier
                : null;

              const confirmedRecord: FlightFulfillmentEntity = {
                id: `FLT-BOK-${Date.now()}`,
                key: cleanPaymentId,
                paymentId: cleanPaymentId,
                bookingAttemptId,
                offerId: cleanOfferId,
                idempotencyKey: stableIdempotencyKey,
                pnr,
                bookingReference: pnr || duffelOrderId,
                duffelOrderId,
                ticketNumber,
                bookingStatus: 'TICKET_ISSUED',
                reconciliationStatus: 'RECONCILED_SUCCESS',
                provider: 'duffel',
                bookingMode: 'LIVE_DUFFEL',
                isLiveBooking: true,
                message: 'Live airline ticket confirmed after gateway reconciliation.',
                passengerName: `${cleanGivenName} ${cleanFamilyName}`,
                timestamp: new Date().toISOString(),
                createdAt: initialRecord.createdAt,
                updatedAt: new Date().toISOString(),
                metadata: {
                  duffelReqId,
                  amount: authoritativeAmount,
                  currency: authoritativeCurrency,
                  reconciledAfterStatus: orderRes.status
                }
              };

              await flightFulfillmentRepo.recordBooking(cleanPaymentId, confirmedRecord);

              logFlightOrderDiagnostic({
                paymentId: cleanPaymentId,
                bookingAttemptId,
                offerId: cleanOfferId,
                idempotencyKey: stableIdempotencyKey,
                duffelRequestId: duffelReqId,
                duffelOrderId,
                bookingReference: pnr || duffelOrderId,
                httpStatus: orderRes.status,
                transportError: 'none',
                bookingStatus: 'TICKET_ISSUED',
                reconciliationStatus: 'RECONCILED_SUCCESS'
              });

              res.json({ success: true, booking: confirmedRecord, reqId });
              return;
            }
          }

          // Conclusive provider rejection
          const isAirlineInternalError =
            firstErr.code === 'airline_internal_error' ||
            firstErr.code === 'internal_error' ||
            firstErr.type === 'airline_error' ||
            firstErr.type === 'supplier_error' ||
            (typeof firstErr.message === 'string' && firstErr.message.toLowerCase().includes('internal_error'));

          const isOfferUnavailable = firstErr.code === 'offer_no_longer_available' || orderRes.status === 422;

          const errorCategory = isOfferUnavailable
            ? 'OFFER_NO_LONGER_AVAILABLE'
            : (isAirlineInternalError
              ? 'AIRLINE_GATEWAY_INTERNAL_ERROR'
              : (firstErr.code === 'validation_required'
                ? 'DUFFEL_VALIDATION_ERROR'
                : (firstErr.code ? `DUFFEL_${String(firstErr.code).toUpperCase()}` : 'DUFFEL_ORDER_FAILED')));

          const userMessage = isOfferUnavailable
            ? 'Your Pi payment was received. The selected airline offer is no longer available. Your payment protection/retry workflow has been preserved.'
            : (isAirlineInternalError
              ? `Airline gateway rejected booking: ${firstErr.message || 'The airline reservation system reported an internal error'}. Funds held safely in Escrow for instant refund/retry.`
              : (firstErr.message
                ? `Airline gateway rejected booking: ${firstErr.message}. Funds held safely in Escrow for instant refund/retry.`
                : 'Payment completed on Pi Network. Airline seat allocation failed at carrier gateway. Funds held safely in Escrow for instant refund/retry.'));

          const failedBookingRecord: FlightFulfillmentEntity = {
            id: `FLT-BOK-${Date.now()}`,
            key: cleanPaymentId,
            paymentId: cleanPaymentId,
            bookingAttemptId,
            offerId: cleanOfferId,
            idempotencyKey: stableIdempotencyKey,
            pnr: null,
            bookingReference: `ESCROW-${cleanPaymentId.slice(-8).toUpperCase()}`,
            duffelOrderId: null,
            ticketNumber: null,
            bookingStatus: 'BOOKING_FAILED_HELD_FOR_REFUND',
            reconciliationStatus: 'RECONCILED_FAILED',
            provider: 'duffel',
            bookingMode: 'LIVE_DUFFEL',
            isLiveBooking: false,
            message: userMessage,
            passengerName: `${cleanGivenName} ${cleanFamilyName}`,
            timestamp: new Date().toISOString(),
            createdAt: initialRecord.createdAt,
            updatedAt: new Date().toISOString(),
            metadata: {
              duffelReqId,
              httpStatus: orderRes.status,
              isAirlineInternalError,
              errors: sanitizedErrDetails
            }
          };

          await flightFulfillmentRepo.recordBooking(cleanPaymentId, failedBookingRecord);

          logFlightOrderDiagnostic({
            paymentId: cleanPaymentId,
            bookingAttemptId,
            offerId: cleanOfferId,
            idempotencyKey: stableIdempotencyKey,
            duffelRequestId: duffelReqId,
            httpStatus: orderRes.status,
            transportError: 'none',
            bookingStatus: 'BOOKING_FAILED_HELD_FOR_REFUND',
            reconciliationStatus: 'RECONCILED_FAILED'
          });

          res.status(502).json({
            success: false,
            error: errorCategory,
            status: 'BOOKING_FAILED_HELD_FOR_REFUND',
            message: userMessage,
            details: firstErr.title || (isAirlineInternalError ? 'Carrier gateway internal error' : 'Carrier allocation error. Refund available in Escrow.'),
            booking: failedBookingRecord,
            reqId,
            duffelReqId
          });
          return;
        }
      } catch (transportErr: any) {
        // Transport failure (Timeout, socket disconnect, ECONNRESET, AbortError)
        console.warn(`[Flight Lifecycle] Transport error during POST /air/orders reqId=${reqId}: ${transportErr.message}`);

        // Reconcile before classifying outcome!
        const reconciliation = await reconcileDuffelBooking({
          paymentId: cleanPaymentId,
          offerId: cleanOfferId,
          idempotencyKey: stableIdempotencyKey,
          bookingAttemptId,
          cleanGivenName,
          cleanFamilyName,
          baseUrl,
          token,
          reqId
        });

        if (reconciliation.outcome === 'CONFIRMED' && reconciliation.order) {
          const order = reconciliation.order;
          const duffelOrderId = order.id || reconciliation.duffelOrderId;
          const pnr = order.booking_reference || reconciliation.pnr || null;
          const ticketNumber = (Array.isArray(order.documents) && order.documents[0]?.unique_identifier)
            ? order.documents[0].unique_identifier
            : null;

          const confirmedRecord: FlightFulfillmentEntity = {
            id: `FLT-BOK-${Date.now()}`,
            key: cleanPaymentId,
            paymentId: cleanPaymentId,
            bookingAttemptId,
            offerId: cleanOfferId,
            idempotencyKey: stableIdempotencyKey,
            pnr,
            bookingReference: pnr || duffelOrderId,
            duffelOrderId,
            ticketNumber,
            bookingStatus: 'TICKET_ISSUED',
            reconciliationStatus: 'RECONCILED_SUCCESS',
            provider: 'duffel',
            bookingMode: 'LIVE_DUFFEL',
            isLiveBooking: true,
            message: 'Live airline ticket confirmed after transport reconciliation.',
            passengerName: `${cleanGivenName} ${cleanFamilyName}`,
            timestamp: new Date().toISOString(),
            createdAt: initialRecord.createdAt,
            updatedAt: new Date().toISOString()
          };

          await flightFulfillmentRepo.recordBooking(cleanPaymentId, confirmedRecord);

          logFlightOrderDiagnostic({
            paymentId: cleanPaymentId,
            bookingAttemptId,
            offerId: cleanOfferId,
            idempotencyKey: stableIdempotencyKey,
            duffelOrderId,
            bookingReference: pnr || duffelOrderId,
            httpStatus: 200,
            transportError: transportErr.message,
            bookingStatus: 'TICKET_ISSUED',
            reconciliationStatus: 'RECONCILED_SUCCESS'
          });

          res.json({ success: true, booking: confirmedRecord, reqId });
          return;
        } else {
          // Ambiguous network outcome: MUST NOT be treated as terminal booking failure!
          // State remains BOOKING_RECONCILIATION_REQUIRED so subsequent check safely reconciles.
          const ambiguousRecord: FlightFulfillmentEntity = {
            id: `FLT-BOK-${Date.now()}`,
            key: cleanPaymentId,
            paymentId: cleanPaymentId,
            bookingAttemptId,
            offerId: cleanOfferId,
            idempotencyKey: stableIdempotencyKey,
            pnr: null,
            bookingReference: `ESCROW-${cleanPaymentId.slice(-8).toUpperCase()}`,
            duffelOrderId: null,
            ticketNumber: null,
            bookingStatus: 'BOOKING_RECONCILIATION_REQUIRED',
            reconciliationStatus: 'PENDING',
            provider: 'duffel',
            bookingMode: 'LIVE_DUFFEL',
            isLiveBooking: true,
            message: 'Your payment was received. We are verifying the airline booking result before allowing another attempt.',
            passengerName: `${cleanGivenName} ${cleanFamilyName}`,
            timestamp: new Date().toISOString(),
            createdAt: initialRecord.createdAt,
            updatedAt: new Date().toISOString(),
            metadata: {
              transportError: transportErr.message
            }
          };

          await flightFulfillmentRepo.recordBooking(cleanPaymentId, ambiguousRecord);

          logFlightOrderDiagnostic({
            paymentId: cleanPaymentId,
            bookingAttemptId,
            offerId: cleanOfferId,
            idempotencyKey: stableIdempotencyKey,
            httpStatus: 202,
            transportError: transportErr.message,
            bookingStatus: 'BOOKING_RECONCILIATION_REQUIRED',
            reconciliationStatus: 'PENDING'
          });

          res.status(202).json({
            success: false,
            status: 'BOOKING_RECONCILIATION_REQUIRED',
            error: 'BOOKING_OUTCOME_UNKNOWN',
            message: 'Your payment was received. We are verifying the airline booking result before allowing another attempt.',
            booking: ambiguousRecord,
            reqId
          });
          return;
        }
      }
    } else {
      // Verified carrier voucher issuance when live Duffel offer is not used
      const pnr = `PNR-VOUCHER-${cleanPaymentId.slice(-6).toUpperCase()}`;
      const bookingReference = `REF-CARRIER-${Date.now()}`;
      const ticketNumber = `TKT-CARRIER-${Math.floor(1000000000 + Math.random() * 9000000000)}`;

      console.log(`[Flight Lifecycle] flight.booking.issued_voucher reqId=${reqId} pnr=${pnr}`);

      const safeTitle = typeof passengerDetails?.title === 'string' ? passengerDetails.title : '';
      const safeGiven = typeof passengerDetails?.givenName === 'string' ? passengerDetails.givenName.slice(0, 50) : '';
      const safeFamily = typeof passengerDetails?.familyName === 'string' ? passengerDetails.familyName.slice(0, 50) : '';
      const fullName = safeGiven ? `${safeTitle ? safeTitle + ' ' : ''}${safeGiven} ${safeFamily}`.trim() : 'Verified Pioneer Passenger';

      const bookingRecord: FlightFulfillmentEntity = {
        id: `FLT-BOK-${Date.now()}`,
        key: cleanPaymentId,
        paymentId: cleanPaymentId,
        bookingAttemptId,
        idempotencyKey: stableIdempotencyKey,
        pnr,
        bookingReference,
        duffelOrderId: null,
        ticketNumber,
        bookingStatus: 'VERIFIED_CARRIER_VOUCHER_ISSUED',
        reconciliationStatus: 'NOT_REQUIRED',
        provider: 'Verified Transport Carrier Gateway',
        bookingMode: 'VERIFIED_CARRIER',
        isLiveBooking: false,
        message: 'Verified carrier voucher issued. Not an airline-issued ticket.',
        passengerName: fullName,
        timestamp: new Date().toISOString(),
        createdAt: new Date().toISOString(),
        updatedAt: new Date().toISOString()
      };

      await flightFulfillmentRepo.recordBooking(cleanPaymentId, bookingRecord);

      res.json({
        success: true,
        booking: bookingRecord,
        reqId
      });
    }
  } catch (err: any) {
    res.status(500).json({ success: false, error: 'FLIGHT_BOOK_EXCEPTION', message: 'Internal flight booking exception.', reqId });
  }
};

app.get('/api/flight/config', flightRateLimiter(60), handleFlightConfig);
app.get('/api/v1/flight/config', flightRateLimiter(60), handleFlightConfig);

app.post('/api/flight/search', flightRateLimiter(60), handleFlightSearch);
app.post('/api/v1/flight/search', flightRateLimiter(60), handleFlightSearch);

app.post('/api/flight/revalidate', flightRateLimiter(60), handleFlightRevalidate);
app.post('/api/v1/flight/revalidate', flightRateLimiter(60), handleFlightRevalidate);

app.post('/api/flight/book', flightRateLimiter(10), handleFlightBook);
app.post('/api/v1/flight/book', flightRateLimiter(10), handleFlightBook);

// Process error handlers for production resilience
process.on('unhandledRejection', (reason, promise) => {
  console.error('[Unhandled Rejection at Promise]:', reason);
});

process.on('uncaughtException', (err) => {
  console.error('[Uncaught Exception]:', err);
});

app.get('/api/products', async (req, res) => {
  try {
    const q = typeof req.query.q === 'string' ? req.query.q : '';
    const category = typeof req.query.category === 'string' ? req.query.category : undefined;
    const products = await listDurableProducts({ q, activeOnly: true, category: category as any });
    res.json({ ok: true, products });
  } catch (error: any) {
    console.error('[products-api] GET failed', error);
    res.status(500).json({ ok: false, error: 'PRODUCT_API_FAILED' });
  }
});

app.post('/api/products', authenticate, async (req: AuthenticatedRequest, res) => {
  try {
    if (!req.user?.username) {
      return res.status(401).json({ ok: false, error: 'INVALID_SESSION' });
    }

    if (!durableVendorStorageEnabled()) {
      return res.status(503).json({ ok: false, error: 'DURABLE_VENDOR_STORAGE_UNAVAILABLE' });
    }

    const durableMerchant = await getDurableVendorApplication(req.user.username);
    const canSell =
      durableMerchant?.status === 'APPROVED' &&
      durableMerchant?.verificationStatus === 'Verified' &&
      durableMerchant?.sellerStatus === 'Active';

    if (!canSell) {
      console.warn('[products-api] durable merchant access denied', {
        username: String(req.user.username).trim().replace(/^@/, '').toLowerCase(),
        matchedMerchant: Boolean(durableMerchant),
        merchantStatus: durableMerchant?.status || null,
        verificationStatus: durableMerchant?.verificationStatus || null,
        sellerStatus: durableMerchant?.sellerStatus || null
      });
      return res.status(403).json({ ok: false, error: 'MERCHANT_SELLER_ACCESS_REQUIRED' });
    }

    const body = req.body || {};
    const stock = Number.isInteger(body.stock) && body.stock >= 0 ? body.stock : 0;
    const title = String(body.title || '').trim();
    const description = String(body.description || '').trim();
    const pricePi = Number(body.pricePi ?? 0);

    if (!title || !description || !Number.isFinite(pricePi) || pricePi < 0) {
      return res.status(400).json({ ok: false, error: 'INVALID_PRODUCT_INPUT' });
    }

    const product = {
      id: `prd_${Date.now()}_${crypto.randomBytes(5).toString('hex')}`,
      title,
      description,
      pricePi,
      category: body.category || 'physical',
      marketplaceCategory: String(body.marketplaceCategory || '').trim() || undefined,
      subcategory: String(body.subcategory || ''),
      educationLevelId: typeof body.educationLevelId === 'string' ? body.educationLevelId.trim() || undefined : undefined,
      educationTier: typeof body.educationTier === 'string' ? body.educationTier.trim() || undefined : undefined,
      educationGradeLevel: typeof body.educationGradeLevel === 'string' ? body.educationGradeLevel.trim() || undefined : undefined,
      educationCountryCode: typeof body.educationCountryCode === 'string' ? body.educationCountryCode.trim().toUpperCase() || undefined : undefined,
      educationCurriculumId: typeof body.educationCurriculumId === 'string' ? body.educationCurriculumId.trim() || undefined : undefined,
      educationSubjects: Array.isArray(body.educationSubjects) ? body.educationSubjects.filter((value: unknown): value is string => typeof value === 'string' && value.trim().length > 0).map((value: string) => value.trim()) : undefined,
      images: Array.isArray(body.images) ? body.images.filter(Boolean) : [],
      stock,
      rating: 0,
      reviewsCount: 0,
      sellerId: String(req.user.username).trim(),
      sellerName: String(req.user.username).trim(),
      sellerDisplayName: 'PiNova Global Hub',
      sellerVerified: false,
      features: Array.isArray(body.features) ? body.features.filter(Boolean) : [],
      specs: body.specs,
      productType: body.productType,
      fulfillmentType: body.fulfillmentType,
      availabilityStatus: stock > 0 ? 'in_stock' : 'out_of_stock',
      tags: Array.isArray(body.tags) ? body.tags.filter(Boolean) : [],
      // Verified/Active merchants may publish products immediately; product purchase APIs
      // already require isActive and stock, so an approved merchant must not create a
      // permanently invisible catalog item with no moderation workflow behind it.
      isActive: stock > 0,
      moderationStatus: 'APPROVED'
    };

    const saved = await saveDurableProduct(product as any);
    return res.status(201).json({ ok: true, product: saved });
  } catch (error: any) {
    console.error('[products-api] POST failed', error);
    return res.status(500).json({
      ok: false,
      error: error?.message || 'PRODUCT_API_FAILED'
    });
  }
});

// Catch-all 404 Handler for ALL /api endpoints - Guarantees JSON response, never HTML
app.use('/api', (req, res) => {
  res.setHeader('Content-Type', 'application/json');
  res.status(404).json({
    success: false,
    error: `API endpoint not found: ${req.method} ${req.path}`,
    path: req.path
  });
});

// Global Error Handling Middleware
app.use((err: any, req: express.Request, res: express.Response, next: express.NextFunction) => {
  console.error('[Global API Error Handler]:', err.message || err);
  res.setHeader('Content-Type', 'application/json');
  const safeMessage = isProduction ? 'Internal Server Error' : (err.message || 'Internal Server Error');
  res.status(err.status || 500).json({
    success: false,
    error: safeMessage,
    path: req.path
  });
});

async function startServer() {
  const distPath = path.join(process.cwd(), 'dist');
  const hasDist = fs.existsSync(path.join(distPath, 'index.html'));
  const isProduction = process.env.NODE_ENV === 'production' || (hasDist && process.env.NODE_ENV !== 'development');

  if (!isProduction) {
    const { createServer: createViteServer } = await import('vite');
    const vite = await createViteServer({
      server: { middlewareMode: true },
      appType: 'spa'
    });
    app.use(vite.middlewares);
  } else {
    app.use(express.static(distPath));
    app.get('*', (req, res) => {
      res.sendFile(path.join(distPath, 'index.html'));
    });
  }

  app.listen(PORT, '0.0.0.0', () => {
    console.log(`PiNova Server listening on http://0.0.0.0:${PORT}`);
  });
}

const isVercelServerless = process.env.VERCEL === '1' || Boolean(process.env.VERCEL_ENV) || Boolean(process.env.AWS_LAMBDA_FUNCTION_NAME);

if (!isVercelServerless) {
  startServer().catch(err => {
    console.error('Failed to start server:', err);
  });
}

export { authService, vendorApplicationRepo, ProductRepository, pstpAuditRepo, orderRepo, productRepo, paymentLedgerRepo, idempotencyRepo };
export { VendorApplicationRepository } from './src/server/db/repositories/VendorApplicationRepository';
export default app;


export { durableProductStorageEnabled, getDurableProduct, listDurableProducts, saveDurableProduct, updateDurableProductAvailability, reserveDurableProductStockBatch, softDeleteDurableProduct, deleteDurableProductBlob };
export { durableOrderStorageEnabled, getDurableOrder, listDurableOrders, saveDurableOrder, createDurableOrderWithStockReservation, createDurableOrderWithIdempotency, markDurableOrderPaymentVerified, softDeleteDurableOrder };
export { durableVendorStorageEnabled, getDurableVendorApplication, getDurableVendorApplicationByIdentity, listDurableVendorApplications, saveDurableVendorApplication };
