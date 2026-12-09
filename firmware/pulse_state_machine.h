#pragma once

#include <stdint.h>

struct CompactMetadata { uint32_t magic; uint32_t originalBytes; uint32_t prefixBytes; uint32_t check; };

// Pure signal qualification; no GPIO, I/O, allocation or safety output changes.
// Feed every timestamped edge in order and call advance during idle periods.
// On startup a stable LOW must be observed before any HIGH can count.
class PulseStateMachine {
 public:
  struct Result { bool accepted; uint32_t at; };

  void begin(bool level, uint32_t now) {
    raw_ = level;
    stable_ = level;
    changedAt_ = now;
    lastAccepted_ = now;
    armed_ = false;
    initialized_ = true;
  }

  Result edge(bool level, uint32_t now) {
    if (!initialized_) { begin(level, now); return {false, 0}; }
    // Qualify the preceding level before applying the new edge, so delayed
    // consumers do not erase an otherwise valid stable interval.
    Result result = advance(now);
    if (level != raw_) { raw_ = level; changedAt_ = now; }
    return result;
  }

  Result advance(uint32_t now) {
    if (!initialized_ || uint32_t(now - changedAt_) <= 50) return {false, 0};
    if (!armed_) {
      if (!raw_) { armed_ = true; stable_ = false; }
      return {false, 0};
    }
    if (raw_ == stable_) return {false, 0};
    stable_ = raw_;
    if (!stable_) return {false, 0};
    // The physical HIGH was qualified just after the 50 ms interval; use that
    // timestamp instead of processing time when the consumer is delayed.
    const uint32_t qualifiedAt = changedAt_ + 51;
    if (uint32_t(qualifiedAt - lastAccepted_) <= 1500) return {false, 0};
    lastAccepted_ = qualifiedAt;
    return {true, qualifiedAt};
  }

 private:
  bool initialized_ = false, raw_ = false, stable_ = false, armed_ = false;
  uint32_t changedAt_ = 0, lastAccepted_ = 0;
};
