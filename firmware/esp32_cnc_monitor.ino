#include "pulse_state_machine.h"
#include "journal_recovery.h"
#include "pulse_protocol.h"
#include "driver/gpio.h"
#include "esp_timer.h"
#include "esp_system.h"
#include "esp_task_wdt.h"
#include <LittleFS.h>

// Archival v2 is a bench-only mode until productionReady is implemented end-to-end.
// A production build must not opt in to this mode.
#ifndef PULSE_V2_ARCHIVE_TEST
#define PULSE_V2_ARCHIVE_TEST 0
#endif
#ifndef PULSE_V2_PRODUCTION
#define PULSE_V2_PRODUCTION 0
#endif
#if PULSE_V2_ARCHIVE_TEST && PULSE_V2_PRODUCTION
#error "Archive testing and production v2 are mutually exclusive"
#endif
#define PULSE_V2_ENABLED (PULSE_V2_ARCHIVE_TEST || PULSE_V2_PRODUCTION)
// Zero means no approved oscillator drift bound: all event times remain uncertain.
#ifndef PULSE_CLOCK_DRIFT_PPM
#define PULSE_CLOCK_DRIFT_PPM 0
#endif
#ifndef PULSE_VALIDATED_CLOCK_DRIFT_PPM
#define PULSE_VALIDATED_CLOCK_DRIFT_PPM 0
#endif
#if PULSE_V2_PRODUCTION && PULSE_CLOCK_DRIFT_PPM != 0
#error "Test-only drift is forbidden in production v2 firmware"
#endif
#if PULSE_V2_PRODUCTION && (PULSE_VALIDATED_CLOCK_DRIFT_PPM < 0 || PULSE_VALIDATED_CLOCK_DRIFT_PPM > 1000000)
#error "Invalid validated drift bound"
#endif
#if PULSE_V2_PRODUCTION
#define PULSE_EVENT_DRIFT_PPM PULSE_VALIDATED_CLOCK_DRIFT_PPM
#else
#define PULSE_EVENT_DRIFT_PPM PULSE_CLOCK_DRIFT_PPM
#endif
#ifndef PULSE_FIRMWARE_BUILD_ID
#define PULSE_FIRMWARE_BUILD_ID "unvalidated"
#endif
bool v2ArchiveReady = false;
bool v2ProductionReady = false;
uint32_t lastProtocolHello = 0;

// --- Configuration ---
const char* machine_id = "1313"; // Machine ID matching database (1313 ACE CNC SUPER JOBBER)

// --- Pin Definitions ---
const int PIN_PULSE = 4;   // GPIO 4 - Cycle Finish Relay NO Contact (Pulls to 3.3V when closed)
const int PIN_RUN_ENABLE = 27; // GPIO 27 - Output to CNC Interlock Relay Coil (Safer than GPIO 12 bootstrapping pin)

// --- Debounce & Timing Variables ---
unsigned long lastCycleStart = 0;
portMUX_TYPE cycleMux = portMUX_INITIALIZER_UNLOCKED;

// --- Connectivity Heartbeat ---
// Sent independently of Cycle Complete pulses - a machine can legitimately go several minutes
// between pulses (measuring, tool change, program hold, long cycle, load/unload) while staying
// fully connected the whole time. The heartbeat is the ONLY signal the backend's watchdog uses
// to judge ESP32<->Pi connectivity (see watchdogService.js) - keeping it on its own fast, fixed
// interval, unrelated to what the machine is actually doing, is what makes that possible.
unsigned long lastHeartbeatSent = 0;
const unsigned long HEARTBEAT_INTERVAL = 5000; // 5 seconds

