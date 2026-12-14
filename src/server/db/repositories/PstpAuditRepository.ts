import { randomUUID } from 'crypto';
import { getNeonSql, neonDatabaseEnabled } from '../NeonDatabase';
import { PstpAuditLogEntity } from '../types';

type SqlProvider = () => any;
type EnabledProvider = () => boolean;

function mapAuditRow(row: any): PstpAuditLogEntity {
  let metadata = row.metadata;
  if (typeof metadata === 'string') {
    try { metadata = JSON.parse(metadata); } catch { metadata = undefined; }
  }
  return {
    id: String(row.id),
    eventId: row.event_id ? String(row.event_id) : undefined,
    orderId: row.order_id ? String(row.order_id) : undefined,
    paymentId: row.payment_id ? String(row.payment_id) : undefined,
    actor: String(row.actor || 'system'),
    actorId: row.actor_id ? String(row.actor_id) : undefined,
    actorRole: String(row.actor_role || 'system'),
    action: String(row.action || 'AUDIT_EVENT'),
    resourceType: row.resource_type ? String(row.resource_type) : undefined,
    resourceId: row.resource_id ? String(row.resource_id) : undefined,
    correlationId: row.correlation_id ? String(row.correlation_id) : undefined,
    result: row.result ? String(row.result) : undefined,
    details: String(row.details || ''),
    ipAddress: String(row.ip_address || 'server'),
    deviceInfo: String(row.device_info || 'PiNova PSTP Server'),
    timestamp: row.event_timestamp instanceof Date ? row.event_timestamp.toISOString() : new Date(row.event_timestamp).toISOString(),
    metadata: metadata && typeof metadata === 'object' ? metadata : undefined,
    previousStateHash: row.previous_state_hash ? String(row.previous_state_hash) : undefined,
    newStateHash: row.new_state_hash ? String(row.new_state_hash) : undefined
  };
}

/** Neon-backed append-only PSTP audit repository. No local-file fallback is permitted. */
export class PstpAuditRepository {
  private schemaPromise: Promise<void> | null = null;

  constructor(
    private readonly sqlProvider: SqlProvider = getNeonSql,
    private readonly enabledProvider: EnabledProvider = neonDatabaseEnabled
  ) {}

