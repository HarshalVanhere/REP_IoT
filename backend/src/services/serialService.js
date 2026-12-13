import db from '../config/db.js';
import { handlePulseMessage, handleStatusMessage, handleHeartbeatMessage } from './mqttService.js';
import { logger } from '../utils/logger.js';
import { withMachineLock } from '../utils/machineLock.js';
import { deliverV2Pulse } from './pulseV2Delivery.js';
import { pulseProtocolCapabilities, negotiateProductionPulse, observedClockIdentity } from './pulseProtocol.js';
import { startPiClockSync } from './piClockSync.js';
import { productionPulsePolicy, physicalControlPolicy } from './productionPulsePolicy.js';
import { noteProductionClockReady, invalidateProductionClockCoverage } from './pulseReconciliation.js';
import { recordExternalClockIncident, clearExternalClockIncident } from './clockIncidentLedger.js';
import { clearLivePulseEvidence, noteLiveClockAnchor, noteCommittedLivePulse } from './livePulseEvidence.js';
import { createSerialRecovery } from './serialRecovery.js';

let portInstance = null;
let reconnectTimer = null;
const pendingAcks = new Map(); // command -> { resolve, reject, timeout }
let SerialPortClass = null;
let ReadlineParserClass = null;
let safetyStopConfirmed = false;
let remoteResumeBuild = null;
let v2BroadcastCallback = null;

// V2 archival telemetry is observable, but never translated into production
// counters. The server supplies the same WebSocket broadcaster used elsewhere.
export function setV2BroadcastCallback(callback) {
  v2BroadcastCallback = callback;
}

/**
 * Each Pi + ESP32 edge gateway is wired to exactly one physical machine, identified by
 * this env var. This is what lets the same code run unmodified on every deployed gateway -
 * only the .env changes per machine, never the source.
 */
function getGatewayMachineId() {
  return process.env.GATEWAY_MACHINE_ID;
}

/**
 * Starts the Serial port listener on the Edge Gateway
 */
export async function startSerialListener() {
  const isEdgeGateway = process.env.IS_EDGE_GATEWAY === 'true';
  const portPath = process.env.SERIAL_PORT || '/dev/ttyUSB0';
  const baudRate = parseInt(process.env.SERIAL_BAUD || '115200');

  if (!isEdgeGateway) {
    logger.info('☁️  Running in Cloud Mode (Serial Listener Disabled)');
    return;
  }

  if (!getGatewayMachineId()) {
    logger.error('IS_EDGE_GATEWAY=true but GATEWAY_MACHINE_ID is not set. This gateway does not know which machine it is wired to. Serial listener will not start.');
    return;
  }

  // Loaded only on an Edge Gateway (IS_EDGE_GATEWAY=true) - the Cloud/Railway deployment never
  // talks to a physical serial port, so there is no reason to load the native serialport
  // bindings (and the memory that comes with them) into every cloud process.
  ({ SerialPort: SerialPortClass } = await import('serialport'));
  ({ ReadlineParser: ReadlineParserClass } = await import('@serialport/parser-readline'));

  logger.info(`🔌 Attempting to open Serial Port: ${portPath} @ ${baudRate} baud for machine ${getGatewayMachineId()}`);
  connectSerial(portPath, baudRate);
}

/**
 * Connects and configures the serial port connection with automatic reconnection logic
 */