struct PulseEdge { uint32_t at; bool high; };
struct PulseNotice { uint32_t at; float cycleTime; uint64_t utcMilliseconds;
#if PULSE_V2_ENABLED
  uint8_t bootId[16]; uint8_t syncId[16]; uint64_t monotonic64Ms; uint32_t uncertaintyMs;
#endif
};
portMUX_TYPE clockMux = portMUX_INITIALIZER_UNLOCKED;
uint64_t clockUtcMs = 0;
uint64_t clockMonoMs = 0;
uint64_t pendingClockUtcMs = 0;
uint64_t pendingClockMonoMs = 0;
uint32_t pendingClockNonce = 0;
bool pendingClockValid = false;
#if PULSE_V2_ENABLED
uint8_t bootId[16] = {};
uint8_t pendingSyncId[16] = {};
uint8_t confirmedSyncId[16] = {};
uint32_t confirmedBaseUncertainty = UINT32_MAX;
#endif
QueueHandle_t edgeQueue = nullptr;
QueueHandle_t pulseQueue = nullptr;
QueueHandle_t readyQueue = nullptr;
SemaphoreHandle_t journalMutex = nullptr;
bool journalHealthy = false; // Protected by journalMutex.
PulseStateMachine detector;
portMUX_TYPE overflowMux = portMUX_INITIALIZER_UNLOCKED;
volatile uint32_t edgeOverflow = 0;
volatile uint32_t pulseOverflow = 0;
volatile uint32_t storageErrors = 0;
volatile uint32_t readyOverflow = 0;
volatile uint32_t watchdogErrors = 0;
volatile uint32_t pendingEvents = 0;
constexpr uint32_t EVENT_CAPACITY = 1024;
#if PULSE_V2_PRODUCTION
// Production events never share the archival-test or legacy journal.
constexpr const char* EVENT_PATH = "/pulse-v2-prod.bin";
constexpr const char* EVENT_BACKUP = "/pulse-v2-prod-backup.bin";
constexpr const char* EVENT_TEMP = "/pulse-v2-prod-temp.bin";
constexpr const char* EVENT_META = "/pulse-v2-prod-meta.bin";
constexpr const char* EVENT_META_TEMP = "/pulse-v2-prod-meta-tmp.bin";
#elif PULSE_V2_ARCHIVE_TEST
// New layout uses new files; earlier v2-test and legacy journals stay quarantined.
constexpr const char* EVENT_PATH = "/pulse-v2-evidence.bin";
constexpr const char* EVENT_BACKUP = "/pulse-v2-evidence-backup.bin";
constexpr const char* EVENT_TEMP = "/pulse-v2-evidence-temp.bin";
constexpr const char* EVENT_META = "/pulse-v2-evidence-meta.bin";
constexpr const char* EVENT_META_TEMP = "/pulse-v2-evidence-meta-tmp.bin";
#else
constexpr const char* EVENT_PATH = "/pulse-events.bin";
#endif

// Append-only records: no deletion occurs until a future acknowledged protocol.
// Timestamp is explicitly unknown; monotonic time alone is not wall-clock time.
struct StoredPulse {
  uint32_t magic;
  uint8_t id[16];
  uint32_t monotonicMs;
  float cycleTime;
  uint64_t utcMilliseconds;
#if PULSE_V2_ENABLED
  uint8_t bootId[16]; uint8_t syncId[16]; uint64_t monotonic64Ms; uint32_t uncertaintyMs;
#endif
  uint32_t checksum;
};

uint32_t eventChecksum(const StoredPulse& event) {
  const uint8_t* data = reinterpret_cast<const uint8_t*>(&event);
  uint32_t hash = 2166136261u;
  for (size_t i = 0; i < offsetof(StoredPulse, checksum); ++i) hash = (hash ^ data[i]) * 16777619u;
  return hash;
}

#if PULSE_V2_ENABLED
char pendingV2Id[33] = {};
bool pendingV2Acknowledged = false;
uint32_t v2ReadOffset = 0;
uint32_t lastV2Send = 0;
void formatEventId(const uint8_t* id, char* output) {
  static const char hex[] = "0123456789abcdef";
  for (size_t i = 0; i < 16; ++i) { output[i * 2] = hex[id[i] >> 4]; output[i * 2 + 1] = hex[id[i] & 15]; }
  output[32] = '\0';
}
bool parseHexId(const char* line, const char* field, uint8_t* out) {
  const char* p = strstr(line, field);
  if (!p) return false;
  p += strlen(field);
  for (size_t i = 0; i < 16; ++i) {
    char a = p[i * 2];
    if (!a) return false;
    char b = p[i * 2 + 1];
    if (!b) return false;
    int x = a >= '0' && a <= '9' ? a - '0' : a >= 'a' && a <= 'f' ? a - 'a' + 10 : -1;
    int y = b >= '0' && b <= '9' ? b - '0' : b >= 'a' && b <= 'f' ? b - 'a' + 10 : -1;
    if (x < 0 || y < 0) return false;
    out[i] = static_cast<uint8_t>((x << 4) | y);
  }
  return p[32] == '"';
}
#endif

void storageFailure() {
  portENTER_CRITICAL(&overflowMux);
  ++storageErrors;
  portEXIT_CRITICAL(&overflowMux);
}

#if PULSE_V2_ENABLED
uint32_t compactCheck(const CompactMetadata& m) {
  return m.magic ^ m.originalBytes ^ m.prefixBytes ^ 0x91ed9ab7u;
}
bool readCompactMetadata(CompactMetadata& m) {
  File f = LittleFS.open(EVENT_META, FILE_READ);
  if (!f || f.size() != sizeof(m) || f.read(reinterpret_cast<uint8_t*>(&m), sizeof(m)) != sizeof(m)) return false;
  return m.magic == 0x434d5032 && m.check == compactCheck(m) && m.prefixBytes > 0 &&
         m.prefixBytes <= m.originalBytes && m.originalBytes % sizeof(StoredPulse) == 0 &&
         m.prefixBytes % sizeof(StoredPulse) == 0;
}
// The replacement must be an exact suffix of the original. This makes recovery
// fail closed if the replacement is incomplete or contains unexpected bytes.
bool replacementIsSuffix(const CompactMetadata& metadata) {
  File original = LittleFS.open(EVENT_BACKUP, FILE_READ);
  File replacement = LittleFS.open(EVENT_PATH, FILE_READ);
  if (!original || !replacement || original.size() != metadata.originalBytes ||
      replacement.size() != metadata.originalBytes - metadata.prefixBytes) return false;
  if (replacement.size() && !original.seek(metadata.prefixBytes)) return false;
  while (replacement.available()) {
    uint8_t a[128], b[128];
    size_t n = replacement.read(b, sizeof(b));
    if (!n || original.read(a, n) != n || memcmp(a, b, n) != 0) return false;
  }
  return true;
}