  private async ensureSchema(): Promise<void> {
    if (!this.enabledProvider()) throw new Error('PSTP_AUDIT_STORAGE_UNAVAILABLE');
    if (!this.schemaPromise) {
      this.schemaPromise = (async () => {
        const sql = this.sqlProvider();
        await sql`CREATE TABLE IF NOT EXISTS public.pstp_audit_logs (
          id text PRIMARY KEY, event_id text, order_id text, payment_id text,
          actor text NOT NULL, actor_id text, actor_role text NOT NULL, action text NOT NULL,
          resource_type text, resource_id text, correlation_id text, result text,
          details text NOT NULL, ip_address text NOT NULL, device_info text NOT NULL,
          event_timestamp timestamptz NOT NULL, metadata jsonb, previous_state_hash text,
          new_state_hash text, created_at timestamptz NOT NULL DEFAULT now()
        )`;
        await sql`CREATE UNIQUE INDEX IF NOT EXISTS pstp_audit_logs_event_id_uq
          ON public.pstp_audit_logs (event_id) WHERE event_id IS NOT NULL`;
        await sql`CREATE INDEX IF NOT EXISTS pstp_audit_logs_timestamp_idx
          ON public.pstp_audit_logs (event_timestamp DESC, id DESC)`;
        await sql`CREATE INDEX IF NOT EXISTS pstp_audit_logs_order_idx
          ON public.pstp_audit_logs (order_id, event_timestamp DESC) WHERE order_id IS NOT NULL`;
        await sql`CREATE INDEX IF NOT EXISTS pstp_audit_logs_payment_idx
          ON public.pstp_audit_logs (payment_id, event_timestamp DESC) WHERE payment_id IS NOT NULL`;
        await sql`CREATE OR REPLACE FUNCTION public.reject_pstp_audit_mutation()
          RETURNS trigger LANGUAGE plpgsql AS $$
          BEGIN RAISE EXCEPTION 'PSTP_AUDIT_LOGS_ARE_APPEND_ONLY'; END;
          $$`;
        await sql`DO $pstp$
          BEGIN
            PERFORM pg_advisory_xact_lock(81427351);
            IF NOT EXISTS (SELECT 1 FROM pg_trigger WHERE tgname = 'pstp_audit_logs_append_only'
              AND tgrelid = 'public.pstp_audit_logs'::regclass) THEN
              CREATE TRIGGER pstp_audit_logs_append_only
              BEFORE UPDATE OR DELETE ON public.pstp_audit_logs
              FOR EACH ROW EXECUTE FUNCTION public.reject_pstp_audit_mutation();
            END IF;
            IF NOT EXISTS (SELECT 1 FROM pg_trigger WHERE tgname = 'pstp_audit_logs_no_truncate'
              AND tgrelid = 'public.pstp_audit_logs'::regclass) THEN
              CREATE TRIGGER pstp_audit_logs_no_truncate
              BEFORE TRUNCATE ON public.pstp_audit_logs
              FOR EACH STATEMENT EXECUTE FUNCTION public.reject_pstp_audit_mutation();
            END IF;
          END;
          $pstpimport { randomUUID } from 'crypto';
import { getNeonSql, neonDatabaseEnabled } from '../NeonDatabase';
import { PstpAuditLogEntity } from '../types';

type SqlProvider = () => any;
type EnabledProvider = () => boolean;

function mapAuditRow(row: any): PstpAuditLogEntity {
  let metadata = row.metadata;
  if (typeof metadata === 'string') {
    try { metadata = JSON.parse(metadata); } catch { metadata = undefined; }
  }
  return {
    id: String(row.id),
    eventId: row.event_id ? String(row.event_id) : undefined,
    orderId: row.order_id ? String(row.order_id) : undefined,
    paymentId: row.payment_id ? String(row.payment_id) : undefined,
    actor: String(row.actor || 'system'),
    actorId: row.actor_id ? String(row.actor_id) : undefined,
    actorRole: String(row.actor_role || 'system'),
    action: String(row.action || 'AUDIT_EVENT'),
    resourceType: row.resource_type ? String(row.resource_type) : undefined,
    resourceId: row.resource_id ? String(row.resource_id) : undefined,
    correlationId: row.correlation_id ? String(row.correlation_id) : undefined,
    result: row.result ? String(row.result) : undefined,
    details: String(row.details || ''),
    ipAddress: String(row.ip_address || 'server'),
    deviceInfo: String(row.device_info || 'PiNova PSTP Server'),
    timestamp: row.event_timestamp instanceof Date ? row.event_timestamp.toISOString() : new Date(row.event_timestamp).toISOString(),
    metadata: metadata && typeof metadata === 'object' ? metadata : undefined,
    previousStateHash: row.previous_state_hash ? String(row.previous_state_hash) : undefined,
    newStateHash: row.new_state_hash ? String(row.new_state_hash) : undefined
  };
}

/** Neon-backed append-only PSTP audit repository. No local-file fallback is permitted. */
export class PstpAuditRepository {
  private schemaPromise: Promise<void> | null = null;

  constructor(
    private readonly sqlProvider: SqlProvider = getNeonSql,
    private readonly enabledProvider: EnabledProvider = neonDatabaseEnabled
  ) {}

  private async ensureSchema(): Promise<void> {
    if (!this.enabledProvider()) throw new Error('PSTP_AUDIT_STORAGE_UNAVAILABLE');
    if (!this.schemaPromise) {
      this.schemaPromise = (async () => {
        const sql = this.sqlProvider();
        await sql`CREATE TABLE IF NOT EXISTS public.pstp_audit_logs (
          id text PRIMARY KEY, event_id text, order_id text, payment_id text,
          actor text NOT NULL, actor_id text, actor_role text NOT NULL, action text NOT NULL,
          resource_type text, resource_id text, correlation_id text, result text,
          details text NOT NULL, ip_address text NOT NULL, device_info text NOT NULL,
          event_timestamp timestamptz NOT NULL, metadata jsonb, previous_state_hash text,
          new_state_hash text, created_at timestamptz NOT NULL DEFAULT now()
        )`;
        await sql`CREATE UNIQUE INDEX IF NOT EXISTS pstp_audit_logs_event_id_uq
          ON public.pstp_audit_logs (event_id) WHERE event_id IS NOT NULL`;
        await sql`CREATE INDEX IF NOT EXISTS pstp_audit_logs_timestamp_idx
          ON public.pstp_audit_logs (event_timestamp DESC, id DESC)`;
        await sql`CREATE INDEX IF NOT EXISTS pstp_audit_logs_order_idx
          ON public.pstp_audit_logs (order_id, event_timestamp DESC) WHERE order_id IS NOT NULL`;
        await sql`CREATE INDEX IF NOT EXISTS pstp_audit_logs_payment_idx
          ON public.pstp_audit_logs (payment_id, event_timestamp DESC) WHERE payment_id IS NOT NULL`;
        await sql`CREATE OR REPLACE FUNCTION public.reject_pstp_audit_mutation()
          RETURNS trigger LANGUAGE plpgsql AS $$
          BEGIN RAISE EXCEPTION 'PSTP_AUDIT_LOGS_ARE_APPEND_ONLY'; END;
          $$`;
        await sql`DO $pstp$
          BEGIN
            PERFORM pg_advisory_xact_lock(81427351);
            IF NOT EXISTS (SELECT 1 FROM pg_trigger WHERE tgname = 'pstp_audit_logs_append_only'
              AND tgrelid = 'public.pstp_audit_logs'::regclass) THEN
              CREATE TRIGGER pstp_audit_logs_append_only
              BEFORE UPDATE OR DELETE ON public.pstp_audit_logs
              FOR EACH ROW EXECUTE FUNCTION public.reject_pstp_audit_mutation();
            END IF;
            IF NOT EXISTS (SELECT 1 FROM pg_trigger WHERE tgname = 'pstp_audit_logs_no_truncate'
              AND tgrelid = 'public.pstp_audit_logs'::regclass) THEN
              CREATE TRIGGER pstp_audit_logs_no_truncate
              BEFORE TRUNCATE ON public.pstp_audit_logs
              FOR EACH STATEMENT EXECUTE FUNCTION public.reject_pstp_audit_mutation();
            END IF;
          END;
;
      })();
    }
    try { await this.schemaPromise; }
    catch (error) { this.schemaPromise = null; throw error; }
  }

