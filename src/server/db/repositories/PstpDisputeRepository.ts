import { randomUUID } from 'crypto';
import { getNeonSql, neonDatabaseEnabled } from '../NeonDatabase';
import { PstpDisputeEntity, DisputeComment, DisputeAdminResolution, DisputeEvidenceFile } from '../types';

type SqlProvider = () => any;
type EnabledProvider = () => boolean;
type CreateDisputeInput = Omit<PstpDisputeEntity, 'id' | 'createdAt' | 'updatedAt' | 'evidenceFiles' | 'comments'> & {
  id?: string;
  evidenceFiles?: (DisputeEvidenceFile | string)[];
  comments?: DisputeComment[];
};

function parseJson<T>(value: unknown, fallback: T): T {
  if (typeof value === 'string') {
    try { return JSON.parse(value) as T; } catch { return fallback; }
  }
  return value && typeof value === 'object' ? value as T : fallback;
}

function mapDisputeRow(row: any): PstpDisputeEntity {
  return {
    id: String(row.id),
    orderId: String(row.order_id),
    buyerUsername: String(row.buyer_username),
    sellerUsername: String(row.seller_username),
    reason: String(row.reason),
    description: String(row.description),
    amountPi: Number(row.amount_pi),
    status: row.status,
    evidenceFiles: parseJson<DisputeEvidenceFile[]>(row.evidence_files, []),
    comments: parseJson<DisputeComment[]>(row.comments, []),
    adminResolution: row.admin_resolution == null
      ? undefined
      : parseJson<DisputeAdminResolution | undefined>(row.admin_resolution, undefined),
    createdAt: row.created_at instanceof Date ? row.created_at.toISOString() : new Date(row.created_at).toISOString(),
    updatedAt: row.updated_at instanceof Date ? row.updated_at.toISOString() : new Date(row.updated_at).toISOString()
  };
}

/**
 * Durable Neon-backed PSTP dispute repository. There is intentionally no
 * StorageEngine/local-file fallback: missing configuration/schema is a hard error.
 */
export class PstpDisputeRepository {
  private readonly sqlProvider: SqlProvider;
  private readonly enabledProvider: EnabledProvider;

  constructor(sqlProvider: SqlProvider = getNeonSql, enabledProvider: EnabledProvider = neonDatabaseEnabled) {
    this.sqlProvider = sqlProvider;
    this.enabledProvider = enabledProvider;
  }

  private assertStorageEnabled(): void {
    if (!this.enabledProvider()) throw new Error('PSTP_DISPUTE_STORAGE_UNAVAILABLE');
  }

  public async createDispute(disputeData: CreateDisputeInput): Promise<PstpDisputeEntity> {
    this.assertStorageEnabled();
    const now = new Date().toISOString();
    const evidenceFiles: DisputeEvidenceFile[] = (disputeData.evidenceFiles || []).map((file, idx) => {
      if (typeof file === 'string') return {
        id: `ev-${randomUUID()}-${idx}`,
        fileName: file.split('/').pop() || file,
        fileUrl: file,
        fileType: 'application/octet-stream',
        uploadedBy: disputeData.buyerUsername || 'buyer',
        uploadedAt: now
      };
      return file;
    });
    const dispute: PstpDisputeEntity = {
      id: disputeData.id || `DSP-${randomUUID()}`,
      orderId: disputeData.orderId,
      buyerUsername: disputeData.buyerUsername,
      sellerUsername: disputeData.sellerUsername,
      reason: disputeData.reason,
      description: disputeData.description,
      amountPi: Number(disputeData.amountPi),
      status: disputeData.status || 'open',
      evidenceFiles,
      comments: disputeData.comments || [],
      createdAt: now,
      updatedAt: now
    };
    if (!Number.isFinite(dispute.amountPi) || dispute.amountPi <= 0) throw new Error('INVALID_DISPUTE_AMOUNT');
    const sql = this.sqlProvider();
    const rows = await sql`INSERT INTO public.pstp_disputes
      (id,order_id,buyer_username,seller_username,reason,description,amount_pi,status,evidence_files,comments,created_at,updated_at)
      VALUES (${dispute.id},${dispute.orderId},${dispute.buyerUsername},${dispute.sellerUsername},
        ${dispute.reason},${dispute.description},${dispute.amountPi},${dispute.status},
        ${JSON.stringify(dispute.evidenceFiles)}::jsonb,${JSON.stringify(dispute.comments)}::jsonb,
        ${dispute.createdAt},${dispute.updatedAt}) RETURNING *`;
    if (!Array.isArray(rows) || rows.length !== 1) throw new Error('PSTP_DISPUTE_CREATE_FAILED');
    return mapDisputeRow(rows[0]);
  }