bool recoverCompaction() {
  const bool active = LittleFS.exists(EVENT_PATH), backup = LittleFS.exists(EVENT_BACKUP);
  CompactMetadata metadata;
  const bool valid = backup && active && readCompactMetadata(metadata);
  const bool matches = valid && replacementIsSuffix(metadata);
  const auto action = journalRecoveryDecision(active, backup, LittleFS.exists(EVENT_TEMP),
    LittleFS.exists(EVENT_META), LittleFS.exists(EVENT_META_TEMP), valid, matches);
  if (action == JournalRecoveryAction::preserve_ambiguous) return false;
  if (action == JournalRecoveryAction::restore_backup && !LittleFS.rename(EVENT_BACKUP, EVENT_PATH)) return false;
  if (action == JournalRecoveryAction::verify_replacement && !LittleFS.remove(EVENT_BACKUP)) return false;
  // A temporary file is only a copy: the active file remains authoritative.
  if (LittleFS.exists(EVENT_TEMP) && !LittleFS.remove(EVENT_TEMP)) return false;
  if (LittleFS.exists(EVENT_META) && !LittleFS.remove(EVENT_META)) return false;
  if (LittleFS.exists(EVENT_META_TEMP) && !LittleFS.remove(EVENT_META_TEMP)) return false;
  return true;
}

// Caller owns journalMutex. On any failure the append path is disabled until
// recoverCompaction has restored a single authoritative journal.
bool compactAcknowledged(uint32_t prefixBytes) {
  if (!prefixBytes || prefixBytes % sizeof(StoredPulse) ||
      LittleFS.exists(EVENT_BACKUP) || LittleFS.exists(EVENT_TEMP) ||
      LittleFS.exists(EVENT_META) || LittleFS.exists(EVENT_META_TEMP)) return false;
  File original = LittleFS.open(EVENT_PATH, FILE_READ);
  if (!original || prefixBytes > original.size() || !original.seek(prefixBytes)) return false;
  const size_t expected = original.size() - prefixBytes;
  File replacement = LittleFS.open(EVENT_TEMP, FILE_WRITE);
  if (!replacement) return false;
  size_t copied = 0;
  uint8_t buffer[256];
  while (original.available()) {
    size_t n = original.read(buffer, sizeof(buffer));
    if (!n || replacement.write(buffer, n) != n) { replacement.close(); original.close(); return false; }
    copied += n;
  }
  replacement.flush(); replacement.close(); original.close();
  if (copied != expected) return false;
  CompactMetadata metadata = { 0x434d5032, static_cast<uint32_t>(expected + prefixBytes), prefixBytes, 0 };
  metadata.check = compactCheck(metadata);
  File manifest = LittleFS.open(EVENT_META_TEMP, FILE_WRITE);
  if (!manifest || manifest.write(reinterpret_cast<const uint8_t*>(&metadata), sizeof(metadata)) != sizeof(metadata)) return false;
  manifest.flush(); manifest.close();
  if (!LittleFS.rename(EVENT_META_TEMP, EVENT_META)) return false;
  CompactMetadata verified;
  if (!readCompactMetadata(verified) || memcmp(&metadata, &verified, sizeof(metadata)) != 0) return false;
  if (!LittleFS.rename(EVENT_PATH, EVENT_BACKUP)) return false;
  if (!LittleFS.rename(EVENT_TEMP, EVENT_PATH)) return false;
  File check = LittleFS.open(EVENT_PATH, FILE_READ);
  if (!check || check.size() != expected) return false;
  check.close();
  if (!replacementIsSuffix(metadata)) return false;
  if (!LittleFS.remove(EVENT_BACKUP)) return false;
  return LittleFS.remove(EVENT_META);
}
#endif

