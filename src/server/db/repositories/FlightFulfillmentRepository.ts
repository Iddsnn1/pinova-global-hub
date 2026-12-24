import { getNeonSql, neonDatabaseEnabled } from '../NeonDatabase';
import type { FlightFulfillmentEntity } from '../types';

type SqlProvider = () => any;
type EnabledProvider = () => boolean;

function mapFlightRow(row: any): FlightFulfillmentEntity {
  const metadata = typeof row.metadata === 'string' ? JSON.parse(row.metadata || '{}') : (row.metadata || {});
  return {
    id: String(row.id), key: String(row.key), paymentId: String(row.payment_id),
    bookingAttemptId: row.booking_attempt_id ?? undefined, offerId: row.offer_id ?? undefined,
    idempotencyKey: row.idempotency_key ?? undefined, pnr: row.pnr ?? null,
    bookingReference: String(row.booking_reference), duffelOrderId: row.duffel_order_id ?? null,
    ticketNumber: row.ticket_number ?? null, bookingStatus: row.booking_status,
    reconciliationStatus: row.reconciliation_status, provider: row.provider ?? '',
    passengerName: row.passenger_name ?? '', timestamp: new Date(row.timestamp).toISOString(),
    createdAt: new Date(row.created_at).toISOString(), updatedAt: new Date(row.updated_at).toISOString(),
    bookingMode: row.booking_mode ?? undefined, isLiveBooking: row.is_live_booking ?? undefined,
    message: row.message ?? undefined, metadata
  };
}

/** Neon-backed flight fulfillment. No ephemeral local-file fallback is permitted. */
export class FlightFulfillmentRepository {
  constructor(
    private readonly sqlProvider: SqlProvider = getNeonSql,
    private readonly enabledProvider: EnabledProvider = neonDatabaseEnabled
  ) {}

  private sql() {
    if (!this.enabledProvider()) throw new Error('FLIGHT_FULFILLMENT_STORAGE_UNAVAILABLE');
    return this.sqlProvider();
  }

  public async recordBooking(key: string, booking: Omit<FlightFulfillmentEntity, 'id' | 'key'> & { id?: string }): Promise<FlightFulfillmentEntity> {
    const existing = await this.findByKey(key) || await this.findByPaymentId(booking.paymentId);
    const now = new Date().toISOString();
    const record: FlightFulfillmentEntity = {
      id: booking.id || existing?.id || `FLT-BOK-${Date.now()}`, key, paymentId: booking.paymentId,
      bookingAttemptId: booking.bookingAttemptId || existing?.bookingAttemptId,
      offerId: booking.offerId || existing?.offerId,
      idempotencyKey: booking.idempotencyKey || existing?.idempotencyKey,
      pnr: booking.pnr !== undefined ? booking.pnr : (existing?.pnr || null),
      bookingReference: booking.bookingReference,
      duffelOrderId: booking.duffelOrderId !== undefined ? booking.duffelOrderId : (existing?.duffelOrderId || null),
      ticketNumber: booking.ticketNumber !== undefined ? booking.ticketNumber : (existing?.ticketNumber || null),
      bookingStatus: booking.bookingStatus,
      reconciliationStatus: booking.reconciliationStatus || existing?.reconciliationStatus || 'NOT_REQUIRED',
      provider: booking.provider, passengerName: booking.passengerName,
      timestamp: booking.timestamp || existing?.timestamp || now,
      createdAt: existing?.createdAt || booking.createdAt || now, updatedAt: now,
      bookingMode: booking.bookingMode || existing?.bookingMode,
      isLiveBooking: booking.isLiveBooking !== undefined ? booking.isLiveBooking : existing?.isLiveBooking,
      message: booking.message || existing?.message,
      metadata: { ...(existing?.metadata || {}), ...(booking.metadata || {}) }
    };
    const sql = this.sql();
    const rows = await sql`INSERT INTO public.flight_fulfillments
      (key,id,payment_id,booking_attempt_id,offer_id,idempotency_key,pnr,booking_reference,duffel_order_id,
       ticket_number,booking_status,reconciliation_status,provider,passenger_name,timestamp,created_at,updated_at,
       booking_mode,is_live_booking,message,metadata)
      VALUES (${record.key},${record.id},${record.paymentId},${record.bookingAttemptId ?? null},${record.offerId ?? null},
       ${record.idempotencyKey ?? null},${record.pnr},${record.bookingReference},${record.duffelOrderId ?? null},
       ${record.ticketNumber},${record.bookingStatus},${record.reconciliationStatus},${record.provider},
       ${record.passengerName},${record.timestamp},${record.createdAt},${record.updatedAt},${record.bookingMode ?? null},
       ${record.isLiveBooking ?? null},${record.message ?? null},${JSON.stringify(record.metadata || {})}::jsonb)
      ON CONFLICT (payment_id) DO UPDATE SET
       booking_attempt_id=EXCLUDED.booking_attempt_id, offer_id=EXCLUDED.offer_id,
       idempotency_key=EXCLUDED.idempotency_key, pnr=EXCLUDED.pnr, booking_reference=EXCLUDED.booking_reference,
       duffel_order_id=EXCLUDED.duffel_order_id, ticket_number=EXCLUDED.ticket_number,
       booking_status=EXCLUDED.booking_status, reconciliation_status=EXCLUDED.reconciliation_status,
       provider=EXCLUDED.provider, passenger_name=EXCLUDED.passenger_name, timestamp=EXCLUDED.timestamp,
       updated_at=EXCLUDED.updated_at, booking_mode=EXCLUDED.booking_mode, is_live_booking=EXCLUDED.is_live_booking,
       message=EXCLUDED.message, metadata=public.flight_fulfillments.metadata || EXCLUDED.metadata
      WHERE public.flight_fulfillments.key=EXCLUDED.key
      RETURNING *`;
    if (!Array.isArray(rows) || rows.length !== 1) throw new Error('FLIGHT_FULFILLMENT_IDENTITY_CONFLICT');
    return mapFlightRow(rows[0]);
  }

