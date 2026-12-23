import { randomUUID } from 'crypto';
import { getNeonSql, neonDatabaseEnabled } from '../NeonDatabase';
import { SecurityEventEntity } from '../types';

type SqlProvider = () => any;
type EnabledProvider = () => boolean;

export const ALLOWED_SECURITY_EVENT_TYPES = [
  'suspicious_login', 'large_transaction', 'failed_verification', 'rate_limit_hit',
  'client_sdk_anomaly', 'tamper_detected', 'unauthorized_access_attempt',
  'idempotency_collision', 'auth_failure', 'security_audit'
] as const;

const ALLOWED_SEVERITIES = ['low', 'medium', 'high', 'critical', 'info'] as const;

function mapSecurityEventRow(row: any): SecurityEventEntity {
  let metadata = row.metadata;
  if (typeof metadata === 'string') {
    try { metadata = JSON.parse(metadata); } catch { metadata = undefined; }
  }
  const iso = (value: unknown) => value instanceof Date
    ? value.toISOString()
    : new Date(String(value)).toISOString();
  return {
    id: String(row.id),
    eventType: String(row.event_type),
    severity: row.severity,
    username: row.username ? String(row.username) : undefined,
    actorId: row.actor_id ? String(row.actor_id) : undefined,
    correlationId: row.correlation_id ? String(row.correlation_id) : undefined,
    resourceType: row.resource_type ? String(row.resource_type) : undefined,
    resourceId: row.resource_id ? String(row.resource_id) : undefined,
    ip: String(row.ip),
    device: String(row.device),
    location: row.location ? String(row.location) : undefined,
    details: String(row.details),
    metadata: metadata && typeof metadata === 'object' ? metadata : undefined,
    resolved: Boolean(row.resolved),
    createdAt: iso(row.created_at),
    updatedAt: iso(row.updated_at)
  };
}

/** Neon-backed security event repository. It never falls back to local files or demo data. */
export class SecurityEventRepository {
  private readonly sqlProvider: SqlProvider;
  private readonly enabledProvider: EnabledProvider;

  constructor(sqlProvider: SqlProvider = getNeonSql, enabledProvider: EnabledProvider = neonDatabaseEnabled) {
    this.sqlProvider = sqlProvider;
    this.enabledProvider = enabledProvider;
  }

  private assertStorageEnabled(): void {
    if (!this.enabledProvider()) throw new Error('SECURITY_EVENT_STORAGE_UNAVAILABLE');
  }

  public async recordEvent(
    event: Omit<SecurityEventEntity, 'id' | 'createdAt' | 'updatedAt' | 'ip' | 'device' | 'resolved'>
      & { id?: string; ip?: string; device?: string; resolved?: boolean }
  ): Promise<SecurityEventEntity> {
    this.assertStorageEnabled();
    const normalizedType = String(event.eventType || '').toLowerCase().trim();
    if (!ALLOWED_SECURITY_EVENT_TYPES.some((type) => type === normalizedType)) {
      throw new Error('INVALID_SECURITY_EVENT_TYPE');
    }
    const severity = event.severity || 'medium';
    if (!ALLOWED_SEVERITIES.some((value) => value === severity)) {
      throw new Error('INVALID_SECURITY_EVENT_SEVERITY');
    }
    const now = new Date().toISOString();
    const record: SecurityEventEntity = {
      id: event.id || `SEC-EVENT-${randomUUID()}`,
      eventType: normalizedType,
      severity,
      username: event.username,
      actorId: event.actorId,
      correlationId: event.correlationId || `CORR-SEC-${randomUUID()}`,
      resourceType: event.resourceType,
      resourceId: event.resourceId,
      ip: String(event.ip || 'unknown').slice(0, 128),
      device: String(event.device || 'unknown').slice(0, 512),
      location: event.location ? String(event.location).slice(0, 256) : undefined,
      details: event.details ? String(event.details).slice(0, 1000) : 'Security event recorded',
      metadata: event.metadata,
      resolved: event.resolved ?? false,
      createdAt: now,
      updatedAt: now
    };
    const sql = this.sqlProvider();
    const rows = await sql`INSERT INTO public.security_events
      (id,event_type,severity,username,actor_id,correlation_id,resource_type,resource_id,
       ip,device,location,details,metadata,resolved,created_at,updated_at)
      VALUES (${record.id},${record.eventType},${record.severity},${record.username || null},
       ${record.actorId || null},${record.correlationId || null},${record.resourceType || null},
       ${record.resourceId || null},${record.ip},${record.device},${record.location || null},
       ${record.details},${record.metadata ? JSON.stringify(record.metadata) : null}::jsonb,
       ${record.resolved},${record.createdAt},${record.updatedAt}) RETURNING id`;
    if (!Array.isArray(rows) || rows.length !== 1) throw new Error('SECURITY_EVENT_APPEND_FAILED');
    return record;
  }

  public async getAll(): Promise<SecurityEventEntity[]> {
    this.assertStorageEnabled();
    const sql = this.sqlProvider();
    const rows = await sql`SELECT * FROM public.security_events ORDER BY created_at DESC, id DESC LIMIT 500`;
    return (rows as any[]).map(mapSecurityEventRow);
  }

  public async findById(id: string): Promise<SecurityEventEntity | null> {
    this.assertStorageEnabled();
    const sql = this.sqlProvider();
    const rows = await sql`SELECT * FROM public.security_events WHERE id = ${id} LIMIT 1`;
    return Array.isArray(rows) && rows.length ? mapSecurityEventRow(rows[0]) : null;
  }
}