bool recoverEvents() {
  if (!LittleFS.begin(false)) return false; // Never format existing records automatically.
#if PULSE_V2_ENABLED
  if (!recoverCompaction()) return false;
#endif
  if (!LittleFS.exists(EVENT_PATH)) return true;
  File file = LittleFS.open(EVENT_PATH, FILE_READ);
  if (!file) return false;
  uint32_t count = 0;
  StoredPulse record;
  while (file.available()) {
    if (file.read(reinterpret_cast<uint8_t*>(&record), sizeof(record)) != sizeof(record) ||
        record.magic != 0x50554c53 || record.checksum != eventChecksum(record)) {
      file.close();
      return false; // Preserve corrupt/truncated data for recovery; do not append to it.
    }
    ++count;
  }
  file.close();
  portENTER_CRITICAL(&overflowMux);
  pendingEvents = count;
  portEXIT_CRITICAL(&overflowMux);
  return true;
}

void pulseStorageTask(void*) {
  xSemaphoreTake(journalMutex, portMAX_DELAY);
  bool available = recoverEvents();
  journalHealthy = available;
  xSemaphoreGive(journalMutex);
  if (!available) storageFailure();
  PulseNotice notice;
  for (;;) {
    if (xQueueReceive(pulseQueue, &notice, portMAX_DELAY) != pdTRUE) continue;
    StoredPulse record = {};
    record.magic = 0x50554c53;
    esp_fill_random(record.id, sizeof(record.id));
    record.monotonicMs = notice.at;
    record.cycleTime = notice.cycleTime;
    record.utcMilliseconds = notice.utcMilliseconds;
#if PULSE_V2_ENABLED
    memcpy(record.bootId, notice.bootId, sizeof(record.bootId));
    memcpy(record.syncId, notice.syncId, sizeof(record.syncId));
    record.monotonic64Ms = notice.monotonic64Ms;
    record.uncertaintyMs = notice.uncertaintyMs;
#endif
    record.checksum = eventChecksum(record);
    for (;;) {
      if (!available) { vTaskDelay(pdMS_TO_TICKS(5000)); xSemaphoreTake(journalMutex, portMAX_DELAY); available = recoverEvents(); journalHealthy = available; xSemaphoreGive(journalMutex); if (!available) storageFailure(); continue; }
      xSemaphoreTake(journalMutex, portMAX_DELAY);
      if (!journalHealthy) { available = false; xSemaphoreGive(journalMutex); continue; }
      uint32_t pending;
      portENTER_CRITICAL(&overflowMux); pending = pendingEvents; portEXIT_CRITICAL(&overflowMux);
      if (pending >= EVENT_CAPACITY) { xSemaphoreGive(journalMutex); storageFailure(); vTaskDelay(pdMS_TO_TICKS(5000)); continue; }
      File file = LittleFS.open(EVENT_PATH, FILE_APPEND);
      if (!file) { xSemaphoreGive(journalMutex); storageFailure(); vTaskDelay(pdMS_TO_TICKS(5000)); continue; }
      size_t written = file.write(reinterpret_cast<const uint8_t*>(&record), sizeof(record));
      file.flush();
      file.close();
      if (written != sizeof(record)) {
        // A partial record cannot safely be retried by appending. Preserve the journal.
        available = false;
        journalHealthy = false;
        xSemaphoreGive(journalMutex);
        storageFailure();
        continue;
      }
      portENTER_CRITICAL(&overflowMux); ++pendingEvents; portEXIT_CRITICAL(&overflowMux);
      xSemaphoreGive(journalMutex);
      // Legacy delivery is at-most-once per boot and has no ACK; retained records are
      // not replayed until the Pi can deduplicate them by ID.
#if !PULSE_V2_ENABLED
      if (xQueueSend(readyQueue, &notice, 0) != pdTRUE) {
        portENTER_CRITICAL(&overflowMux); ++readyOverflow; portEXIT_CRITICAL(&overflowMux);
      }
#endif
      break;
    }
  }
}

void IRAM_ATTR pulseEdgeISR() {
  PulseEdge edge = { static_cast<uint32_t>(esp_timer_get_time() / 1000),
                     gpio_get_level(GPIO_NUM_4) != 0 };
  BaseType_t wake = pdFALSE;
  if (xQueueSendFromISR(edgeQueue, &edge, &wake) != pdTRUE) {
    portENTER_CRITICAL_ISR(&overflowMux);
    ++edgeOverflow;
    portEXIT_CRITICAL_ISR(&overflowMux);
  }
  if (wake) portYIELD_FROM_ISR();
}

