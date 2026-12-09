#include "../pulse_state_machine.h"
#include <cassert>
#include <cstdint>

int main() {
  PulseStateMachine p;
  p.begin(true, 0);
  assert(!p.advance(100000).accepted); // high on startup and sustained high
  p.edge(false, 100001);
  assert(!p.advance(100052).accepted);
  p.edge(true, 100100);
  assert(p.advance(100151).accepted);
  assert(!p.advance(200000).accepted); // no repeated count while high
  p.edge(false, 200001);
  p.edge(true, 200020); // low bounce does not rearm
  assert(!p.advance(200100).accepted);
  p.edge(false, 200200);
  p.advance(200251);
  p.edge(true, 200300);
  assert(p.advance(200351).accepted);

  PulseStateMachine lockout;
  lockout.begin(false, 0);
  lockout.advance(51);
  lockout.edge(true, 200);
  assert(!lockout.advance(251).accepted);
  lockout.edge(false, 300);
  lockout.advance(351);
  lockout.edge(true, 1600);
  assert(lockout.advance(1651).accepted);

  PulseStateMachine delayed;
  delayed.begin(false, 0);
  delayed.advance(51);
  delayed.edge(true, 2000);
  auto event = delayed.edge(false, 2500);
  assert(event.accepted && event.at == 2051);

  PulseStateMachine wrap;
  wrap.begin(false, UINT32_MAX - 2000);
  wrap.advance(UINT32_MAX - 1949);
  wrap.edge(true, UINT32_MAX - 100);
  assert(wrap.advance(UINT32_MAX - 49).accepted);
  wrap.edge(false, UINT32_MAX - 40);
  wrap.advance(11);
  wrap.edge(true, 2000);
  assert(wrap.advance(2051).accepted);
  return 0;
}