  public async addComment(disputeId: string, comment: Omit<DisputeComment, 'id' | 'timestamp'> & { id?: string; timestamp?: string }): Promise<PstpDisputeEntity | null> {
    this.assertStorageEnabled();
    const newComment: DisputeComment = {
      id: comment.id || `CMT-${randomUUID()}`,
      sender: comment.sender,
      role: comment.role,
      text: String(comment.text || '').slice(0, 4000),
      timestamp: comment.timestamp || new Date().toISOString()
    };
    const sql = this.sqlProvider();
    const rows = await sql`UPDATE public.pstp_disputes
      SET comments = comments || jsonb_build_array(${JSON.stringify(newComment)}::jsonb),
          status = CASE WHEN ${comment.role} = 'seller' AND status = 'open' THEN 'seller_responded' ELSE status END,
          updated_at = ${new Date().toISOString()}
      WHERE id = ${disputeId}
        AND status NOT IN ('refund_approved_pending','resolved_refunded','resolved_rejected','closed')
      RETURNING *`;
    return Array.isArray(rows) && rows.length ? mapDisputeRow(rows[0]) : null;
  }

  public async resolveDispute(disputeId: string, resolution: DisputeAdminResolution): Promise<PstpDisputeEntity | null> {
    this.assertStorageEnabled();
    const allowedDecisions = ['full_refund', 'partial_refund', 'release_seller', 'dismiss'];
    const refundAmount = Number(resolution.refundAmountPi);
    if (!allowedDecisions.includes(resolution.decision) || !String(resolution.resolvedBy || '').trim()) return null;
    if (!Number.isFinite(refundAmount) || refundAmount < 0) return null;
    if (resolution.decision === 'full_refund' && refundAmount <= 0) return null;
    if (resolution.decision === 'partial_refund' && refundAmount <= 0) return null;
    if (['release_seller', 'dismiss'].includes(resolution.decision) && refundAmount !== 0) return null;
    const sql = this.sqlProvider();
    const rows = await sql`UPDATE public.pstp_disputes
      SET admin_resolution = ${JSON.stringify(resolution)}::jsonb,
          status = CASE WHEN ${resolution.decision} IN ('full_refund','partial_refund')
            THEN 'refund_approved_pending' ELSE 'resolved_rejected' END,
          updated_at = ${new Date().toISOString()}
      WHERE id = ${disputeId}
        AND status NOT IN ('refund_approved_pending','resolved_refunded','resolved_rejected','closed')
        AND amount_pi > 0
        AND ${refundAmount} >= 0 AND ${refundAmount} <= amount_pi
        AND (
          (${resolution.decision} = 'full_refund' AND ${refundAmount} = amount_pi) OR
          (${resolution.decision} = 'partial_refund' AND ${refundAmount} > 0 AND ${refundAmount} < amount_pi) OR
          (${resolution.decision} IN ('release_seller','dismiss') AND ${refundAmount} = 0)
        )
      RETURNING *`;
    return Array.isArray(rows) && rows.length ? mapDisputeRow(rows[0]) : null;
  }

  public async findById(id: string): Promise<PstpDisputeEntity | null> {
    this.assertStorageEnabled();
    const sql = this.sqlProvider();
    const rows = await sql`SELECT * FROM public.pstp_disputes WHERE id = ${id} LIMIT 1`;
    return Array.isArray(rows) && rows.length ? mapDisputeRow(rows[0]) : null;
  }

  public async findByOrderId(orderId: string): Promise<PstpDisputeEntity[]> {
    this.assertStorageEnabled();
    const sql = this.sqlProvider();
    const rows = await sql`SELECT * FROM public.pstp_disputes WHERE order_id = ${orderId} ORDER BY created_at DESC`;
    return (rows as any[]).map(mapDisputeRow);
  }

  public async getAll(): Promise<PstpDisputeEntity[]> {
    this.assertStorageEnabled();
    const sql = this.sqlProvider();
    const rows = await sql`SELECT * FROM public.pstp_disputes ORDER BY created_at DESC`;
    return (rows as any[]).map(mapDisputeRow);
  }

  public async count(): Promise<number> {
    this.assertStorageEnabled();
    const sql = this.sqlProvider();
    const rows = await sql`SELECT COUNT(*)::bigint AS total FROM public.pstp_disputes`;
    return Number((rows as any[])?.[0]?.total || 0);
  }
}