void queueAccepted(PulseStateMachine::Result result) {
  if (!result.accepted) return;
  portENTER_CRITICAL(&cycleMux);
  float cycleTime = static_cast<uint32_t>(result.at - lastCycleStart) / 1000.0f;
  lastCycleStart = result.at;
  portEXIT_CRITICAL(&cycleMux);
  if (cycleTime > 3600.0f) cycleTime = 15.0f;
  const uint64_t monoNow = static_cast<uint64_t>(esp_timer_get_time() / 1000);
  const uint32_t age = static_cast<uint32_t>(static_cast<uint32_t>(monoNow) - result.at);
  uint64_t utc = 0;
  PulseNotice notice = {};
  notice.at = result.at; notice.cycleTime = cycleTime;
#if PULSE_V2_ENABLED
  memcpy(notice.bootId, bootId, sizeof(notice.bootId));
  notice.monotonic64Ms = monoNow >= age ? monoNow - age : 0;
  notice.uncertaintyMs = UINT32_MAX;
#endif
  portENTER_CRITICAL(&clockMux);
  // Do not extrapolate a pulse that predates synchronization or one delayed by
  // an ambiguous timer wrap. UTC includes unmeasured serial latency and remains
  // an uncertain candidate until a time-quality protocol is implemented.
  if (clockUtcMs && age <= 60000 && monoNow >= age && monoNow - age >= clockMonoMs &&
      monoNow - clockMonoMs <= 86400000ULL) {
    utc = clockUtcMs + (monoNow - age - clockMonoMs);
  }
#if PULSE_V2_ENABLED
  if (utc && confirmedBaseUncertainty != UINT32_MAX && notice.monotonic64Ms >= clockMonoMs) {
    memcpy(notice.syncId, confirmedSyncId, sizeof(notice.syncId));
    if (PULSE_EVENT_DRIFT_PPM > 0 && PULSE_EVENT_DRIFT_PPM <= 1000000) {
      uint64_t bound = static_cast<uint64_t>(confirmedBaseUncertainty) +
        ((notice.monotonic64Ms - clockMonoMs) * PULSE_EVENT_DRIFT_PPM + 999999) / 1000000;
      if (bound < UINT32_MAX) notice.uncertaintyMs = static_cast<uint32_t>(bound);
    }
  }
#endif
  notice.utcMilliseconds = utc;
  portEXIT_CRITICAL(&clockMux);
  if (xQueueSend(pulseQueue, &notice, 0) != pdTRUE) {
    portENTER_CRITICAL(&overflowMux);
    ++pulseOverflow;
    portEXIT_CRITICAL(&overflowMux);
  }
}

void pulseCaptureTask(void*) {
  // Supervise the task's progress, never the duration of either GPIO level.
  // Respect an already configured system watchdog; initialize only if absent.
  esp_task_wdt_config_t config = {};
  config.timeout_ms = 10000;
  config.idle_core_mask = 0;
  config.trigger_panic = true;
  esp_err_t initResult = esp_task_wdt_init(&config);
  const bool initialized = initResult == ESP_OK || initResult == ESP_ERR_INVALID_STATE;
  const bool registered = initialized && esp_task_wdt_add(nullptr) == ESP_OK;
  if (!registered) {
    portENTER_CRITICAL(&overflowMux); ++watchdogErrors; portEXIT_CRITICAL(&overflowMux);
  }
  for (;;) {
    PulseEdge edge;
    if (xQueueReceive(edgeQueue, &edge, pdMS_TO_TICKS(5)) == pdTRUE) {
      queueAccepted(detector.edge(edge.high, edge.at));
    } else {
      queueAccepted(detector.advance(static_cast<uint32_t>(esp_timer_get_time() / 1000)));
    }
    if (registered && esp_task_wdt_reset() != ESP_OK) {
      portENTER_CRITICAL(&overflowMux); ++watchdogErrors; portEXIT_CRITICAL(&overflowMux);
    }
  }
}

// Character buffer for incoming serial command lines
char rxBuffer[256];
size_t rxIndex = 0;

void sendCurrentStatus() {
  int runEnableVal = digitalRead(PIN_RUN_ENABLE);
  // Status is authoritative from the interlock relay we ourselves drive - no separate
  // physical "is it actually running" sensing.
  const char* statusStr = (runEnableVal == HIGH) ? "Running" : "Stopped";

  // Output JSON formatted telemetry over Serial
  Serial.print("{\"type\":\"status\",\"status\":\"");
  Serial.print(statusStr);
  Serial.println("\"}");
}

/**
 * Parses received C-string commands using safe static comparisons
 */
