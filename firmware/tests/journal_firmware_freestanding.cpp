// Host execution of the actual firmware compaction/recovery functions. The
// Arduino filesystem is replaced by a fault-injecting in-memory shim; this
// cannot establish LittleFS flush, rename or physical power-loss guarantees.
using uint8_t = unsigned char;
using uint32_t = unsigned int;
using size_t = decltype(sizeof(0));
int memcmp(const void* a, const void* b, size_t n) {
  auto x = static_cast<const uint8_t*>(a), y = static_cast<const uint8_t*>(b);
  for (size_t i = 0; i < n; ++i) if (x[i] != y[i]) return x[i] < y[i] ? -1 : 1;
  return 0;
}
#include "../journal_recovery.h"
struct CompactMetadata { uint32_t magic, originalBytes, prefixBytes, check; };
struct StoredPulse { uint8_t bytes[64]; };
constexpr const char* EVENT_PATH = "active";
constexpr const char* EVENT_BACKUP = "backup";
constexpr const char* EVENT_TEMP = "temp";
constexpr const char* EVENT_META = "meta";
constexpr const char* EVENT_META_TEMP = "metatmp";
constexpr int FILE_READ = 0, FILE_WRITE = 1;
struct TestFile { bool exists; size_t length; uint8_t data[512]; };
static TestFile files[5];
static int operation = 0, failAt = -1;
static bool fail() { ++operation; return operation == failAt; }
static int indexOf(const char* name) {
  if (name == EVENT_PATH) return 0; if (name == EVENT_BACKUP) return 1;
  if (name == EVENT_TEMP) return 2; if (name == EVENT_META) return 3;
  if (name == EVENT_META_TEMP) return 4; return -1;
}
struct File {
  TestFile* item = nullptr; size_t position = 0;
  explicit operator bool() const { return item != nullptr; }
  size_t size() const { return item ? item->length : 0; }
  bool seek(size_t p) { if (fail() || !item || p > item->length) return false; position = p; return true; }
  int available() const { return item && position < item->length; }
  size_t read(uint8_t* out, size_t n) {
    if (fail() || !item) return 0;
    if (n > item->length - position) n = item->length - position;
    for (size_t i = 0; i < n; ++i) out[i] = item->data[position++]; return n;
  }
  size_t write(const uint8_t* in, size_t n) {
    if (fail() || !item || position + n > sizeof(item->data)) return 0;
    for (size_t i = 0; i < n; ++i) item->data[position++] = in[i];
    if (position > item->length) item->length = position; return n;
  }
  void flush() {} void close() {}
};
struct TestFS {
  bool exists(const char* name) { int i = indexOf(name); return i >= 0 && files[i].exists; }
  File open(const char* name, int mode) {
    File f; int i = indexOf(name); if (fail() || i < 0 || (mode == FILE_READ && !files[i].exists)) return f;
    if (mode == FILE_WRITE) { files[i].exists = true; files[i].length = 0; }
    f.item = &files[i]; return f;
  }
  bool rename(const char* from, const char* to) {
    int a = indexOf(from), b = indexOf(to);
    if (fail() || a < 0 || b < 0 || !files[a].exists || files[b].exists) return false;
    files[b] = files[a]; files[a].exists = false; files[a].length = 0; return true;
  }
  bool remove(const char* name) {
    int i = indexOf(name); if (fail() || i < 0 || !files[i].exists) return false;
    files[i].exists = false; files[i].length = 0; return true;
  }
} LittleFS;

// Generated directly from esp32_cnc_monitor.ino by run_journal_firmware_test.ps1.
#include "../../build-check/journal_compaction_actual.h"

static void initialize() {
  for (auto& f : files) { f.exists = false; f.length = 0; }
  files[0].exists = true; files[0].length = 256;
  for (size_t i = 0; i < 256; ++i) files[0].data[i] = static_cast<uint8_t>(i / 64 + 1);
  operation = 0; failAt = -1;
}
static bool pendingPreserved() {
  for (const auto& f : files) if (f.exists && f.length >= 128) {
    for (size_t start = 0; start + 128 <= f.length; ++start) {
      bool match = true;
      for (size_t i = 0; i < 128; ++i) if (f.data[start + i] != (i < 64 ? 3 : 4)) { match = false; break; }
      if (match) return true;
    }
  }
  return false;
}
extern "C" int mainCRTStartup() {
  initialize(); if (!compactAcknowledged(128) || !pendingPreserved()) return 1;
  const int operations = operation;
  for (int failure = 1; failure <= operations; ++failure) {
    initialize(); failAt = failure; compactAcknowledged(128);
    failAt = -1; recoverCompaction();
    if (!pendingPreserved()) return 2;
  }
  return 0;
}
