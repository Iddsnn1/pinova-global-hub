import { createRequire } from 'module';
import path from 'path';

type ServerModule = {
  authenticateVendorRequest: (req: any) => Promise<any>;
  getDurableVendorApplication: (username: string) => Promise<any>;
  saveDurableVendorApplication: (application: any) => Promise<any>;
  durableVendorStorageEnabled: () => boolean;
  verifyVendorDocumentReference: (reference: string, username: string) => Promise<boolean>;
  pstpAuditRepo: { appendLog: (entry: any) => Promise<any> | any };
};

let serverModule: ServerModule | null = null;

function getServerModule(): ServerModule {
  if (serverModule) return serverModule;
  const runtimeRequire = createRequire(path.resolve(process.cwd(), 'api/vendor/apply-durable.js'));
  const mod = runtimeRequire('../../dist/server.cjs');
  // Keep named exports when the CommonJS bundle exposes durable services alongside
  // its default Express app. Selecting mod.default unconditionally drops them.
  serverModule = (mod && (
    typeof mod.durableVendorStorageEnabled === 'function' ||
    typeof mod.authenticateVendorRequest === 'function'
  ) ? mod : mod?.default) as ServerModule;
  return serverModule;
}

const authenticateRequest = (req: any) => getServerModule().authenticateVendorRequest(req);
const getDurableVendorApplication = (username: string) => getServerModule().getDurableVendorApplication(username);
const saveDurableVendorApplication = (application: any) => getServerModule().saveDurableVendorApplication(application);
const durableVendorStorageEnabled = () => getServerModule().durableVendorStorageEnabled();
const verifyVendorDocumentReference = (reference: string, username: string) => getServerModule().verifyVendorDocumentReference(reference, username);
const pstpAuditRepo = {
  appendLog: (entry: any) => getServerModule().pstpAuditRepo.appendLog(entry)
};