void parseCommand(const char* line) {
  if (strstr(line, "\"command\":\"clock_sync\"") != NULL) {
    const char* value = strstr(line, "\"utcMs\":");
    if (value) {
      char* end = nullptr;
      const uint64_t utc = strtoull(value + 8, &end, 10);
      if (end != value + 8 && utc >= 1577836800000ULL && utc < 4102444800000ULL) {
        const uint64_t mono = static_cast<uint64_t>(esp_timer_get_time() / 1000);
        const char* nonce = strstr(line, "\"nonce\":");
        if (nonce) {
          char* nonceEnd = nullptr;
          const unsigned long sequence = strtoul(nonce + 8, &nonceEnd, 10);
          if (nonceEnd != nonce + 8 && (*nonceEnd == ',' || *nonceEnd == '}')) {
#if PULSE_V2_ENABLED
            uint8_t syncId[16];
            if (!parseHexId(line, "\"syncId\":\"", syncId)) return;
#endif
            portENTER_CRITICAL(&clockMux);
            pendingClockUtcMs = utc; pendingClockMonoMs = mono;
            pendingClockNonce = static_cast<uint32_t>(sequence); pendingClockValid = true;
#if PULSE_V2_ENABLED
            memcpy(pendingSyncId, syncId, sizeof(syncId));
#endif
            portEXIT_CRITICAL(&clockMux);
#if PULSE_V2_ENABLED
            char bootHex[33], syncHex[33];
            formatEventId(bootId, bootHex); formatEventId(syncId, syncHex);
            Serial.printf("{\"type\":\"clock_sync_ack\",\"nonce\":%lu,\"bootId\":\"%s\",\"syncId\":\"%s\",\"anchorMonoMs\":%llu}\r\n",
              sequence, bootHex, syncHex, static_cast<unsigned long long>(mono));
#else
            Serial.printf("{\"type\":\"clock_sync_ack\",\"nonce\":%lu}\r\n", sequence);
#endif
          }
        }
      }
    }
    return;
  }
  if (strstr(line, "\"command\":\"clock_confirm\"") != NULL) {
    const char* value = strstr(line, "\"nonce\":");
    if (value) {
      char* end = nullptr;
      const unsigned long sequence = strtoul(value + 8, &end, 10);
      if (end != value + 8 && (*end == ',' || *end == '}')) {
#if PULSE_V2_ENABLED
        uint8_t syncId[16];
        const char* rttField = strstr(line, "\"roundTripMs\":");
        const char* ntpField = strstr(line, "\"ntpUncertaintyMs\":");
        if (!parseHexId(line, "\"syncId\":\"", syncId) || !rttField || !ntpField) return;
        char *rttEnd = nullptr, *ntpEnd = nullptr;
        unsigned long rtt = strtoul(rttField + 14, &rttEnd, 10);
        unsigned long ntp = strtoul(ntpField + 19, &ntpEnd, 10);
        if (rttEnd == rttField + 14 || ntpEnd == ntpField + 19 ||
            (*rttEnd != ',' && *rttEnd != '}') || (*ntpEnd != ',' && *ntpEnd != '}') ||
            rtt > 5000 || ntp > 10000) return;
#endif
        portENTER_CRITICAL(&clockMux);
        if (pendingClockValid && pendingClockNonce == static_cast<uint32_t>(sequence)) {
#if PULSE_V2_ENABLED
          if (memcmp(syncId, pendingSyncId, sizeof(syncId)) == 0) {
            memcpy(confirmedSyncId, syncId, sizeof(syncId));
            confirmedBaseUncertainty = static_cast<uint32_t>(rtt + ntp + 100);
#endif
          clockUtcMs = pendingClockUtcMs; clockMonoMs = pendingClockMonoMs; pendingClockValid = false;
#if PULSE_V2_ENABLED
          }
#endif
        }
        portEXIT_CRITICAL(&clockMux);
      }
    }
    return;
  }
#if PULSE_V2_ENABLED
  if (strstr(line, "\"command\":\"pulse_ack\"")) {
    // The gateway emits JSON.stringify in this exact field order. Matching the
    // whole frame prevents version 20, extra fields, and embedded strings from
    // being mistaken for an acknowledgement of this event.
    if (pendingV2Id[0] && !pendingV2Acknowledged && matchesPulseAck(line, pendingV2Id)) {
      pendingV2Acknowledged = true;
      v2ReadOffset += sizeof(StoredPulse);
      pendingV2Id[0] = '\0';
    }
    return;
  }
#endif
  if (strstr(line, "\"command\":\"protocol_capabilities\"") != NULL) {
    v2ProductionReady = strcmp(line, "{\"command\":\"protocol_capabilities\",\"version\":2,\"ready\":true,\"productionReady\":true}") == 0;
    v2ArchiveReady = v2ProductionReady ||
                     strcmp(line, "{\"command\":\"protocol_capabilities\",\"version\":2,\"ready\":true,\"productionReady\":false}") == 0;
    return;
  }
  const char* remoteResume = "{\"command\":\"remote_resume\",\"id\":\"";
  const char* remoteStop = "{\"command\":\"remote_stop\",\"id\":\"";
  bool resume = strcmp(line, "{\"command\":\"resume\"}") == 0;
  bool stop = strcmp(line, "{\"command\":\"stop\"}") == 0;
  char receipt[33] = {};
  const char* prefix = strstr(line, remoteResume) == line ? remoteResume :
                       strstr(line, remoteStop) == line ? remoteStop : nullptr;
  if (prefix) {
#if !PULSE_V2_PRODUCTION
    return;
#endif
    const char* id = line;
    for (const char* p = prefix; *p; ++p) ++id;
    for (int i = 0; i < 32; ++i) {
      char c = id[i];
      if (!(c >= '0' && c <= '9') && !(c >= 'a' && c <= 'f')) return;
      receipt[i] = c;
    }
    if (strcmp(id + 32, "\"}") != 0) return;
    resume = prefix == remoteResume;
    stop = !resume;
  }
  if (resume) {
#if PULSE_V2_PRODUCTION
    if (!v2ProductionReady) {
      Serial.println("{\"type\":\"error\",\"message\":\"resume disabled pending production acceptance\"}");
      return;
    }
#endif
    digitalWrite(PIN_RUN_ENABLE, HIGH);
    Serial.println("{\"type\":\"log\",\"message\":\"CNC interlock relay energized (Run Enabled)\"}");

    // Reset cycle start timer on resume so that the next pulse calculates cycle duration correctly
    portENTER_CRITICAL(&cycleMux);
    lastCycleStart = millis();
    portEXIT_CRITICAL(&cycleMux);

    sendCurrentStatus();

    // Emit command acknowledgement
    if (receipt[0]) Serial.printf("{\"type\":\"ack\",\"command\":\"resume\",\"id\":\"%s\",\"status\":\"success\"}\r\n", receipt);
    else Serial.println("{\"type\":\"ack\",\"command\":\"resume\",\"status\":\"success\"}");
  } else if (stop) {
    digitalWrite(PIN_RUN_ENABLE, LOW);
    Serial.println("{\"type\":\"log\",\"message\":\"CNC interlock relay de-energized (Run Locked)\"}");

    sendCurrentStatus();

    // Emit command acknowledgement
    if (receipt[0]) Serial.printf("{\"type\":\"ack\",\"command\":\"stop\",\"id\":\"%s\",\"status\":\"success\"}\r\n", receipt);
    else Serial.println("{\"type\":\"ack\",\"command\":\"stop\",\"status\":\"success\"}");
  }
}

