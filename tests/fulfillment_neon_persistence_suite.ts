import assert from 'node:assert/strict';
import { FlightFulfillmentRepository } from '../src/server/db/repositories/FlightFulfillmentRepository';
import { UtilityFulfillmentRepository } from '../src/server/db/repositories/UtilityFulfillmentRepository';

const now = new Date().toISOString();
const flightRow = {
  id: 'FLT-1', key: 'pay-flight-1', payment_id: 'pay-flight-1',
  booking_attempt_id: 'attempt-1', offer_id: 'off_123', idempotency_key: 'idem-flight-1',
  pnr: 'PNR123', booking_reference: 'PNR123', duffel_order_id: 'ord_123',
  ticket_number: 'TKT123', booking_status: 'TICKET_ISSUED',
  reconciliation_status: 'RECONCILED_SUCCESS', provider: 'duffel', passenger_name: 'Test Passenger',
  timestamp: now, created_at: now, updated_at: now, booking_mode: 'LIVE_DUFFEL',
  is_live_booking: true, message: 'Issued', metadata: { source: 'test' }
};
const utilityRow = {
  id: 'UTIL-1', key: 'pay-utility-1', transaction_id: 'txn-1', payment_id: 'pay-utility-1',
  txid: 'tx-utility-1', status: 'FULFILLMENT_PENDING', message: 'Pending',
  category: 'airtime', provider_id: 'provider-1', account_number: '08000000000',
  fiat_amount: '100', pi_amount: '0.25', package_name: 'Airtime',
  timestamp: now, provider_reference: 'provider-ref-1', metadata: { fiatCurrency: 'NGN' },
  created_at: now, updated_at: now
};

const flightStatements: string[] = [];
let flightInsert = false;
const flightRepo = new FlightFulfillmentRepository(
  () => async (strings: TemplateStringsArray) => {
    const statement = strings.join('?');
    flightStatements.push(statement);
    if (statement.includes('INSERT INTO public.flight_fulfillments')) {
      flightInsert = true;
      return [flightRow];
    }
    return [];
  },
  () => true
);
const flight = await flightRepo.recordBooking('pay-flight-1', {
  paymentId: 'pay-flight-1', bookingReference: 'PNR123', pnr: 'PNR123',
  ticketNumber: 'TKT123', bookingStatus: 'TICKET_ISSUED',
  reconciliationStatus: 'RECONCILED_SUCCESS', provider: 'duffel',
  passengerName: 'Test Passenger', timestamp: now, id: 'FLT-1'
});
assert.equal(flight.paymentId, 'pay-flight-1');
assert.equal(flight.bookingStatus, 'TICKET_ISSUED');
assert.equal(flightInsert, true);
assert.match(flightStatements.at(-1) || '', /ON CONFLICT \(payment_id\) DO UPDATE/);
assert.match(flightStatements.at(-1) || '', /WHERE public\.flight_fulfillments\.key=EXCLUDED\.key/);

const utilityStatements: string[] = [];
const utilityRepo = new UtilityFulfillmentRepository(
  () => async (strings: TemplateStringsArray) => {
    const statement = strings.join('?');
    utilityStatements.push(statement);
    if (statement.includes('INSERT INTO public.utility_fulfillments')) return [utilityRow];
    return [];
  },
  () => true
);
const utility = await utilityRepo.recordTransaction('pay-utility-1', {
  transactionId: 'txn-1', paymentId: 'pay-utility-1', txid: 'tx-utility-1',
  status: 'FULFILLMENT_PENDING', message: 'Pending', category: 'airtime',
  providerId: 'provider-1', accountNumber: '08000000000', fiatAmount: 100,
  piAmount: 0.25, packageName: 'Airtime', timestamp: now, id: 'UTIL-1'
});
assert.equal(utility.paymentId, 'pay-utility-1');
assert.equal(utility.txid, 'tx-utility-1');
assert.match(utilityStatements[0], /INSERT INTO public\.utility_fulfillments/);
assert.match(utilityStatements[0], /ON CONFLICT \(key\) DO UPDATE/);
assert.match(utilityStatements[0], /utility_fulfillments\.payment_id=EXCLUDED\.payment_id/);

const disabledFlight = new FlightFulfillmentRepository(() => async () => [], () => false);
const disabledUtility = new UtilityFulfillmentRepository(() => async () => [], () => false);
await assert.rejects(disabledFlight.findByPaymentId('pay-1'), /FLIGHT_FULFILLMENT_STORAGE_UNAVAILABLE/);
await assert.rejects(disabledUtility.findByKey('pay-1'), /UTILITY_FULFILLMENT_STORAGE_UNAVAILABLE/);

console.log('Neon fulfillment persistence suite passed.');
