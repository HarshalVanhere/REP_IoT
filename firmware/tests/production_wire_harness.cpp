#define PULSE_PROTOCOL_HARNESS 1
#define PULSE_FIRMWARE_BUILD_ID "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa"
#define PULSE_EVENT_DRIFT_PPM 431
#include "production_protocol_freestanding.cpp"
extern "C" int _fltused = 0;
extern "C" __declspec(dllimport) int __stdcall ReadFile(void*, void*, unsigned long, unsigned long*, void*);
static StoredPulse stored = {};
uint32_t eventChecksum(const StoredPulse& event) { return event.checksum; }
void storageFailure() {}

// The serializer body is generated directly from the running firmware source.
void sendStored() {
  if (!v2ArchiveReady || v2ReadOffset) return;
  StoredPulse record = stored; size_t bytes = sizeof(record);
  #include "../../build-check/firmware_wire_actual.h"
}

static uint64_t number(const char* line, const char* field) {
  const char* p=strstr(line,field); if(!p) return 0; char* end=nullptr; return strtoull(p+strlen(field),&end,10);
}
extern "C" int mainCRTStartup() {
  char line[512]; size_t n=0; unsigned long read=0; char c=0;
  #include "../../build-check/firmware_hello_actual.h"
  while (ReadFile(GetStdHandle(static_cast<unsigned long>(-10)), &c, 1, &read, nullptr) && read==1) {
    if(c!='\n' && c!='\r') { if(n<sizeof(line)-1) line[n++]=c; continue; }
    if(!n) continue; line[n]='\0'; n=0;
    if(strstr(line,"\"test\":\"load\"")) {
      stored.magic=0x50554c53; stored.checksum=42; stored.cycleTime=12.5f;
      if(!parseHexId(line,"\"eventId\":\"",stored.id) || !parseHexId(line,"\"bootId\":\"",stored.bootId) ||
         !parseHexId(line,"\"syncId\":\"",stored.syncId)) return 1;
      stored.monotonicMs=static_cast<uint32_t>(number(line,"\"monotonicMs\":"));
      stored.monotonic64Ms=number(line,"\"monotonic64Ms\":");
      stored.utcMilliseconds=number(line,"\"utcCandidateMs\":");
      stored.uncertaintyMs=static_cast<uint32_t>(number(line,"\"uncertaintyMs\":"));
      Serial.println("{\"test\":\"loaded\"}");
    } else if(strstr(line,"\"test\":\"emit\"")) {
      sendStored(); Serial.println("{\"test\":\"emit_done\"}");
    } else {
      parseCommand(line);
      if(strstr(line,"\"command\":\"pulse_ack\"")) Serial.printf("{\"test\":\"ack_offset\",\"offset\":%lu}\r\n",static_cast<unsigned long>(v2ReadOffset));
    }
  }
  return 0;
}