/**
 * Reads bytes from Serial asynchronously to avoid blocking the main execution loop
 */
void readSerialCommands() {
  while (Serial.available() > 0) {
    char c = Serial.read();
    
    if (c == '\n' || c == '\r') {
      if (rxIndex > 0) {
        rxBuffer[rxIndex] = '\0'; // Null terminate
        parseCommand(rxBuffer);
        rxIndex = 0; // Reset
      }
    } else {
      if (rxIndex < sizeof(rxBuffer) - 1) {
        rxBuffer[rxIndex++] = c;
      } else {
        // Buffer overflow protection: reset index to discard corrupted input
        rxIndex = 0;
      }
    }
  }
}

void setup() {
  // Initialize Serial port for USB communication at 115200 baud
  Serial.begin(115200);
  
  // Configure input pin with internal pull-down to prevent floating signal
  pinMode(PIN_PULSE, INPUT_PULLDOWN);

  // Configure run-enable output pin, starting in LOW (disabled) state for safety
  pinMode(PIN_RUN_ENABLE, OUTPUT);
  digitalWrite(PIN_RUN_ENABLE, LOW);
  
  lastCycleStart = millis();
#if PULSE_V2_ENABLED
  esp_fill_random(bootId, sizeof(bootId));
#endif
  edgeQueue = xQueueCreate(128, sizeof(PulseEdge));
  pulseQueue = xQueueCreate(128, sizeof(PulseNotice));
  readyQueue = xQueueCreate(128, sizeof(PulseNotice));
  journalMutex = xSemaphoreCreateMutex();
  // Require stable LOW after boot; an already-present part is not a new edge.
  detector.begin(gpio_get_level(GPIO_NUM_4) != 0,
                 static_cast<uint32_t>(esp_timer_get_time() / 1000));
  if (edgeQueue && pulseQueue && readyQueue && journalMutex &&
      xTaskCreate(pulseStorageTask, "pulse-storage", 4096, nullptr, 1, nullptr) == pdPASS &&
      xTaskCreate(pulseCaptureTask, "pulse-capture", 4096, nullptr, 2, nullptr) == pdPASS) {
    attachInterrupt(digitalPinToInterrupt(PIN_PULSE), pulseEdgeISR, CHANGE);
  } else {
    Serial.println("{\"type\":\"error\",\"message\":\"pulse capture initialization failed\"}");
  }
  
  // Wait a moment for Serial to initialize and send initial status
  delay(500);
  sendCurrentStatus();
}