  public async updateBooking(key: string, updates: Partial<FlightFulfillmentEntity>): Promise<FlightFulfillmentEntity | null> {
    const existing = await this.findByKey(key) || (updates.paymentId ? await this.findByPaymentId(updates.paymentId) : null);
    if (!existing) return null;
    return this.recordBooking(existing.key, { ...existing, ...updates, paymentId: existing.paymentId, id: existing.id });
  }

  public async findByKey(key: string): Promise<FlightFulfillmentEntity | null> {
    const rows = await this.sql()`SELECT * FROM public.flight_fulfillments WHERE key=${key} LIMIT 1`;
    return Array.isArray(rows) && rows.length ? mapFlightRow(rows[0]) : null;
  }
  public async findByPaymentId(paymentId: string): Promise<FlightFulfillmentEntity | null> {
    const rows = await this.sql()`SELECT * FROM public.flight_fulfillments WHERE payment_id=${paymentId.trim()} LIMIT 1`;
    return Array.isArray(rows) && rows.length ? mapFlightRow(rows[0]) : null;
  }
  public async findByIdempotencyKey(value: string): Promise<FlightFulfillmentEntity | null> {
    const rows = await this.sql()`SELECT * FROM public.flight_fulfillments WHERE idempotency_key=${value.trim()} LIMIT 1`;
    return Array.isArray(rows) && rows.length ? mapFlightRow(rows[0]) : null;
  }
  public async findByDuffelOrderId(value: string): Promise<FlightFulfillmentEntity | null> {
    const rows = await this.sql()`SELECT * FROM public.flight_fulfillments WHERE duffel_order_id=${value.trim()} LIMIT 1`;
    return Array.isArray(rows) && rows.length ? mapFlightRow(rows[0]) : null;
  }
  public async findByOfferId(value: string): Promise<FlightFulfillmentEntity | null> {
    const rows = await this.sql()`SELECT * FROM public.flight_fulfillments WHERE offer_id=${value.trim()} LIMIT 1`;
    return Array.isArray(rows) && rows.length ? mapFlightRow(rows[0]) : null;
  }
  public async findByPnr(value: string): Promise<FlightFulfillmentEntity | null> {
    const clean = value.trim();
    const rows = await this.sql()`SELECT * FROM public.flight_fulfillments WHERE pnr=${clean} OR booking_reference=${clean} LIMIT 1`;
    return Array.isArray(rows) && rows.length ? mapFlightRow(rows[0]) : null;
  }
  public async getAll(): Promise<FlightFulfillmentEntity[]> {
    const rows = await this.sql()`SELECT * FROM public.flight_fulfillments ORDER BY updated_at DESC`;
    return (rows as any[]).map(mapFlightRow);
  }
  public async count(): Promise<number> {
    const rows = await this.sql()`SELECT COUNT(*)::bigint AS total FROM public.flight_fulfillments`;
    return Number((rows as any[])?.[0]?.total || 0);
  }
}
