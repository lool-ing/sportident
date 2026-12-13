// Authored for lool. Not ported from upstream.
//
// lool-station-clock: argument parsing and the printed result. The clock
// commands themselves are tested in src/SiStation/stationClock.test.ts.

import { describe, test } from 'node:test';
import assert from 'node:assert/strict';

import { proto } from '../constants.ts';
import { date2arr } from '../siProtocol.ts';
import type { ISiStation } from '../SiStation/ISiStation.ts';
import { formatClock, parseClockArgs, runClock } from './lool-station-clock.ts';

describe('lool-station-clock arguments', () => {
  test('--show on the default port, direct', () => {
    const prev = process.env.LOOL_DEVICE;
    delete process.env.LOOL_DEVICE;
    try {
      assert.deepEqual(parseClockArgs(['--show']), {
        mode: 'show',
        coupled: false,
        serial: '/dev/ttyUSB0',
      });
    } finally {
      if (prev !== undefined) process.env.LOOL_DEVICE = prev;
    }
  });

  test('--set --coupled --serial <path>, and --serial=<path>', () => {
    assert.deepEqual(parseClockArgs(['--set', '--coupled', '--serial', '/dev/ttyUSB1']), {
      mode: 'set',
      coupled: true,
      serial: '/dev/ttyUSB1',
    });
    assert.equal(parseClockArgs(['--show', '--serial=/dev/ttyACM0']).serial, '/dev/ttyACM0');
  });

  test('needs exactly one of --show and --set, and a value for --serial', () => {
    assert.throws(() => parseClockArgs([]), /--show or --set/);
    assert.throws(() => parseClockArgs(['--show', '--set']), /--show or --set/);
    assert.throws(() => parseClockArgs(['--show', '--serial']), /--serial requires a value/);
    assert.throws(() => parseClockArgs(['--show', '--serial', '--coupled']), /--serial requires/);
    assert.throws(() => parseClockArgs(['--show', '--now']), /Unknown argument: --now/);
  });
});

describe('lool-station-clock output', () => {
  test('station and computer time, signed offset with its uncertainty', () => {
    const out = formatClock({
      time: new Date(2026, 11, 12, 13, 5, 7, 500),
      weekday: 6,
      stationCode: 31,
      offsetMs: 3115,
      uncertaintyMs: 10,
    });
    assert.equal(
      out,
      'station 31: 2026-12-12 13:05:07.500 Sat\n' +
        'computer:   2026-12-12 13:05:04.385 Sat\n' +
        'offset:     +3.115 s ±0.010 s (station ahead)\n'
    );
  });

  test('a station behind, and a weekday that disagrees with the date', () => {
    const out = formatClock({
      time: new Date(2026, 11, 12, 13, 5, 7, 500),
      weekday: 5,
      stationCode: 2,
      offsetMs: -41,
      uncertaintyMs: 4,
    });
    assert.match(out, /^station 2: 2026-12-12 13:05:07\.500 Sat \(station weekday: Fri\)\n/);
    assert.match(out, /offset: {4}-0\.041 s ±0\.004 s \(station behind\)\n$/);
  });
});

describe('lool-station-clock run', () => {
  test('a coupled set whose return to direct mode fails: the time, and a warning', async () => {
    // Station 2 answers; the reader never confirms direct mode again.
    const station: ISiStation = {
      sendMessage(m) {
        if (!('command' in m)) return Promise.reject(new Error('unexpected'));
        const { command, parameters: p } = m;
        if (command === proto.cmd.SET_MS && p[0] === proto.P_MS_DIRECT)
          return Promise.reject(new Error('no reply'));
        if (command === proto.cmd.SET_MS) return Promise.resolve([[command, 3, 0, 2, p[0]!]]);
        if (command === proto.cmd.GET_SYS_VAL)
          return Promise.resolve([
            [command, 3 + p[1]!, 0, 2, 0, ...new Array<number>(p[1]!).fill(0)],
          ]);
        if (command === proto.cmd.SET_TIME) return Promise.resolve([[command, 9, 0, 2, ...p]]);
        return Promise.resolve([[command, 9, 0, 2, ...date2arr(new Date())]]);
      },
    };

    const r = await runClock(station, { mode: 'set', coupled: true, serial: '/dev/null' });

    assert.match(r.out, /^set from this computer's clock, read back:\nstation 2: /);
    assert.match(r.warning ?? '', /direct mode could not be confirmed.*--show/);
  });

  test('a link too slow to time: the result, and a warning', async () => {
    // Every GET_TIME reply takes 300 ms, over the 250 ms a quick read takes.
    const station: ISiStation = {
      sendMessage(m) {
        if (!('command' in m)) return Promise.reject(new Error('unexpected'));
        const { command, parameters: p } = m;
        if (command === proto.cmd.SET_MS) return Promise.resolve([[command, 3, 0, 31, p[0]!]]);
        return new Promise((resolve) =>
          setTimeout(() => resolve([[command, 9, 0, 31, ...date2arr(new Date())]]), 300)
        );
      },
    };

    const r = await runClock(station, { mode: 'show', coupled: false, serial: '/dev/null' });

    assert.match(r.out, /^station 31: /);
    assert.match(r.warning ?? '', /^long delay: the offset is good only to ±\d+ ms/);
  });

  test('a set whose write is never confirmed: the read-back, and a warning', async () => {
    // Station 31 in the USB port takes SET_TIME but its reply is lost.
    const station: ISiStation = {
      sendMessage(m) {
        if (!('command' in m)) return Promise.reject(new Error('unexpected'));
        const { command, parameters: p } = m;
        if (command === proto.cmd.SET_MS) return Promise.resolve([[command, 3, 0, 31, p[0]!]]);
        if (command === proto.cmd.SET_TIME) return Promise.reject(new Error('no reply'));
        return Promise.resolve([[command, 9, 0, 31, ...date2arr(new Date())]]);
      },
    };

    const r = await runClock(station, { mode: 'set', coupled: false, serial: '/dev/null' });

    assert.match(r.out, /^read back after an unconfirmed set:\nstation 31: /);
    assert.match(r.warning ?? '', /may or may not be set.*--set again/);
  });
});