  public async appendLog(entry: Omit<PstpAuditLogEntity, 'id' | 'timestamp' | 'ipAddress' | 'deviceInfo'> & Partial<Pick<PstpAuditLogEntity, 'ipAddress' | 'deviceInfo'>> & { id?: string; timestamp?: string }): Promise<PstpAuditLogEntity> {
    await this.ensureSchema();
    const id = entry.id || `EVT-AUDIT-${randomUUID()}`;
    const log: PstpAuditLogEntity = {
      ...entry, id, eventId: entry.eventId || id,
      actor: entry.actor || 'system', actorRole: entry.actorRole || 'system',
      action: entry.action || 'AUDIT_EVENT', details: entry.details || 'PSTP Security Audit Log Entry',
      ipAddress: entry.ipAddress || 'server', deviceInfo: entry.deviceInfo || 'PiNova PSTP Server',
      timestamp: entry.timestamp || new Date().toISOString()
    };
    const sql = this.sqlProvider();
    const rows = await sql`INSERT INTO public.pstp_audit_logs
      (id,event_id,order_id,payment_id,actor,actor_id,actor_role,action,resource_type,resource_id,
       correlation_id,result,details,ip_address,device_info,event_timestamp,metadata,previous_state_hash,new_state_hash)
      VALUES (${log.id},${log.eventId || null},${log.orderId || null},${log.paymentId || null},
       ${log.actor},${log.actorId || null},${log.actorRole},${log.action},${log.resourceType || null},
       ${log.resourceId || null},${log.correlationId || null},${log.result || null},${log.details},
       ${log.ipAddress},${log.deviceInfo},${log.timestamp},
       ${log.metadata ? JSON.stringify(log.metadata) : null}::jsonb,
       ${log.previousStateHash || null},${log.newStateHash || null}) RETURNING id`;
    if (!Array.isArray(rows) || rows.length !== 1) throw new Error('PSTP_AUDIT_APPEND_FAILED');
    return log;
  }

  public async getPage(limit: number, offset: number): Promise<PstpAuditLogEntity[]> {
    await this.ensureSchema();
    const safeLimit = Math.min(100, Math.max(1, Math.trunc(limit) || 50));
    const safeOffset = Math.max(0, Math.trunc(offset) || 0);
    const sql = this.sqlProvider();
    const rows = await sql`SELECT * FROM public.pstp_audit_logs
      ORDER BY event_timestamp DESC, id DESC LIMIT ${safeLimit} OFFSET ${safeOffset}`;
    return (rows as any[]).map(mapAuditRow);
  }

  public async getAll(): Promise<PstpAuditLogEntity[]> {
    await this.ensureSchema();
    const sql = this.sqlProvider();
    const rows = await sql`SELECT * FROM public.pstp_audit_logs
      ORDER BY event_timestamp DESC, id DESC`;
    return (rows as any[]).map(mapAuditRow);
  }

  public async findByOrderId(orderId: string): Promise<PstpAuditLogEntity[]> {
    await this.ensureSchema();
    const sql = this.sqlProvider();
    const rows = await sql`SELECT * FROM public.pstp_audit_logs WHERE order_id = ${orderId}
      ORDER BY event_timestamp DESC, id DESC`;
    return (rows as any[]).map(mapAuditRow);
  }

  public async findByPaymentId(paymentId: string): Promise<PstpAuditLogEntity[]> {
    await this.ensureSchema();
    const sql = this.sqlProvider();
    const rows = await sql`SELECT * FROM public.pstp_audit_logs WHERE payment_id = ${paymentId}
      ORDER BY event_timestamp DESC, id DESC`;
    return (rows as any[]).map(mapAuditRow);
  }

  public async count(): Promise<number> {
    await this.ensureSchema();
    const sql = this.sqlProvider();
    const rows = await sql`SELECT COUNT(*)::bigint AS total FROM public.pstp_audit_logs`;
    return Number((rows as any[])?.[0]?.total || 0);
  }
}