function connectSerial(portPath, baudRate) {
  safetyStopConfirmed = false;
  remoteResumeBuild = null;
  clearLivePulseEvidence(getGatewayMachineId());
  invalidateProductionClockCoverage();
  if (reconnectTimer) {
    clearTimeout(reconnectTimer);
    reconnectTimer = null;
  }

  portInstance = new SerialPortClass({
    path: portPath,
    baudRate: baudRate,
    autoOpen: false
  });
  const openedPort = portInstance;

  // Use Readline parser to read data line-by-line
  const parser = portInstance.pipe(new ReadlineParserClass({ delimiter: '\r\n' }));

  const gatewayMachineId = getGatewayMachineId();
  let v2Negotiated = false;
  let acceptedProductionPolicy = null;
  let observedFirmware = null;
  let stopClockSync = () => {};
  const recovery = createSerialRecovery({
    isCurrent: () => portInstance === openedPort && openedPort.isOpen,
    sendStop: () => sendSerialCommand(gatewayMachineId, 'stop'),
    confirmed: () => {
      safetyStopConfirmed = true;
      logger.info(`Serial safety recovery: stop acknowledged for ${gatewayMachineId}; operator resume required.`);
    },
    failed: err => logger.error(`Serial safety recovery: stop was not confirmed for ${gatewayMachineId}; physical state is unknown:`, err.message)
  });

  portInstance.open(async (err) => {
    if (err) {
      logger.warn(`Serial: Failed to open port ${portPath}: ${err.message}. Retrying in 5 seconds...`);
      scheduleReconnect(portPath, baudRate);
      try {
        await withMachineLock(gatewayMachineId, () => handleStatusMessage(gatewayMachineId, "Not Connected"));
      } catch (statusError) {
        logger.error('Serial: Failed to record disconnected status:', statusError.message);
      }
      return;
    }
    logger.info(`✅ Serial: Port ${portPath} opened successfully.`);
    stopClockSync = startPiClockSync(openedPort, () => portInstance === openedPort, {
      onRoundTrip: async ({ rttMs, ntpUncertaintyMs, v2Evidence, bootId, syncId, trustedUtcMs, anchorMonoMs, sentMonotonic }) => {
        if (process.env.NODE_ENV === 'production' && v2Evidence && acceptedProductionPolicy) {
          const established = await noteProductionClockReady(db, { machineId: gatewayMachineId, bootId, syncId, trustedUtcMs,
            isCurrent: () => portInstance === openedPort && openedPort.isOpen && !!acceptedProductionPolicy });
          if (!established) throw new Error('Clock coverage could not be established');
          clearExternalClockIncident(gatewayMachineId);
        }
        if (v2Evidence) noteLiveClockAnchor(gatewayMachineId, { bootId, syncId, anchorMonoMs, sentMonotonic });
        logger.debug(`Clock round trip for ${gatewayMachineId}: ${rttMs.toFixed(1)}ms, NTP estimate ${ntpUncertaintyMs}ms; event time still unverified`);
      },
      onInvalid: reason => {
        const hadSession = invalidateProductionClockCoverage(reason);
        if (process.env.NODE_ENV === 'production' && !hadSession && process.env.PULSE_V2_PRODUCTION_ENABLE === 'true')
          void recordExternalClockIncident(db, gatewayMachineId, reason).catch(error => logger.warn(`Clock incident persistence failed: ${error.message}`));
      },
      persistEvidence: async evidence => {
        if (db.isMock) throw new Error('Clock evidence requires durable MySQL');
        if (process.env.NODE_ENV === 'production') {
          const policy = await productionPulsePolicy(db, gatewayMachineId);
          // Record observed firmware independently of acceptance. This does not
          // open production clock coverage or confirm a trusted event timestamp.
          // Missing/invalid hello identity remains null; never backfill old rows.
          if (!policy && !acceptedProductionPolicy && v2Negotiated &&
              process.env.PULSE_V2_EVENT_INGEST_ENABLE === 'true') {
            await db.query('INSERT INTO v2_clock_sync_evidence (sync_id,machine_id,boot_id,sent_utc_ms,anchor_monotonic_ms,ntp_uncertainty_ms,round_trip_ms,firmware_build_id,firmware_drift_ppm) VALUES (?,?,?,?,?,?,?,?,?)',
              [evidence.syncId, gatewayMachineId, evidence.bootId, evidence.sentUtcMs, evidence.anchorMonoMs,
                evidence.ntpUncertaintyMs, evidence.roundTripMs, observedFirmware?.firmwareBuildId ?? null,
                observedFirmware?.driftPpm ?? null]);
            return;
          }
          if (!policy || !acceptedProductionPolicy || policy.firmwareBuildId !== acceptedProductionPolicy.firmwareBuildId ||
              policy.driftPpm !== acceptedProductionPolicy.driftPpm) throw new Error('Production firmware acceptance is unavailable');
          await db.query('INSERT INTO v2_clock_sync_evidence (sync_id,machine_id,boot_id,sent_utc_ms,anchor_monotonic_ms,ntp_uncertainty_ms,round_trip_ms,firmware_build_id,firmware_drift_ppm) VALUES (?,?,?,?,?,?,?,?,?)',
            [evidence.syncId, gatewayMachineId, evidence.bootId, evidence.sentUtcMs, evidence.anchorMonoMs,
              evidence.ntpUncertaintyMs, evidence.roundTripMs, policy.firmwareBuildId, policy.driftPpm]);
          return;
        }
        await db.query('INSERT INTO v2_clock_sync_evidence (sync_id, machine_id, boot_id, sent_utc_ms, anchor_monotonic_ms, ntp_uncertainty_ms, round_trip_ms) VALUES (?, ?, ?, ?, ?, ?, ?)',
          [evidence.syncId, gatewayMachineId, evidence.bootId, evidence.sentUtcMs, evidence.anchorMonoMs, evidence.ntpUncertaintyMs, evidence.roundTripMs]);
      }
    });

    // A saved database status is not evidence of the physical interlock state. A serial
    // reconnect is a safety recovery: request the existing stop state and require an
    // authenticated operator to use the normal resume control before production resumes.
    await recovery.request();
  });

  // Receive telemetry messages
  parser.on('data', async (line) => {
    const trimmed = line.trim();
    if (!trimmed) return;

    try {
      const payload = JSON.parse(trimmed);

      if (payload.type === 'clock_sync_ack') {
        await stopClockSync.handleReply?.(payload);
        return;
      }

      if (payload.type === 'protocol_hello') {
        if (portInstance !== openedPort) return;
        // An early STOP can time out while USB is recovering. A fresh hello
        // permits a rate-limited retry, never automatic Resume.
        void recovery.request();
        remoteResumeBuild = null;
        const wasNegotiated = v2Negotiated;
        v2Negotiated = false;
        acceptedProductionPolicy = null;
        observedFirmware = observedClockIdentity(payload);
        let capabilities = { version: 2, ready: false, productionReady: false };
        if (payload.version === 2) {
          // Event ingestion only needs the durable uncertain-event archive.
          // It must remain usable before physical interlock acceptance, while
          // productionReady below remains exclusively acceptance-controlled.
          capabilities = await pulseProtocolCapabilities(db, {
            eventIngestEnabled: process.env.PULSE_V2_EVENT_INGEST_ENABLE === 'true' ||
              (['test', 'development'].includes(process.env.NODE_ENV) && process.env.PULSE_V2_ARCHIVE_TEST === 'true')
          });
        }
        if (payload.version === 2 && process.env.NODE_ENV === 'production') {
          const negotiated = await negotiateProductionPulse(db, gatewayMachineId, payload);
          if (negotiated.policy) {
            acceptedProductionPolicy = negotiated.policy;
            capabilities = negotiated.capabilities;
          }
        }
        if (process.env.NODE_ENV === 'production' && wasNegotiated && !capabilities.ready) invalidateProductionClockCoverage();
        if (portInstance === openedPort && openedPort.isOpen) {
          v2Negotiated = capabilities.ready;
          openedPort.write(JSON.stringify({ command: 'protocol_capabilities', ...capabilities }) + '\n');
          remoteResumeBuild = capabilities.productionReady ? acceptedProductionPolicy?.firmwareBuildId ?? null : null;
          if (!wasNegotiated && v2Negotiated) stopClockSync.syncNow?.();
        }
        return;
      }

      if (payload.type === 'pulse_event') {
        if (!v2Negotiated) {
          logger.warn(`Serial v2 pulse rejected before negotiation for ${gatewayMachineId}`);
          return;
        }
        try {
          await withMachineLock(gatewayMachineId, () => deliverV2Pulse({ db, machineId: gatewayMachineId, event: payload, negotiated: v2Negotiated,
            onCommitted: ({ inserted }) => {
              if (process.env.PULSE_V2_LIVE_WATCHDOG_ENABLE === 'true') {
                noteCommittedLivePulse(gatewayMachineId, payload, inserted,
                  { maxRatePpm: Number(process.env.PULSE_V2_LIVE_CLOCK_MAX_RATE_PPM) });
              }
            },
            send: (ack) => new Promise((resolve, reject) => {
              if (portInstance !== openedPort || !openedPort.isOpen) return reject(new Error('Serial disconnected before ACK'));
              openedPort.write(JSON.stringify(ack) + '\n', (error) => error ? reject(error) : resolve());
            })
          }));
          if (v2BroadcastCallback) {
            const [rows] = await db.query("SELECT COUNT(*) AS count FROM uncertain_pulse_events u WHERE u.machine_id=? AND u.resolution='uncertain' AND NOT EXISTS (SELECT 1 FROM pulses p WHERE p.event_id=u.event_id)", [gatewayMachineId]);
            v2BroadcastCallback({ type: 'V2_UNCERTAIN_PULSE', machineId: gatewayMachineId, provisional_count: Number(rows[0]?.count || 0) });
          }
        } catch (error) {
          logger.error(`Serial v2 pulse not acknowledged for ${gatewayMachineId}:`, error.message);
        }
        return;
      }

      if (payload.type === 'storage_health') {
        logger.info(`Serial storage health for ${gatewayMachineId}: pending=${payload.pending} capacity=${payload.capacity} errors=${payload.errors} ready_overflow=${payload.ready_overflow} watchdog_errors=${payload.watchdog_errors ?? 'unknown'}`);
        return;
      }
      if (payload.type === 'error') {
        logger.error(`Serial device error for ${gatewayMachineId}:`, payload);
        return;
      }

      // If it is a log confirmation message from the ESP32
      if (payload.type === 'log') {
        logger.debug(`📠 Serial: [ESP32 LOG] ${payload.message}`);
        return;
      }

      // If it is an acknowledgement
      if (payload.type === 'ack') {
        const command = payload.command;
        const pending = pendingAcks.get(command);
        if (pending && payload.status === 'success' && pending.id === payload.id && portInstance === openedPort) {
          clearTimeout(pending.timeout);
          pendingAcks.delete(command);
          logger.info(`✅ Serial: Command "${command}" acknowledged by ESP32.`);
          pending.resolve(payload);
        }
        return;
      }

      // Liveness-only signal, decoupled from production entirely - see handleHeartbeatMessage()
      // for why this must never touch status/counts. Logged at debug (not info) since it arrives
      // every ~5s and would otherwise flood the log with zero informational content per line.
      if (payload.type === 'heartbeat') {
        logger.debug(`💓 Serial: Heartbeat received from ${gatewayMachineId}`);
        await handleHeartbeatMessage(gatewayMachineId);
        return;
      }

      if (payload.type === 'pulse') {
        if (v2Negotiated) {
          logger.error(`Serial legacy pulse rejected during v2 session for ${gatewayMachineId}`);
          return;
        }
        const cycleTime = parseFloat(payload.cycleTime || 15);
        logger.info(`🔩 Serial: Pulse received (cycleTime=${cycleTime}s) - recording production count for ${gatewayMachineId}`);
        // Direct integration: 1 pulse = 1 production count. Locked per-machine so a burst of
        // buffered serial lines (the readline parser can emit several 'data' events synchronously
        // for one buffered chunk) can never race a still-in-flight handler for the same machine -
        // matches every other entry point into handlePulseMessage/handleStatusMessage.
        await withMachineLock(gatewayMachineId, () => handlePulseMessage(gatewayMachineId, { cycleTime, isGood: true }));
      } else if (payload.type === 'status') {
        const status = payload.status;
        const dataPolicy = await productionPulsePolicy(db, gatewayMachineId);
        if (dataPolicy?.interlockValidated === false) {
          logger.debug(`Serial isolated permit state for ${gatewayMachineId}: ${status}; production activity is event-derived.`);
          return;
        }
        logger.info(`🔌 Serial: Status telemetry -> "${status}" for ${gatewayMachineId}`);
        await withMachineLock(gatewayMachineId, () => handleStatusMessage(gatewayMachineId, status));
      } else {
        logger.debug(`🔌 Serial: Received unrecognized telemetry ->`, payload);
      }
    } catch (err) {
      logger.warn(`Serial: Failed to parse line: "${trimmed}" - Error: ${err.message}`);
    }
  });

  // Handle port close
  portInstance.on('close', async () => {
    if (portInstance === openedPort) clearLivePulseEvidence(gatewayMachineId);
    if (portInstance === openedPort) invalidateProductionClockCoverage();
    stopClockSync();
    safetyStopConfirmed = false;
    logger.warn(`Serial: Port ${portPath} closed. Attempting reconnect in 5 seconds...`);
    scheduleReconnect(portPath, baudRate);
    try {
      await withMachineLock(gatewayMachineId, () => handleStatusMessage(gatewayMachineId, "Not Connected"));
    } catch (statusError) {
      logger.error('Serial: Failed to record disconnected status:', statusError.message);
    }
  });

  // Handle port errors
  portInstance.on('error', (err) => {
    if (portInstance === openedPort) clearLivePulseEvidence(gatewayMachineId);
    if (portInstance === openedPort) invalidateProductionClockCoverage();
    logger.error(`Serial Error on port ${portPath}:`, err.message);
  });
}

