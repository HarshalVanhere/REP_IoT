#pragma once

// Validate the exact frame emitted by the Pi's JSON.stringify call. Reject
// extra fields, wrong versions, embedded strings and any noncanonical ID.
inline bool matchesPulseAck(const char* line, const char* expectedId) {
  if (!line || !expectedId) return false;
  const char* prefix = "{\"command\":\"pulse_ack\",\"version\":2,\"eventId\":\"";
  while (*prefix) if (*line++ != *prefix++) return false;
  for (int i = 0; i < 32; ++i) {
    char c = expectedId[i];
    if (!((c >= '0' && c <= '9') || (c >= 'a' && c <= 'f')) || *line++ != c) return false;
  }
  return expectedId[32] == '\0' && line[0] == '"' && line[1] == '}' && line[2] == '\0';
}
