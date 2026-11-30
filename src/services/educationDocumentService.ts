import { AdmissionDocument } from '../types/education';
import {
  ensureServerSessionFromExistingPiAuth,
  vendorAuthenticatedFetch
} from '../lib/vendorAuthBridge';


export const educationDocumentService = {
  async list(applicationId?: string): Promise<AdmissionDocument[]> {
    const query = applicationId ? `?applicationId=${encodeURIComponent(applicationId)}` : '';
    const sessionToken = await ensureServerSessionFromExistingPiAuth();
    if (!sessionToken) {
      throw new Error('PI_AUTHENTICATION_REQUIRED: Connect with Pi before loading private academic documents.');
    }
    const res = await vendorAuthenticatedFetch(
      `/api/education/admissions/documents${query}`,
      { credentials: 'same-origin' }
    );
    const data = await res.json().catch(() => ({}));
    if (!res.ok) throw new Error(data.message || data.error || 'Academic document listing is unavailable');
    return Array.isArray(data.documents) ? data.documents : [];
  },

  async download(documentId: string): Promise<Blob> {
    const res = await vendorAuthenticatedFetch(`/api/education/admissions/documents/${encodeURIComponent(documentId)}/download`, { credentials: 'same-origin' });
    if (!res.ok) throw new Error('Academic document download failed');
    return res.blob();
  },

  async upload(input: {
    file: File;
    documentType: AdmissionDocument['type'];
    applicationId?: string;
  }): Promise<AdmissionDocument> {
    const res = await vendorAuthenticatedFetch('/api/education/admissions/documents/upload', {
      method: 'POST',
      headers: {
        'Content-Type': input.file.type,
        'X-Document-Type': input.documentType,
        'X-File-Name': input.file.name,
        ...(input.applicationId ? { 'X-Application-Id': input.applicationId } : {})
      },
      credentials: 'same-origin',
      body: input.file
    });
    const data = await res.json().catch(() => ({}));
    if (!res.ok) throw new Error(data.message || 'Academic document upload failed');
    return data.document;
  }
};
