// Authored for lool. Not ported from upstream.
// SerialTransport against the real serialport binding on a pty echo server
// (python3), no hardware. Guards the Node >= 26.4 latency where a reply waited
// for the next timer: see the poller wake in SerialTransport.open().

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawn, spawnSync } from 'node:child_process';
import { once } from 'node:events';

import { SerialTransport } from './SerialTransport.ts';

// Echoes every chunk back on the pty master after 10 ms, like a station, so the
// binding is already waiting for 'readable'; prints the slave path first.
const ECHO_PTY = `
import os, pty, time, tty
m, s = pty.openpty()
tty.setraw(s)
print(os.ttyname(s), flush=True)
while True:
    data = os.read(m, 4096)
    time.sleep(0.01)
    os.write(m, data)
`;

const skip =
  process.platform === 'win32'
    ? 'needs a pty'
    : spawnSync('python3', ['-V']).error
      ? 'needs python3'
      : false;

test(
  'SerialTransport: replies on a pty arrive within 100 ms while a 1 s timer is the only other wakeup',
  // The timeout turns a lost reply into a failure instead of a hang.
  { skip, timeout: 10_000 },
  async (t) => {
    const py = spawn('python3', ['-c', ECHO_PTY], { stdio: ['ignore', 'pipe', 'inherit'] });
    t.after(() => py.kill());
    const [line] = (await once(py.stdout, 'data')) as [Buffer];
    const transport = new SerialTransport({ path: line.toString().trim() });
    await transport.open();
    t.after(() => transport.close());
    // Like lool's clock: before the fix each reply waited for this timer.
    const keepAlive = setInterval(() => {}, 1000);
    t.after(() => clearInterval(keepAlive));

    const roundTrips: number[] = [];
    for (let i = 0; i < 4; i++) {
      const t0 = performance.now();
      const reply = once(transport, 'data');
      await transport.send([0x02, 0xf0, 0x01, 0x4d, 0x6d, 0x0a, 0x03]);
      await reply;
      roundTrips.push(Math.round(performance.now() - t0));
    }
    assert.ok(
      roundTrips.every((ms) => ms < 100),
      `round trips ${roundTrips.join(', ')} ms`
    );
  }
);
