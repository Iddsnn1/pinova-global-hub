import { StorageEngine } from '../StorageEngine';
import { PstpDisputeEntity, DisputeComment, DisputeAdminResolution, DisputeEvidenceFile } from '../types';

export class PstpDisputeRepository {
  private engine: StorageEngine<PstpDisputeEntity>;

  constructor() {
    this.engine = new StorageEngine<PstpDisputeEntity>('pstp_disputes', 'id', []);
  }

  public createDispute(disputeData: Omit<PstpDisputeEntity, 'id' | 'createdAt' | 'updatedAt' | 'evidenceFiles' | 'comments'> & { id?: string; evidenceFiles?: (DisputeEvidenceFile | string)[]; comments?: DisputeComment[] }): PstpDisputeEntity {
    const now = new Date().toISOString();
    const dispute: PstpDisputeEntity = {
      id: disputeData.id || `DSP-UUID-${Date.now()}`,
      orderId: disputeData.orderId,
      buyerUsername: disputeData.buyerUsername,
      sellerUsername: disputeData.sellerUsername,
      reason: disputeData.reason,
      description: disputeData.description,
      amountPi: Number(disputeData.amountPi) || 0,
      status: disputeData.status || 'open',
      evidenceFiles: (disputeData.evidenceFiles || []).map((file: any, idx: number) => {
        if (typeof file === 'string') {
          return {
            id: `ev-${Date.now()}-${idx}`,
            fileName: file.split('/').pop() || file,
            fileUrl: file,
            fileType: 'application/octet-stream',
            uploadedBy: disputeData.buyerUsername || 'buyer',
            uploadedAt: now
          };
        }
        return file as DisputeEvidenceFile;
      }),
      comments: disputeData.comments || [],
      createdAt: now,
      updatedAt: now
    };

    this.engine.unshift(dispute);
    return dispute;
  }

  public addComment(disputeId: string, comment: Omit<DisputeComment, 'id' | 'timestamp'> & { id?: string; timestamp?: string }): PstpDisputeEntity | null {
    const dispute = this.engine.get(disputeId);
    if (!dispute) return null;

    const newComment: DisputeComment = {
      id: comment.id || `CMT-${Date.now()}`,
      sender: comment.sender,
      role: comment.role,
      text: comment.text,
      timestamp: comment.timestamp || new Date().toISOString()
    };

    dispute.comments.push(newComment);
    dispute.updatedAt = new Date().toISOString();
    if (comment.role === 'seller' && dispute.status === 'open') {
      dispute.status = 'seller_responded';
    }

    this.engine.set(disputeId, dispute);
    return dispute;
  }

  public resolveDispute(disputeId: string, resolution: DisputeAdminResolution): PstpDisputeEntity | null {
    const dispute = this.engine.get(disputeId);
    if (!dispute) return null;
    if (['refund_approved_pending', 'resolved_refunded', 'resolved_rejected', 'closed'].includes(dispute.status)) return null;

    const allowedDecisions = ['full_refund', 'partial_refund', 'release_seller', 'dismiss'];
    if (!allowedDecisions.includes(resolution.decision)) return null;
    if (!Number.isFinite(dispute.amountPi) || dispute.amountPi <= 0) return null;
    if (!Number.isFinite(resolution.refundAmountPi) || resolution.refundAmountPi < 0 || resolution.refundAmountPi > dispute.amountPi) return null;
    if (resolution.decision === 'full_refund' && resolution.refundAmountPi !== dispute.amountPi) return null;
    if (resolution.decision === 'partial_refund' && (resolution.refundAmountPi <= 0 || resolution.refundAmountPi >= dispute.amountPi)) return null;
    if (!['full_refund', 'partial_refund'].includes(resolution.decision) && resolution.refundAmountPi !== 0) return null;

    dispute.adminResolution = resolution;
    dispute.status = ['full_refund', 'partial_refund'].includes(resolution.decision) ? 'refund_approved_pending' : 'resolved_rejected';
    dispute.updatedAt = new Date().toISOString();

    this.engine.set(disputeId, dispute);
    return dispute;
  }

  public findById(id: string): PstpDisputeEntity | null {
    return this.engine.get(id);
  }

  public findByOrderId(orderId: string): PstpDisputeEntity[] {
    return this.engine.filter((d) => d.orderId === orderId);
  }

  public getAll(): PstpDisputeEntity[] {
    return this.engine.getAll();
  }

  public count(): number {
    return this.engine.count();
  }
}
