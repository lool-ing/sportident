// Authored for lool. Not ported from upstream.
// SerialTransport against the real serialport binding on a pty echo server
// (python3), no hardware. Guards the Node >= 26.4 latency where a reply waited
// for the next timer: see the poller wake in SerialTransport.open().

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { once } from 'node:events';

import { SerialTransport } from './SerialTransport.ts';

// Echoes every chunk back on the pty master; prints the slave path first.
const ECHO_PTY = `
import os, pty, tty
m, s = pty.openpty()
tty.setraw(s)
print(os.ttyname(s), flush=True)
while True:
    os.write(m, os.read(m, 4096))
`;

test(
  'SerialTransport: replies on a pty arrive within 100 ms while a 1 s timer is the only other wakeup',
  { skip: process.platform === 'win32' && 'needs a pty' },
  async (t) => {
    const py = spawn('python3', ['-c', ECHO_PTY], { stdio: ['ignore', 'pipe', 'inherit'] });
    t.after(() => py.kill());
    const [line] = (await once(py.stdout, 'data')) as [Buffer];
    const transport = new SerialTransport({ path: line.toString().trim() });
    await transport.open();
    t.after(() => transport.close());
    // Like lool's clock: before the fix each reply after the first waited for this timer.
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
    // The first read is issued straight after open; the later ones are the regression.
    assert.ok(
      roundTrips.slice(1).every((ms) => ms < 100),
      `round trips ${roundTrips.join(', ')} ms`
    );
  }
);
