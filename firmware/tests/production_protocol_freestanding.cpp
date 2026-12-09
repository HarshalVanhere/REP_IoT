// Executes the production firmware's actual command parser on a native host
// with mocked GPIO, clock and serial. No hardware or production files are used.
using uint8_t = unsigned char; using uint32_t = unsigned int; using uint64_t = unsigned long long;
using size_t = decltype(sizeof(0));
#define NULL nullptr
#define PULSE_V2_ENABLED 1
#define PULSE_V2_ARCHIVE_TEST 0
#define PULSE_V2_PRODUCTION 1
#define UINT32_MAX 0xffffffffU
#define portENTER_CRITICAL(x) ((void)0)
#define portEXIT_CRITICAL(x) ((void)0)
size_t strlen(const char* s) { size_t n = 0; while (s[n]) ++n; return n; }
int strcmp(const char* a, const char* b) { while (*a && *a == *b) { ++a; ++b; } return static_cast<unsigned char>(*a) - static_cast<unsigned char>(*b); }
const char* strstr(const char* text, const char* pat) {
  if (!*pat) return text;
  for (; *text; ++text) { size_t i = 0; while (pat[i] && text[i] && text[i] == pat[i]) ++i; if (!pat[i]) return text; }
  return nullptr;
}
void* memcpy(void* dest, const void* src, size_t n) { auto a = static_cast<uint8_t*>(dest); auto b = static_cast<const uint8_t*>(src); for (size_t i=0;i<n;++i) a[i]=b[i]; return dest; }
int memcmp(const void* a, const void* b, size_t n) { auto x=static_cast<const uint8_t*>(a), y=static_cast<const uint8_t*>(b); for(size_t i=0;i<n;++i) if(x[i]!=y[i]) return x[i]<y[i]?-1:1; return 0; }
uint64_t strtoull(const char* p, char** end, int) { uint64_t n=0; const char* s=p; while(*p>='0'&&*p<='9') { n=n*10+(*p-'0'); ++p; } *end=const_cast<char*>(p==s?s:p); return n; }
unsigned long strtoul(const char* p, char** end, int base) { return static_cast<unsigned long>(strtoull(p,end,base)); }
#include "../pulse_protocol.h"
struct StoredPulse {
  uint32_t magic; uint8_t id[16]; uint32_t monotonicMs; float cycleTime; uint64_t utcMilliseconds;
  uint8_t bootId[16], syncId[16]; uint64_t monotonic64Ms; uint32_t uncertaintyMs, checksum;
};
int clockMux, cycleMux; uint64_t clockUtcMs=0, clockMonoMs=0, pendingClockUtcMs=0, pendingClockMonoMs=0;
uint32_t pendingClockNonce=0, confirmedBaseUncertainty=UINT32_MAX, v2ReadOffset=0;
bool pendingClockValid=false, pendingV2Acknowledged=false, v2ArchiveReady=false, v2ProductionReady=false;
uint8_t bootId[16]={}, pendingSyncId[16]={}, confirmedSyncId[16]={};
char pendingV2Id[33]={}; unsigned long lastCycleStart=0;
const int PIN_RUN_ENABLE=27, HIGH=1, LOW=0; int gpioWrites=0, gpioLast=-1;
uint64_t esp_timer_get_time() { return 500000ULL; }
unsigned long millis() { return 500; }
void digitalWrite(int, int value) { ++gpioWrites; gpioLast=value; }
void sendCurrentStatus() {}
#ifndef PULSE_PROTOCOL_HARNESS
struct SerialShim { void printf(const char*, ...) {} void println(const char*) {} } Serial;
#else
#include <stdarg.h>
extern "C" __declspec(dllimport) void* __stdcall GetStdHandle(unsigned long);
extern "C" __declspec(dllimport) int __stdcall WriteFile(void*, const void*, unsigned long, unsigned long*, void*);
extern "C" __declspec(dllimport) int __cdecl __stdio_common_vsprintf(unsigned long long, char*, size_t, const char*, void*, va_list);
struct SerialShim {
  void printf(const char* format, ...) {
    char buffer[512]; va_list args; va_start(args, format);
    int n=__stdio_common_vsprintf(0, buffer, sizeof(buffer), format, nullptr, args); va_end(args);
    if(n>0 && n<512) { unsigned long written=0; WriteFile(GetStdHandle(static_cast<unsigned long>(-11)),buffer,static_cast<unsigned long>(n),&written,nullptr); }
  }
  void println(const char* text) { printf("%s\r\n", text); }
} Serial;
#endif
#include "../../build-check/firmware_protocol_actual.h"
#ifndef PULSE_PROTOCOL_HARNESS
extern "C" int mainCRTStartup() {
  parseCommand("{\"command\":\"protocol_capabilities\",\"version\":2,\"ready\":true,\"productionReady\":false}");
  if(!v2ArchiveReady || v2ProductionReady || gpioWrites) return 1;
  parseCommand("{\"command\":\"resume\"}");
  if(gpioWrites) return 10;
  parseCommand("{\"command\":\"protocol_capabilities\",\"version\":2,\"ready\":true,\"productionReady\":true}");
  if(!v2ArchiveReady || !v2ProductionReady || gpioWrites) return 2;
  parseCommand("{\"command\":\"clock_sync\",\"utcMs\":1770000000000,\"ntpUncertaintyMs\":1000,\"nonce\":1,\"syncId\":\"0123456789abcdef0123456789abcdef\"}");
  if(!pendingClockValid || pendingClockNonce!=1 || pendingClockMonoMs!=500) return 3;
  parseCommand("{\"command\":\"clock_confirm\",\"nonce\":1,\"syncId\":\"0123456789abcdef0123456789abcdef\",\"roundTripMs\":12,\"ntpUncertaintyMs\":1000}");
  if(pendingClockValid || clockUtcMs!=1770000000000ULL || clockMonoMs!=500 || confirmedBaseUncertainty!=1112) return 4;
  const char* id="0123456789abcdef0123456789abcdef"; for(int i=0;i<33;++i) pendingV2Id[i]=id[i];
  parseCommand("{\"command\":\"pulse_ack\",\"version\":2,\"eventId\":\"1123456789abcdef0123456789abcdef\"}");
  if(v2ReadOffset || pendingV2Acknowledged) return 5;
  parseCommand("{\"command\":\"pulse_ack\",\"version\":2,\"eventId\":\"0123456789abcdef0123456789abcdef\"}");
  if(v2ReadOffset!=sizeof(StoredPulse) || !pendingV2Acknowledged) return 6;
  parseCommand("{\"command\":\"pulse_ack\",\"version\":2,\"eventId\":\"0123456789abcdef0123456789abcdef\"}");
  if(v2ReadOffset!=sizeof(StoredPulse) || gpioWrites) return 7;
  parseCommand("{\"command\":\"stop\"}"); if(gpioWrites!=1 || gpioLast!=LOW) return 8;
  parseCommand("{\"command\":\"resume\"}"); if(gpioWrites!=2 || gpioLast!=HIGH) return 9;
  parseCommand("{\"command\":\"remote_resume\",\"id\":\"123\"}"); if(gpioWrites!=2) return 11;
  parseCommand("{\"command\":\"remote_stop\",\"id\":\"0123456789abcdef0123456789abcdef\"}"); if(gpioWrites!=3 || gpioLast!=LOW) return 12;
  return 0;
}
#endif