export default async function handler(req: any, res: any) {
  if (req.method !== 'POST') return res.status(405).json({ success: false, error: 'METHOD_NOT_ALLOWED' });
  if (!durableVendorStorageEnabled()) return res.status(503).json({ success: false, error: 'DURABLE_VENDOR_STORAGE_UNAVAILABLE', message: 'Merchant storage is not configured.' });

  try {
    const user = await authenticateRequest(req);
    if (!user?.username || user.isMachineKey) return res.status(401).json({ success: false, error: 'PIONEER_SESSION_REQUIRED', message: 'An authenticated Pioneer user session is required.' });

    const body = req.body || {};
    const effectiveUsername = String(user.username).trim();
    if (body.pioneerUsername && String(body.pioneerUsername).trim().toLowerCase() !== effectiveUsername.toLowerCase()) {
      return res.status(403).json({ success: false, error: 'VENDOR_IDENTITY_MISMATCH' });
    }

    const storeName = String(body.storeName || '').trim();
    const contactEmail = String(body.contactEmail || '').trim();
    const country = String(body.country || '').trim();
    const categoriesToSell = Array.isArray(body.categoriesToSell)
      ? body.categoriesToSell.map((value: any) => String(value || '').trim()).filter(Boolean)
      : [];
    // Keep the legacy marketplace modal compatible: its vendor flow represents
    // marketplace goods and historically defaulted to the physical category.
    if (!categoriesToSell.length) categoriesToSell.push('physical');
    const policies = body.policies && typeof body.policies === 'object' ? body.policies : {};
    const returnRefundPolicy = String(policies.returnRefundPolicy || body.returnPolicy || '').trim();
    const deliveryShippingPolicy = String(policies.deliveryShippingPolicy || body.deliveryTerms || '').trim();
    const pstpAgreementAccepted = body.pstpAgreementAccepted === true || body.agreedTerms === true;
    const emailValid = /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(contactEmail);

    const missingFields: string[] = [];
    if (!storeName) missingFields.push('storeName');
    if (!contactEmail) missingFields.push('contactEmail');
    else if (!emailValid) missingFields.push('contactEmailValid');
    if (!country) missingFields.push('country');
    if (!categoriesToSell.length) missingFields.push('category');
    if (!returnRefundPolicy) missingFields.push('returnRefundPolicy');
    if (!deliveryShippingPolicy) missingFields.push('deliveryShippingPolicy');
    if (!pstpAgreementAccepted) missingFields.push('pstpAgreementAccepted');

    if (missingFields.length) {
      return res.status(400).json({
        success: false,
        error: 'REQUIRED_MERCHANT_PROFILE_FIELDS',
        message: 'Store name, contact email, country, category, return/shipping policies, and PSTP agreement are required.',
        missingFields
      });
    }

    const submittedDocuments = Array.isArray(body.documents)
      ? body.documents
      : Array.isArray(body.requiredDocuments)
      ? body.requiredDocuments
      : [];
    const documents = submittedDocuments.map((document: any) => ({
      ...document,
      fileUrl: String(document?.fileUrl || document?.url || '').trim()
    }));
    if (!documents.length) return res.status(400).json({ success: false, error: 'VERIFICATION_DOCUMENT_REQUIRED', message: 'A securely uploaded verification document is required.' });
    const invalidDocumentReference = documents.some((d: any) => !/^private:\/\/vendor-documents\/[a-f0-9]{32}$/i.test(d.fileUrl));
    if (invalidDocumentReference) {
      return res.status(400).json({ success: false, error: 'VERIFICATION_DOCUMENT_REQUIRED', message: 'A valid private KYC document reference is required. Public URLs and external references are prohibited.' });
    }
    const verifiedDocuments = await Promise.all(
      documents.map((d: any) => verifyVendorDocumentReference(String(d.fileUrl).trim(), effectiveUsername))
    );
    if (verifiedDocuments.some((valid: boolean) => !valid)) {
      return res.status(400).json({ success: false, error: 'VERIFICATION_DOCUMENT_NOT_VERIFIED', message: 'Each KYC document must exist in encrypted storage and belong to the authenticated Pioneer.' });
    }

    const existing = await getDurableVendorApplication(effectiveUsername);
    // Submission is NEVER an approval action. Every new application or resubmission
    // must enter the server-authoritative Merchant Compliance Queue. Only the
    // privileged compliance review endpoint may transition a merchant to APPROVED.
    const status = 'PENDING_REVIEW';
    const now = new Date().toISOString();
    const application = {
      ...(existing || {}),
      ...body,
      storeName,
      contactEmail,
      country,
      categoriesToSell,
      documents,
      policies: { ...policies, returnRefundPolicy, deliveryShippingPolicy },
      pstpAgreementAccepted,
      id: existing?.id || `VAPP-${String(body.countryCode || 'GL').slice(0, 2).toUpperCase()}-${Date.now().toString().slice(-8)}`,
      pioneerUsername: effectiveUsername,
      // Persist the verified Pi UID, not the per-instance internal user record ID.
      // Never accept a client-supplied UID as the merchant identity.
      pioneerUid: user.piUid || user.id,
      status,
      verificationStatus: 'Pending Verification',
      sellerStatus: 'Probation',
      createdAt: existing?.createdAt || now,
      updatedAt: now
    };

    const saved = await saveDurableVendorApplication(application);
    await pstpAuditRepo.appendLog({
      orderId: saved.id,
      actor: effectiveUsername,
      actorRole: 'seller',
      action: 'VENDOR_APPLICATION_SUBMITTED',
      details: `Vendor application submitted for store "${saved.storeName || ''}".`,
      ipAddress: req.ip || '127.0.0.1',
      deviceInfo: req.headers?.['user-agent'] || 'Pi Browser'
    });

    return res.status(200).json({ success: true, message: 'Vendor application submitted for compliance review.', application: saved });
  } catch (error: any) {
    console.error('[durable-vendor-apply]', error);
    return res.status(500).json({ success: false, error: 'VENDOR_APPLY_EXCEPTION', message: error?.message || 'Vendor application failed.' });
  }
}