/**
 * Sends a command to the ESP32 over serial (e.g. "resume" or "stop")
 * Returns a Promise that resolves when the ESP32 acknowledges the command.
 */
export async function sendSerialCommand(machineId, command, deadlineOptions = null) {
  const isEdgeGateway = process.env.IS_EDGE_GATEWAY === 'true';
  if (!isEdgeGateway) {
    throw new Error('Machine command unavailable on central server; use the machine gateway operator terminal');
  }
  if (command === 'resume') {
    const policy = await physicalControlPolicy(db, machineId);
    if (!policy || policy.firmwareBuildId !== remoteResumeBuild) {
      throw new Error('Machine control is disabled pending mandatory interlock acceptance');
    }
  }

  if (machineId !== getGatewayMachineId()) {
    return Promise.reject(new Error(`Machine ${machineId} is not the machine wired to this gateway (GATEWAY_MACHINE_ID=${getGatewayMachineId()})`));
  }

  if (!portInstance || !portInstance.isOpen) {
    return Promise.reject(new Error('Serial port is not open'));
  }

  if (command === 'resume' && !safetyStopConfirmed) {
    return Promise.reject(new Error('Safety recovery stop is not confirmed; operator resume is unavailable'));
  }

  if (deadlineOptions && (typeof deadlineOptions.monotonic !== 'function' || deadlineOptions.monotonic() >= deadlineOptions.deadline)) {
    throw new Error('Gateway command deadline expired before serial write');
  }

  return new Promise((resolve, reject) => {
    // If there is already a pending command of this type, reject it first
    const existing = pendingAcks.get(command);
    if (existing) {
      clearTimeout(existing.timeout);
      existing.reject(new Error(`Superceded by new "${command}" command`));
      pendingAcks.delete(command);
    }

    const id = deadlineOptions?.id;
    if (deadlineOptions && !/^[a-f0-9]{32}$/.test(id || '')) return reject(new Error('Invalid command receipt ID'));
    const payload = JSON.stringify(id ? { command: 'remote_' + command, id } : { command });
    
    const timeout = setTimeout(() => {
      pendingAcks.delete(command);
      reject(new Error(`Timeout waiting for ESP32 acknowledgement for command: ${command}`));
    }, 2000);

    pendingAcks.set(command, { resolve, reject, timeout, id });

    portInstance.write(payload + '\n', (err) => {
      if (err) {
        clearTimeout(timeout);
        pendingAcks.delete(command);
        reject(new Error(`Failed to write to serial port: ${err.message}`));
      } else {
        logger.info(`🔌 Serial: Sent control command ->`, payload);
      }
    });
  });
}

/**
 * Schedules a reconnection attempt
 */
function scheduleReconnect(portPath, baudRate) {
  if (!reconnectTimer) {
    reconnectTimer = setTimeout(() => {
      connectSerial(portPath, baudRate);
    }, 5000);
  }
}
