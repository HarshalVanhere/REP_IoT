#include "../pulse_protocol.h"
extern "C" int mainCRTStartup() {
  const char* id = "0123456789abcdef0123456789abcdef";
  if (!matchesPulseAck("{\"command\":\"pulse_ack\",\"version\":2,\"eventId\":\"0123456789abcdef0123456789abcdef\"}", id)) return 1;
  if (matchesPulseAck("{\"command\":\"pulse_ack\",\"version\":20,\"eventId\":\"0123456789abcdef0123456789abcdef\"}", id)) return 2;
  if (matchesPulseAck("{\"command\":\"pulse_ack\",\"version\":2,\"eventId\":\"1123456789abcdef0123456789abcdef\"}", id)) return 3;
  if (matchesPulseAck("{\"command\":\"pulse_ack\",\"version\":2,\"eventId\":\"0123456789abcdef0123456789abcdef\",\"x\":1}", id)) return 4;
  if (matchesPulseAck("", id) || matchesPulseAck(nullptr, id) || matchesPulseAck("anything", "")) return 5;
  return 0;
}
