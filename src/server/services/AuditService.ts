import crypto from 'crypto';
import { PstpAuditRepository } from '../db/repositories/PstpAuditRepository';
import { PstpAuditLogEntity } from '../db/types';
import { AuthenticatedUser } from '../auth/types';

export interface RecordAuditParams {
  actor?: AuthenticatedUser | { id?: string; username: string; roles?: string[] };
  action: string;
  resourceType?: string;
  resourceId?: string;
  orderId?: string;
  paymentId?: string;
  correlationId?: string;
  result?: 'SUCCESS' | 'FAILURE' | 'REJECTED' | 'WARNING';
  details: string;
  metadata?: Record<string, any>;
  previousStateHash?: string;
  newStateHash?: string;
  ipAddress?: string;
  deviceInfo?: string;
}

export class AuditService {
  private static instance: AuditService | null = null;
  private auditRepo: PstpAuditRepository;

  public static getInstance(auditRepo?: PstpAuditRepository): AuditService {
    if (!AuditService.instance) {
      AuditService.instance = new AuditService(auditRepo || new PstpAuditRepository());
    }
    return AuditService.instance;
  }

  constructor(auditRepo: PstpAuditRepository) {
    this.auditRepo = auditRepo;
  }

  /**
   * Helper for recording PSTP and Education audit entries
   */
  public async recordPstpAudit(params: {
    orderId?: string;
    paymentId?: string;
    actor: string;
    actorRole?: string;
    action: string;
    details: string;
    ipAddress?: string;
    deviceInfo?: string;
    metadata?: Record<string, any>;
  }): Promise<PstpAuditLogEntity> {
    return this.recordEvent({
      orderId: params.orderId,
      paymentId: params.paymentId,
      actor: { username: params.actor, roles: params.actorRole ? [params.actorRole] : undefined },
      action: params.action,
      details: params.details,
      ipAddress: params.ipAddress,
      deviceInfo: params.deviceInfo,
      metadata: params.metadata
    });
  }

  /**
   * Authoritatively records an immutable audit event generated server-side.
   * Server derives actor role and actor identity strictly from verified credentials.
   */
  public async recordEvent(params: RecordAuditParams): Promise<PstpAuditLogEntity> {
    // Education payment callbacks may be retried after the financial settlement has
    // committed but the separate Neon audit write has failed. Give this domain event
    // a stable primary key so retries cannot append duplicate audit entries.
    const isEducationPaymentAudit = params.action === 'EDUCATION_FEE_PAID' && Boolean(params.paymentId);
    const eventId = isEducationPaymentAudit
      ? `EVT-AUDIT-EDU-PAY-${crypto.createHash('sha256').update(String(params.paymentId)).digest('hex')}`
      : `EVT-AUDIT-${Date.now()}-${crypto.randomBytes(4).toString('hex')}`;
    const timestamp = new Date().toISOString();

    // Derive actor details strictly from authenticated identity
    let actorUsername = 'system';
    let actorId: string | undefined = undefined;
    let actorRole = 'system';

    if (params.actor) {
      actorUsername = params.actor.username;
      actorId = params.actor.id;
      if (Array.isArray(params.actor.roles) && params.actor.roles.length > 0) {
        actorRole = params.actor.roles[0];
      } else {
        actorRole = 'PIONEER';
      }
    }

    // Recursively redact sensitive fields and bound untrusted metadata before persistence.
    const sanitizeMetadata = (value: unknown, depth = 0): any => {
      if (depth > 5) return '[MAX_DEPTH]';
      if (value === null || typeof value === 'boolean' || typeof value === 'number') return value;
      if (typeof value === 'string') return value.slice(0, 2000);
      if (Array.isArray(value)) return value.slice(0, 50).map((item) => sanitizeMetadata(item, depth + 1));
      if (typeof value === 'object') {
        const sanitized: Record<string, any> = {};
        for (const [key, nested] of Object.entries(value as Record<string, unknown>).slice(0, 100)) {
          sanitized[key.slice(0, 128)] = /secret|token|password|api[_-]?key|private|authorization|credential/i.test(key)
            ? '[REDACTED]'
            : sanitizeMetadata(nested, depth + 1);
        }
        return sanitized;
      }
      return String(value).slice(0, 2000);
    };
    const sanitizedMetadata = params.metadata ? sanitizeMetadata(params.metadata) : undefined;

    const logEntry: PstpAuditLogEntity = {
      id: eventId,
      eventId,
      orderId: params.orderId,
      paymentId: params.paymentId,
      actor: actorUsername,
      actorId,
      actorRole,
      action: params.action,
      resourceType: params.resourceType,
      resourceId: params.resourceId,
      correlationId: params.correlationId || `CORR-${Date.now()}`,
      result: params.result || 'SUCCESS',
      details: params.details,
      ipAddress: params.ipAddress || 'not-captured',
      deviceInfo: params.deviceInfo || 'not-captured',
      timestamp,
      metadata: sanitizedMetadata && typeof sanitizedMetadata === 'object' && Object.keys(sanitizedMetadata).length > 0 ? sanitizedMetadata : undefined,
      previousStateHash: params.previousStateHash,
      newStateHash: params.newStateHash
    };

    return this.auditRepo.appendLog(logEntry);
  }

  /**
   * Sanitized recording for client telemetry.
   * Client-supplied actorRole is ALWAYS overridden to 'CLIENT_TELEMETRY' to prevent spoofing.
   */
  public async recordClientTelemetry(
    body: {
      action?: string;
      details?: string;
      orderId?: string;
      paymentId?: string;
      metadata?: any;
    },
    authenticatedUser?: AuthenticatedUser,
    ip?: string,
    userAgent?: string
  ): Promise<PstpAuditLogEntity> {
    return this.recordEvent({
      actor: authenticatedUser ? {
        id: authenticatedUser.id,
        username: authenticatedUser.username,
        roles: ['CLIENT_TELEMETRY'] // strictly isolated role
      } : {
        username: 'anonymous_client',
        roles: ['CLIENT_TELEMETRY']
      },
      action: body.action || 'CLIENT_TELEMETRY_PING',
      details: body.details ? String(body.details).slice(0, 500) : 'Client recorded telemetry',
      orderId: body.orderId,
      paymentId: body.paymentId,
      result: 'SUCCESS',
      ipAddress: ip,
      deviceInfo: userAgent,
      metadata: typeof body.metadata === 'object' ? body.metadata : undefined
    });
  }

  public getLogs(): Promise<PstpAuditLogEntity[]> {
    return this.auditRepo.getAll();
  }
}
