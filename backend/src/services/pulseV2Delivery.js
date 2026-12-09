import { storeUncertainPulse } from './uncertainPulseEvents.js';

// Reject before touching storage unless this connection has negotiated v2.
// If sending fails after commit, the sender must retry the same ID; the database
// unique key makes that retry safe. No ACK is emitted after transaction failure.
export async function deliverV2Pulse({ db, machineId, event, negotiated, send, onCommitted = () => {} }) {
  if (!negotiated) throw new Error('v2 pulse received before negotiation');
  const result = await storeUncertainPulse(db, machineId, event);
  await onCommitted(result);
  await send({ command: 'pulse_ack', version: 2, eventId: event.eventId });
}
