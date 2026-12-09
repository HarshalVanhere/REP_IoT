// No OS or C runtime dependency: executable through a native test entry point.
#include "../pulse_state_machine.h"

extern "C" int mainCRTStartup() {
#ifdef VERIFY_FAILURE_EXIT
  return 17;
#endif
  PulseStateMachine p;
  p.begin(true, 0);
  if (p.advance(90000).accepted) return 1;
  p.edge(false, 90001);
  p.advance(90052);
  p.edge(true, 90100);
  if (!p.advance(90151).accepted) return 2;
  if (p.advance(180000).accepted) return 3;
  p.edge(false, 180001);
  p.edge(true, 180020);
  if (p.advance(180100).accepted) return 4;
  p.edge(false, 180200);
  p.advance(180251);
  p.edge(true, 180300);
  if (!p.advance(180351).accepted) return 5;
  PulseStateMachine p2;
  p2.begin(false, 0);
  p2.advance(51);
  p2.edge(true, 200);
  if (p2.advance(251).accepted) return 6;
  p2.edge(false, 300);
  p2.advance(351);
  p2.edge(true, 1600);
  if (!p2.advance(1651).accepted) return 7;
  PulseStateMachine p3;
  p3.begin(false, 0xfffff82fu);
  p3.advance(0xfffff862u);
  p3.edge(true, 0xffffff9bu);
  if (!p3.advance(0xffffffceu).accepted) return 8;
  p3.edge(false, 0xffffffd7u);
  p3.advance(11);
  p3.edge(true, 2000);
  if (!p3.advance(2051).accepted) return 9;
  PulseStateMachine p4;
  p4.begin(false, 0);
  p4.advance(51);
  p4.edge(true, 2000);
  p4.edge(false, 2030); // high bounce shorter than debounce
  if (p4.advance(2100).accepted) return 10;
  p4.edge(true, 2200);
  if (p4.advance(2250).accepted) return 11;
  if (!p4.advance(2251).accepted) return 12;
  PulseStateMachine p5;
  p5.begin(false, 0);
  p5.advance(51);
  p5.edge(true, 2000);
  const auto buffered = p5.edge(false, 2500);
  if (!buffered.accepted || buffered.at != 2051) return 13;
  return 0;
}