void loop() {
  // Listen for control commands from the Edge Gateway backend
  readSerialCommands();

#if PULSE_V2_ENABLED
  // Compact only a prefix for which matching ACKs were observed this boot. The
  // separate legacy journal is never touched. Recovery may replay duplicates.
  if (v2ReadOffset >= 32 * sizeof(StoredPulse) && journalMutex && xSemaphoreTake(journalMutex, 0) == pdTRUE) {
    uint32_t prefix = v2ReadOffset;
    if (compactAcknowledged(prefix)) {
      v2ReadOffset = 0;
      portENTER_CRITICAL(&overflowMux);
      pendingEvents -= prefix / sizeof(StoredPulse);
      portEXIT_CRITICAL(&overflowMux);
    } else {
      // Resolve any interrupted replacement before allowing subsequent appends.
      journalHealthy = recoverCompaction() && recoverEvents();
      v2ReadOffset = 0;
      pendingV2Id[0] = '\0';
      pendingV2Acknowledged = false;
      storageFailure();
    }
    xSemaphoreGive(journalMutex);
  }
  if (millis() - lastProtocolHello >= 5000) {
    lastProtocolHello = millis();
#if PULSE_V2_PRODUCTION
    Serial.printf("{\"type\":\"protocol_hello\",\"version\":2,\"firmwareBuildId\":\"%s\",\"clockDriftPpm\":%lu}\r\n", PULSE_FIRMWARE_BUILD_ID, static_cast<unsigned long>(PULSE_EVENT_DRIFT_PPM));
#else
    Serial.println("{\"type\":\"protocol_hello\",\"version\":2}");
#endif
  }
  if (v2ArchiveReady && millis() - lastV2Send >= 5000) {
    lastV2Send = millis();
    if (journalMutex && xSemaphoreTake(journalMutex, 0) == pdTRUE) {
    StoredPulse record;
    size_t bytes = 0;
    File journal;
    if (journalHealthy) journal = LittleFS.open(EVENT_PATH, FILE_READ);
    if (journal) {
      if (v2ReadOffset < journal.size()) {
        if (journal.seek(v2ReadOffset)) bytes = journal.read(reinterpret_cast<uint8_t*>(&record), sizeof(record));
        else storageFailure();
      }
      journal.close();
    }
    xSemaphoreGive(journalMutex);
      if (bytes == sizeof(record) && record.magic == 0x50554c53 && record.checksum == eventChecksum(record)) {
        pendingV2Acknowledged = false;
        formatEventId(record.id, pendingV2Id);
        char bootHex[33], syncHex[33]; formatEventId(record.bootId, bootHex); formatEventId(record.syncId, syncHex);
        Serial.printf("{\"type\":\"pulse_event\",\"version\":2,\"eventId\":\"%s\",\"monotonicMs\":%lu,\"cycleTime\":%.9g,\"utcCandidateMs\":%llu,\"bootId\":\"%s\",\"syncId\":\"%s\",\"monotonic64Ms\":%llu,\"uncertaintyMs\":%lu}\r\n", pendingV2Id, static_cast<unsigned long>(record.monotonicMs), record.cycleTime, static_cast<unsigned long long>(record.utcMilliseconds), bootHex, syncHex, static_cast<unsigned long long>(record.monotonic64Ms), static_cast<unsigned long>(record.uncertaintyMs));
      } else if (bytes != 0) {
        storageFailure();
      }
    }
  }
#endif

  // --- 0. Connectivity heartbeat (independent of production) ---
  if ((millis() - lastHeartbeatSent) >= HEARTBEAT_INTERVAL) {
    lastHeartbeatSent = millis();
    Serial.println("{\"type\":\"heartbeat\"}");
  }

  PulseNotice notice;
#if !PULSE_V2_ENABLED
  if (readyQueue && xQueueReceive(readyQueue, &notice, 0) == pdTRUE) {
    Serial.print("{\"type\":\"pulse\",\"cycleTime\":");
    Serial.print(notice.cycleTime, 2);
    Serial.println("}");
  }
#endif
  uint32_t lostEdges, lostPulses, storageFaults, readyFaults, watchdogFaults, pending;
  portENTER_CRITICAL(&overflowMux);
  lostEdges = edgeOverflow; edgeOverflow = 0;
  lostPulses = pulseOverflow; pulseOverflow = 0;
  storageFaults = storageErrors; storageErrors = 0;
  readyFaults = readyOverflow; readyOverflow = 0;
  watchdogFaults = watchdogErrors; watchdogErrors = 0;
  pending = pendingEvents;
  portEXIT_CRITICAL(&overflowMux);
  if (lostEdges || lostPulses) {
    Serial.printf("{\"type\":\"error\",\"message\":\"capture queue overflow\",\"edges\":%lu,\"pulses\":%lu}\r\n",
                  static_cast<unsigned long>(lostEdges), static_cast<unsigned long>(lostPulses));
  }
  static uint32_t lastStorageReport = 0;
  if (storageFaults || readyFaults || watchdogFaults || millis() - lastStorageReport >= 60000) {
    lastStorageReport = millis();
    Serial.printf("{\"type\":\"storage_health\",\"pending\":%lu,\"capacity\":%lu,\"errors\":%lu,\"ready_overflow\":%lu,\"watchdog_errors\":%lu}\r\n",
      static_cast<unsigned long>(pending), static_cast<unsigned long>(EVENT_CAPACITY),
      static_cast<unsigned long>(storageFaults), static_cast<unsigned long>(readyFaults), static_cast<unsigned long>(watchdogFaults));
  }
}
