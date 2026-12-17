// Authored for lool. Not ported from upstream.
//
// Station clock: GET_TIME (0xF7) and SET_TIME (0xF6), direct and through a
// coupled station. Synthetic replies go through a fake transport into the real
// SiMainStation and multiplexer, so the frame offsets are the wire's.

import { describe, test } from 'node:test';
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { readFileSync } from 'node:fs';

import { proto } from '../constants.ts';
import { arr2date, date2arr, render } from '../siProtocol.ts';
import type { ISerialTransport } from '../transport/ISerialTransport.ts';
import type { ISiStation } from './ISiStation.ts';
import { StationMode } from './BaseSiStation.ts';
import { SiMainStation } from './SiMainStation.ts';
import { CoupledStationAsleepError, ReaderModeUnknownError } from './readBackup.ts';
import {
  ClockReadBackError,
  ClockUnreadableError,
  ClockWriteUnknownError,
  StationChangedError,
  getCoupledStationTime,
  getStationTime,
  setCoupledStationTime,
  setStationTime,
} from './stationClock.ts';
import { signalCoupled } from './stationSignal.ts';

interface Sent {
  command: number;
  parameters: number[];
}
/** A frame, a bare NAK, nothing, or a frame `afterMs` (real time) later.
 * 'silent' is nothing even to GET_SYS_VAL (see FakeTransport). */
type Reply = number[] | 'nak' | 'silent' | undefined | { afterMs: number; frame: number[] };

/** Answers each command with `reply(command, parameters, nth)`; nth counts
 * earlier sends of the same command. GET_SYS_VAL, when `reply` leaves it
 * unanswered, gets CONFIG. */
class FakeTransport extends EventEmitter implements ISerialTransport {
  sent: Sent[] = [];
  private reply: (command: number, parameters: number[], nth: number) => Reply;
  constructor(reply: (command: number, parameters: number[], nth: number) => Reply) {
    super();
    this.reply = reply;
  }
  open(): Promise<void> {
    return Promise.resolve();
  }
  send(bytes: number[]): Promise<void> {
    // [WAKEUP, STX, cmd, len, ...params, CRC1, CRC0, ETX]
    const command = bytes[2]!;
    const parameters = bytes.slice(4, 4 + bytes[3]!);
    const nth = this.sent.filter((s) => s.command === command).length;
    this.sent.push({ command, parameters });
    const r =
      this.reply(command, parameters, nth) ??
      (command === proto.cmd.GET_SYS_VAL ? sysValReply(parameters) : undefined);
    if (r === undefined || r === 'silent') return Promise.resolve();
    if (!Array.isArray(r) && r !== 'nak') setTimeout(() => this.emit('data', r.frame), r.afterMs);
    else setImmediate(() => this.emit('data', r === 'nak' ? [proto.NAK] : r));
    return Promise.resolve();
  }
  close(): Promise<void> {
    setImmediate(() => this.emit('close'));
    return Promise.resolve();
  }
}

const frame = (command: number, parameters: number[]): number[] => render({ command, parameters });
const msReply = (p: number[]) => frame(proto.cmd.SET_MS, [0x00, 0x01, p[0]!]);
/** A GET_TIME or SET_TIME reply from station 31: CN1 CN0 + the 7 time bytes. */
const timeReply = (command: number, time: number[]) => frame(command, [0x00, 0x1f, ...time]);

// Local-time dates, so the bytes do not depend on the time zone the tests run in.
// 2026-12-12 is a Saturday.
const SAT_PM = new Date(2026, 11, 12, 13, 5, 7, 500);
// Saturday pm: weekday 6 << 1 | pm; 1 h 5 min 7 s = 3907 s = 0x0F43; 0.5 s = 128/256.
const SAT_PM_BYTES = [26, 12, 12, 0x0d, 0x0f, 0x43, 0x80];

/** The first 128 bytes of a station's memory: serial number 505050, mode Clear. */
const CONFIG = new Array<number>(128).fill(0);
CONFIG.splice(0, 4, 0x00, 0x07, 0xb4, 0xda);
CONFIG[0x71] = 0x07;
/** A GET_SYS_VAL reply from station 31: CN1 CN0, the address, the bytes asked for. */
const sysValReply = ([address = 0, length = 0]: number[]) =>
  frame(proto.cmd.GET_SYS_VAL, [0x00, 0x1f, address, ...CONFIG.slice(address, address + length)]);

const commands = (t: FakeTransport) => t.sent.map((s) => s.command);
const noSleep = (): Promise<void> => Promise.resolve();

describe('station clock, direct', () => {
  test('getStationTime claims direct mode, then decodes GET_TIME against the arrival of its reply', async () => {
    let clock = new Date(2026, 11, 12, 13, 5, 4, 375).getTime();
    const transport = new FakeTransport((command, parameters) => {
      if (command === proto.cmd.SET_MS) return msReply(parameters);
      if (command === proto.cmd.GET_TIME) {
        assert.deepEqual(parameters, []);
        clock += 20; // the reply takes 20 ms
        return timeReply(command, SAT_PM_BYTES);
      }
      return undefined;
    });
    const station = new SiMainStation(transport);

    const t = await getStationTime(station, { now: () => clock });

    assert.deepEqual(transport.sent, [
      { command: proto.cmd.SET_MS, parameters: [proto.P_MS_DIRECT] },
      { command: proto.cmd.GET_TIME, parameters: [] },
    ]);
    assert.equal(t.time.getTime(), SAT_PM.getTime());
    assert.equal(t.weekday, 6);
    assert.equal(t.stationCode, 31);
    // The reply arrives at 13:05:04.395, the station says 13:05:07.500.
    assert.equal(t.offsetMs, 3105);
    assert.equal(t.uncertaintyMs, 20);
  });

  test('decodes the GET_TIME reply in tests/fixtures/synthetic', async () => {
    const reply = readFileSync(
      new URL('../../tests/fixtures/synthetic/get-time-reply.bytes.hex', import.meta.url),
      'utf-8'
    )
      .replace(/#.*$/gm, '')
      .split(/\s+/)
      .filter(Boolean)
      .map((tok) => parseInt(tok, 16));
    const transport = new FakeTransport((command, parameters) => {
      if (command === proto.cmd.SET_MS) return msReply(parameters);
      if (command === proto.cmd.GET_TIME) return reply;
      return undefined;
    });

    const t = await getStationTime(new SiMainStation(transport));

    assert.equal(t.time.getTime(), SAT_PM.getTime());
    assert.equal(t.weekday, 6);
    assert.equal(t.stationCode, 31);
  });

  test('setStationTime writes weekday, am/pm and sub-seconds', async () => {
    const cases: [Date, number[]][] = [
      [SAT_PM, SAT_PM_BYTES],
      // Sunday am: weekday 0; 1 s; 0.25 s = 64/256.
      [new Date(2026, 11, 13, 0, 0, 1, 250), [26, 12, 13, 0x00, 0x00, 0x01, 64]],
      // Noon is pm with 0 s in the half day.
      [new Date(2026, 11, 12, 12, 0, 0, 0), [26, 12, 12, 0x0d, 0x00, 0x00, 0]],
      // Friday 23:59:59.996: pm, 43199 s = 0xA8BF, floor(0.996 * 256) = 254.
      [new Date(2026, 11, 11, 23, 59, 59, 996), [26, 12, 11, 0x0b, 0xa8, 0xbf, 254]],
    ];
    for (const [date, bytes] of cases) {
      const clock = date.getTime();
      const transport = new FakeTransport((command, parameters) => {
        if (command === proto.cmd.SET_MS) return msReply(parameters);
        if (command === proto.cmd.SET_TIME) return timeReply(command, parameters);
        if (command === proto.cmd.GET_TIME) return timeReply(command, bytes);
        return undefined;
      });
      await setStationTime(new SiMainStation(transport), date, { now: () => clock });
      assert.deepEqual(
        transport.sent.find((s) => s.command === proto.cmd.SET_TIME)?.parameters,
        bytes,
        date.toString()
      );
    }
  });

  test('setStationTime reads the clock back and returns its offset', async () => {
    let clock = SAT_PM.getTime();
    const transport = new FakeTransport((command, parameters) => {
      if (command === proto.cmd.SET_MS) return msReply(parameters);
      if (command === proto.cmd.SET_TIME) return timeReply(command, parameters);
      if (command === proto.cmd.GET_TIME) {
        clock += 8;
        // 13:05:07.5390625 (138/256 s): 23 ms ahead of the read-back's arrival
        // 13:05:07.516 (the first read took 07.500 to 07.508).
        return timeReply(command, [26, 12, 12, 0x0d, 0x0f, 0x43, 138]);
      }
      return undefined;
    });

    const t = await setStationTime(new SiMainStation(transport), SAT_PM, { now: () => clock });

    assert.deepEqual(commands(transport), [
      proto.cmd.SET_MS,
      proto.cmd.GET_TIME,
      proto.cmd.SET_TIME,
      proto.cmd.GET_TIME,
    ]);
    assert.equal(t.offsetMs, 23);
    assert.equal(t.uncertaintyMs, 8);
  });

  test('in the hour repeated when summer time ends, takes the instant nearer the computer', async () => {
    const tz = process.env.TZ;
    process.env.TZ = 'Europe/Stockholm';
    try {
      // 02:30 on 2026-10-25 comes twice; the computer is at the second (CET).
      const clock = Date.UTC(2026, 9, 25, 1, 30);
      const transport = new FakeTransport((command, parameters) => {
        if (command === proto.cmd.SET_MS) return msReply(parameters);
        // Sunday am, 2 h 30 min = 9000 s = 0x2328.
        if (command === proto.cmd.GET_TIME)
          return timeReply(command, [26, 10, 25, 0, 0x23, 0x28, 0]);
        return undefined;
      });
      const t = await getStationTime(new SiMainStation(transport), { now: () => clock });
      assert.equal(t.offsetMs, 0);
    } finally {
      if (tz === undefined) delete process.env.TZ;
      else process.env.TZ = tz;
    }
  });

  test('reads a two-digit year as 20yy and rejects an impossible date or time', async () => {
    const station = (time: number[]) =>
      new SiMainStation(
        new FakeTransport((command, parameters) => {
          if (command === proto.cmd.SET_MS) return msReply(parameters);
          if (command === proto.cmd.GET_TIME) return timeReply(command, time);
          return undefined;
        })
      );

    // A clock set a year ahead is 2027, not 1927.
    const ahead = await getStationTime(station([27, 1, 2, 0x0a, 0x00, 0x00, 0]));
    assert.equal(ahead.time.getFullYear(), 2027);

    await assert.rejects(
      getStationTime(station([26, 0, 12, 0x0d, 0x0f, 0x43, 0])),
      /no valid time.*1a 00 0c 0d 0f 43 00/i
    );
    // 0xEEEE s is past the 43200 s of a half day (it is SPORTident's "no time").
    await assert.rejects(
      getStationTime(station([26, 12, 12, 0x0c, 0xee, 0xee, 0])),
      /no valid time/
    );
  });
});

describe('station clock, mode switch', () => {
  /** A reader that answers SET_MS with `payload` and anything else in kind. */
  const reader = (payload: number[]) =>
    new FakeTransport((command, parameters) => {
      if (command === proto.cmd.SET_MS) return frame(command, payload);
      if (command === proto.cmd.SET_TIME) return timeReply(command, parameters);
      if (command === proto.cmd.GET_TIME) return timeReply(command, SAT_PM_BYTES);
      return undefined;
    });
  const clockCommands = (t: FakeTransport) =>
    t.sent.filter((s) => s.command === proto.cmd.SET_TIME || s.command === proto.cmd.GET_TIME);

  test('direct: no clock command unless the reader echoes direct mode', async () => {
    const replies = [
      [0x00, 0x01, proto.P_MS_REMOTE], // the reader stays in remote mode
      [0x00, 0x01], // too short
    ];
    for (const payload of replies) {
      for (const run of [
        (s: SiMainStation) => getStationTime(s),
        (s: SiMainStation) => setStationTime(s, SAT_PM),
      ]) {
        const transport = reader(payload);
        await assert.rejects(run(new SiMainStation(transport)), /mode 0x4d/);
        assert.deepEqual(clockCommands(transport), []);
      }
    }
  });

  test('coupled: no clock command unless the reader echoes remote mode, then direct again', async () => {
    const replies = [
      [0x00, 0x01, proto.P_MS_DIRECT], // the reader stays in direct mode
      [0x00, 0x01], // too short
    ];
    for (const payload of replies) {
      for (const run of [
        (s: SiMainStation) => getCoupledStationTime(s, { sleep: noSleep }),
        (s: SiMainStation) => setCoupledStationTime(s, SAT_PM, { sleep: noSleep }),
      ]) {
        const transport = reader(payload);
        await assert.rejects(run(new SiMainStation(transport)), /mode 0x53/);
        assert.deepEqual(clockCommands(transport), []);
        assert.deepEqual(transport.sent.at(-1), {
          command: proto.cmd.SET_MS,
          parameters: [proto.P_MS_DIRECT],
        });
      }
    }
  });
});

describe('station clock, restoring direct mode', () => {
  const fast = { sleep: noSleep, maxRetries: 2, attemptTimeoutMs: 20 };
  /** A reader whose SET_MS(mode) replies come from `ms`; the coupled station
   * answers the rest unless `asleep`. */
  const reader = (ms: (mode: number) => Reply, asleep = false) =>
    new FakeTransport((command, parameters) => {
      if (command === proto.cmd.SET_MS) return ms(parameters[0]!);
      if (asleep) return 'silent';
      if (command === proto.cmd.SET_TIME) return timeReply(command, parameters);
      if (command === proto.cmd.GET_TIME) return timeReply(command, SAT_PM_BYTES);
      return undefined;
    });
  const echo = (mode: number) => msReply([mode]);

  test('restores direct mode even when the switch to remote got no reply', async () => {
    const transport = reader((mode) => (mode === proto.P_MS_REMOTE ? undefined : echo(mode)));
    await assert.rejects(
      setCoupledStationTime(new SiMainStation(transport), SAT_PM, fast),
      (err: Error) => !(err instanceof ReaderModeUnknownError) && /0xf0/.test(err.message)
    );
    assert.equal(transport.sent.filter((s) => s.command === proto.cmd.SET_TIME).length, 0);
    assert.deepEqual(transport.sent.at(-1), {
      command: proto.cmd.SET_MS,
      parameters: [proto.P_MS_DIRECT],
    });
  });

  test('a clock set but direct mode unconfirmed: the result comes with the error', async () => {
    const lost = (mode: number) => (mode === proto.P_MS_DIRECT ? undefined : echo(mode));
    const stuck = () => echo(proto.P_MS_REMOTE); // the reader stays in remote mode
    for (const ms of [lost, stuck]) {
      const transport = reader(ms);
      const err: unknown = await setCoupledStationTime(
        new SiMainStation(transport),
        SAT_PM,
        fast
      ).then(
        () => assert.fail('resolved although direct mode was not confirmed'),
        (e: unknown) => e
      );
      assert.ok(err instanceof ReaderModeUnknownError);
      assert.ok(err.operation.ok, 'the clock was set');
      assert.equal((err.operation.value as { stationCode: number }).stationCode, 31);
      assert.ok(err.cause instanceof Error);
    }
  });

  test('when the operation and the restore both fail, both errors are there', async () => {
    const transport = reader(
      (mode) => (mode === proto.P_MS_DIRECT ? undefined : echo(mode)),
      true // the coupled station never answers
    );
    const err: unknown = await getCoupledStationTime(new SiMainStation(transport), fast).then(
      () => assert.fail('resolved'),
      (e: unknown) => e
    );
    assert.ok(err instanceof ReaderModeUnknownError);
    assert.ok(!err.operation.ok);
    assert.ok(err.operation.error instanceof CoupledStationAsleepError);
    assert.ok(err.cause instanceof Error);
    assert.match(err.message, /asleep/);
    assert.match(err.message, /direct mode/);
  });
});

describe('station clock and the readout handshake', () => {
  test('readCards writes no config to a reader that does not echo direct mode', async () => {
    // A reader left in remote mode would pass the config writes to the
    // station on top of it.
    const transport = new FakeTransport((command) =>
      command === proto.cmd.SET_MS ? msReply([proto.P_MS_REMOTE]) : undefined
    );
    await assert.rejects(new SiMainStation(transport).readCards(), /did not report mode 0x4d/);
    assert.deepEqual(commands(transport), [proto.cmd.SET_MS]);
  });

  test('readCards started during a coupled set waits for it, and SET_TIME reaches the coupled station', async () => {
    // The reader switches mode when SET_MS arrives; who answers depends on it:
    // the coupled station is code 2, the reader itself code 31.
    let mode: number = proto.P_MS_DIRECT;
    let release!: () => void;
    const held = new Promise<void>((resolve) => (release = resolve));
    const modeAt: { [command: number]: number } = {};
    const transport: FakeTransport = new FakeTransport((command, parameters, nth) => {
      const code = mode === proto.P_MS_REMOTE ? 0x02 : 0x1f;
      if (command === proto.cmd.SET_MS) {
        mode = parameters[0]!;
        // Pause the coupled set after the switch: hold the first reply.
        if (mode !== proto.P_MS_REMOTE || nth > 0) return msReply(parameters);
        void held.then(() => transport.emit('data', msReply(parameters)));
        return undefined;
      }
      modeAt[command] = mode;
      if (command === proto.cmd.SET_TIME || command === proto.cmd.GET_TIME)
        return frame(command, [0x00, code, ...SAT_PM_BYTES]);
      if (command === proto.cmd.GET_SYS_VAL)
        return frame(command, [0x00, code, 0x00, ...new Array<number>(parameters[1]!).fill(0)]);
      if (command === proto.cmd.SET_SYS_VAL) return frame(command, [0x00, code, parameters[0]!]);
      return undefined;
    });
    const station = new SiMainStation(transport);

    const set = setCoupledStationTime(station, SAT_PM, { sleep: noSleep });
    while (transport.sent.length === 0) await new Promise(setImmediate);
    const handshake = station.readCards({ reprogram: true });
    await new Promise((resolve) => setTimeout(resolve, 50)); // readCards gets its chance
    release();
    const [t] = await Promise.all([set, handshake]);

    assert.equal(modeAt[proto.cmd.SET_TIME], proto.P_MS_REMOTE);
    assert.equal(t.stationCode, 2);
    const { SET_MS, SET_TIME, GET_TIME, GET_SYS_VAL } = proto.cmd;
    assert.deepEqual(
      transport.sent.slice(0, 10).map((s) => (s.command === SET_MS ? s.parameters[0] : s.command)),
      [
        proto.P_MS_REMOTE,
        GET_SYS_VAL, // contact first
        GET_TIME,
        GET_SYS_VAL, // the same unit, last before the write
        SET_TIME,
        GET_TIME,
        GET_SYS_VAL, // the same unit
        proto.P_MS_DIRECT,
        proto.P_MS_DIRECT,
        GET_SYS_VAL,
      ]
    );
    assert.equal(modeAt[GET_SYS_VAL], proto.P_MS_DIRECT);
  });
});

describe('station clock, a lost write reply', () => {
  const fast = { sleep: noSleep, maxRetries: 2, attemptTimeoutMs: 20 };
  /** A coupled station that keeps `clock` (the 7 time bytes): it applies each
   * SET_TIME but loses the reply when `dropWrites`; it answers GET_TIME unless
   * `silent` says so, and nothing when `asleep`. */
  const coupled = (o: { dropWrites?: boolean; silent?: () => boolean; asleep?: boolean }) => {
    let clock = [26, 1, 1, 0x08, 0x00, 0x00, 0]; // 2026-01-01, far off
    return new FakeTransport((command, parameters) => {
      if (command === proto.cmd.SET_MS) return msReply(parameters);
      if (o.asleep) return 'silent';
      if (command === proto.cmd.SET_TIME) {
        clock = parameters;
        return o.dropWrites ? undefined : timeReply(command, parameters);
      }
      if (command === proto.cmd.GET_TIME && !o.silent?.()) return timeReply(command, clock);
      return undefined;
    });
  };

  test('contact first: an asleep station gets no SET_TIME and is reported asleep', async () => {
    const transport = coupled({ asleep: true });
    await assert.rejects(
      setCoupledStationTime(new SiMainStation(transport), SAT_PM, fast),
      CoupledStationAsleepError
    );
    assert.deepEqual(
      transport.sent.filter((s) => s.command === proto.cmd.SET_TIME),
      []
    );
  });

  test('a station that answered the memory read is not reported asleep', async () => {
    // The link fails after contact: every GET_TIME is refused.
    for (const run of [
      (s: SiMainStation) => getCoupledStationTime(s, fast),
      (s: SiMainStation) => setCoupledStationTime(s, SAT_PM, fast),
    ]) {
      const transport = coupled({ silent: () => true });
      await assert.rejects(
        run(new SiMainStation(transport)),
        (err: Error) => !(err instanceof CoupledStationAsleepError) && /0xf7/.test(err.message)
      );
      assert.ok(!commands(transport).includes(proto.cmd.SET_TIME));
      assert.deepEqual(transport.sent.at(-1)?.parameters, [proto.P_MS_DIRECT]);
    }
  });

  test('the station sets its clock but the reply is lost: unknown write, with the read-back', async () => {
    let clock = SAT_PM.getTime();
    const transport = coupled({ dropWrites: true });
    const err: unknown = await setCoupledStationTime(new SiMainStation(transport), SAT_PM, {
      ...fast,
      now: () => clock++,
    }).then(
      () => assert.fail('resolved although no write was confirmed'),
      (e: unknown) => e
    );
    assert.ok(err instanceof ClockWriteUnknownError, String(err));
    assert.ok(!(err instanceof CoupledStationAsleepError));
    // The read-back shows the write took: the clock is within a few ms.
    assert.ok(
      err.readBack && Math.abs(err.readBack.offsetMs) < 100,
      String(err.readBack?.offsetMs)
    );
    const { GET_SYS_VAL, GET_TIME, SET_TIME } = proto.cmd;
    assert.deepEqual(
      transport.sent.filter((s) => s.command !== proto.cmd.SET_MS).map((s) => s.command),
      [GET_SYS_VAL, GET_TIME, GET_SYS_VAL, SET_TIME, GET_TIME, GET_SYS_VAL]
    );
  });

  test('a confirmed write whose read-back fails says the clock was set', async () => {
    const transport = new FakeTransport((command, parameters, nth) => {
      if (command === proto.cmd.SET_MS) return msReply(parameters);
      if (command === proto.cmd.SET_TIME) return timeReply(command, parameters);
      if (command === proto.cmd.GET_TIME)
        return nth === 0 ? timeReply(command, SAT_PM_BYTES) : 'nak';
      return undefined;
    });
    const err: unknown = await setStationTime(new SiMainStation(transport), SAT_PM).then(
      () => assert.fail('resolved although the read-back failed'),
      (e: unknown) => e
    );
    assert.ok(err instanceof ClockReadBackError, String(err));
    assert.equal(err.written, true);
    assert.equal(err.before?.time.getTime(), SAT_PM.getTime());
    assert.match(
      err.message,
      /confirmed SET_TIME, but reading the clock back or checking the unit failed/
    );
    assert.ok(err.cause instanceof Error);
  });

  test('failures with odd values keep their error types', async () => {
    // A transport may reject with anything: here an object String() cannot convert,
    // or an Error with such a message.
    for (const odd of [
      Object.create(null) as unknown,
      Object.assign(new Error(), { message: Object.create(null) as string }),
    ]) {
      /** Station 31; SET_TIME gets `write`, GET_TIME after the first one is rejected with `odd`. */
      const station = (write: 'confirm' | 'reject' | 'odd'): ISiStation => {
        let reads = 0;
        return {
          sendMessage(m) {
            if (!('command' in m)) return Promise.reject(new Error('unexpected'));
            const { command, parameters: p } = m;
            if (command === proto.cmd.SET_MS) return Promise.resolve([[command, 3, 0, 31, p[0]!]]);
            if (command === proto.cmd.SET_TIME) {
              if (write === 'confirm') return Promise.resolve([[command, 9, 0, 31, ...p]]);
              return Promise.reject(write === 'odd' ? odd : new Error('no reply'));
            }
            if (reads++ === 0) return Promise.resolve([[command, 9, 0, 31, ...SAT_PM_BYTES]]);
            return Promise.reject(odd);
          },
        };
      };
      const failure = (write: 'confirm' | 'reject' | 'odd') =>
        setStationTime(station(write), SAT_PM).then(
          () => assert.fail('resolved'),
          (e: unknown) => e
        );
      const unknown = await failure('reject');
      assert.ok(unknown instanceof ClockWriteUnknownError, String(unknown));
      assert.match(String((unknown.cause as Error).message), /no reply/);
      assert.ok((await failure('odd')) instanceof ClockWriteUnknownError);
      const readBack = await failure('confirm');
      assert.ok(readBack instanceof ClockReadBackError, String(readBack));
      assert.equal(readBack.written, true);
    }
  });

  test('the write reply and the read-back are both lost: unknown write, no read-back', async () => {
    let reads = 0;
    const transport = coupled({ dropWrites: true, silent: () => reads++ > 0 });
    const err: unknown = await setCoupledStationTime(
      new SiMainStation(transport),
      SAT_PM,
      fast
    ).then(
      () => assert.fail('resolved'),
      (e: unknown) => e
    );
    assert.ok(err instanceof ClockWriteUnknownError, String(err));
    assert.equal(err.readBack, undefined);
    assert.match(err.message, /may or may not/);
  });
});

describe('station clock, reply length', () => {
  // Both replies carry 9 payload bytes: CN1 CN0 and the 7 time bytes.
  const lengths: [string, number[], boolean][] = [
    ['valid', [0x00, 0x1f, ...SAT_PM_BYTES], true],
    ['too short', [0x00, 0x1f, ...SAT_PM_BYTES.slice(0, 6)], false],
    ['too long', [0x00, 0x1f, ...SAT_PM_BYTES, 0x00], false],
  ];

  test('GET_TIME: only a reply of exactly 9 payload bytes is read', async () => {
    for (const [name, payload, ok] of lengths) {
      const transport = new FakeTransport((command, parameters) => {
        if (command === proto.cmd.SET_MS) return msReply(parameters);
        if (command === proto.cmd.GET_TIME) return frame(command, payload);
        return undefined;
      });
      const read = getStationTime(new SiMainStation(transport));
      if (ok) assert.equal((await read).time.getTime(), SAT_PM.getTime(), name);
      else await assert.rejects(read, /no valid time/, name);
    }
  });

  test('SET_TIME: a reply not of 9 payload bytes leaves the write unknown', async () => {
    for (const [name, payload, ok] of lengths) {
      const transport = new FakeTransport((command, parameters) => {
        if (command === proto.cmd.SET_MS) return msReply(parameters);
        if (command === proto.cmd.SET_TIME) return frame(command, payload);
        if (command === proto.cmd.GET_TIME) return timeReply(command, SAT_PM_BYTES);
        return undefined;
      });
      const set = setStationTime(new SiMainStation(transport), SAT_PM);
      if (ok) await set;
      else {
        const err: unknown = await set.then(
          () => assert.fail(`${name}: resolved`),
          (e: unknown) => e
        );
        assert.ok(err instanceof ClockWriteUnknownError, `${name}: ${String(err)}`);
        assert.ok(err.readBack, name);
      }
    }
  });
});

/** A station `truth` ms off the computer, behind a link: `to` ms pass before
 * it acts on a request (reads or sets its clock; time inside the station
 * counts here), then `back` ms before its reply arrives. */
function linkedStation(
  to: (command: number, nth: number) => number,
  back: (command: number, nth: number) => number,
  /** Another reply to command `nth`; a SET_TIME answered so is not applied. */
  other: (command: number, nth: number, parameters: number[]) => Reply = () => undefined,
  /** The code in its clock replies. */
  code = 0x1f
) {
  /** `ahead`: each SET_TIME's time minus the computer's clock as it was sent. */
  const s = { clock: SAT_PM.getTime(), truth: 0, ahead: [] as number[] };
  const transport = new FakeTransport((command, parameters, nth) => {
    const written = () => arr2date(parameters, new Date(Date.UTC(2099, 0)))!.getTime();
    if (command === proto.cmd.SET_TIME) s.ahead.push(written() - s.clock);
    s.clock += to(command, nth);
    let reply = other(command, nth, parameters);
    if (command === proto.cmd.SET_MS) reply = msReply(parameters);
    if (reply !== undefined) {
      // answered as `other` says
    } else if (command === proto.cmd.SET_TIME) {
      s.truth = written() - s.clock;
      reply = frame(command, [0x00, code, ...parameters]);
    } else if (command === proto.cmd.GET_TIME)
      reply = frame(command, [0x00, code, ...date2arr(new Date(s.clock + s.truth))]);
    s.clock += back(command, nth);
    return reply;
  });
  return Object.assign(s, {
    transport,
    options: { now: () => s.clock, sleep: noSleep },
  });
}

describe('station clock, precision over a slow link', () => {
  // Stations read their clock as they answer (on hardware, reads of one clock agree
  // against the reply's arrival, not against the request).
  test('a station that takes 125 ms to answer is not shown half of it off', async () => {
    const s = linkedStation(
      () => 125,
      () => 4
    );
    const t = await getStationTime(new SiMainStation(s.transport), s.options);
    // 1/256 s is the finest the station keeps, and the reply takes 4 ms.
    assert.ok(Math.abs(t.offsetMs - s.truth) <= 8, `shown ${t.offsetMs} ms off`);
    assert.equal(t.uncertaintyMs, 129);
  });

  test('the offset holds within its uncertainty whichever leg is slow', async () => {
    for (const [to, back] of [
      [125, 4],
      [4, 125],
      [2000, 0],
      [0, 2000],
    ] as const) {
      const s = linkedStation(
        () => to,
        () => back
      );
      const t = await getStationTime(new SiMainStation(s.transport), s.options);
      assert.ok(Math.abs(t.offsetMs - s.truth) <= t.uncertaintyMs, `${to}/${back}: ${t.offsetMs}`);
    }
  });

  test('a station that sets its clock on arrival, slow way back: within a step', async () => {
    // Like a BSF9 coupled on a BSM8: the request takes 40 ms, the station 20 ms
    // to read its clock, the reply 20 ms back through the reader.
    for (const set of [setStationTime, setCoupledStationTime]) {
      const s = linkedStation(
        (c) => (c === proto.cmd.GET_TIME ? 60 : 40),
        (c) => (c === proto.cmd.SET_TIME ? 40 : 20)
      );
      const t = await set(new SiMainStation(s.transport), new Date(s.clock), s.options);
      assert.ok(Math.abs(s.truth) <= 4, `${set.name}: the station is left ${s.truth} ms off`);
      assert.ok(Math.abs(t.offsetMs - s.truth) <= t.uncertaintyMs, set.name);
      // Read back some 20-28 ms behind (the way back), under 30: not corrected.
      assert.equal(s.ahead.length, 1, set.name);
    }
  });
});

describe('station clock, set corrected from the read-back', () => {
  // Like a BSM8 measured on hardware: 125 ms pass before the station reads or sets its
  // clock, and it lands 60 ms behind after the first write.
  const slowStation = (other?: (command: number, nth: number, parameters: number[]) => Reply) =>
    linkedStation(
      (c) => (c === proto.cmd.SET_MS ? 4 : 125),
      () => 4,
      other
    );
  const { SET_TIME, GET_TIME } = proto.cmd;
  /** The correction (the second SET_TIME) refused. */
  const refused = (c: number, nth: number): Reply =>
    c === SET_TIME && nth === 1 ? 'nak' : undefined;

  test('a station that sets its clock late is corrected once', async () => {
    for (const set of [setStationTime, setCoupledStationTime]) {
      const s = slowStation();
      const t = await set(new SiMainStation(s.transport), new Date(s.clock), s.options);
      // Left the reply's 4 ms ahead, plus up to two 1/256 s steps.
      assert.ok(Math.abs(s.truth) <= 12, `${set.name}: the station is left ${s.truth} ms off`);
      assert.equal(s.ahead.length, 2, set.name);
      assert.ok(Math.abs(t.offsetMs - s.truth) <= t.uncertaintyMs, set.name);
    }
  });

  test('a refused correction leaves the confirmed first write: its read-back is the result', async () => {
    for (const set of [setStationTime, setCoupledStationTime]) {
      const s = slowStation(refused);
      const t = await set(new SiMainStation(s.transport), new Date(s.clock), s.options);
      assert.equal(s.ahead.length, 2, set.name);
      assert.ok(Math.abs(t.offsetMs - s.truth) <= t.uncertaintyMs, set.name);
    }
  });

  test('a correction confirmed by another station fails the set, even when the first answers on', async () => {
    // Its reply of 7 time bytes, or of 6 or 8: the code counts before the length.
    const replies = [(p: number[]) => p, (p: number[]) => p.slice(1), (p: number[]) => [...p, 0]];
    for (const set of [setStationTime, setCoupledStationTime]) {
      for (const reply of replies) {
        const s = slowStation((c, nth, p) =>
          c === SET_TIME && nth === 1 ? frame(c, [0x00, 0x20, ...reply(p)]) : undefined
        );
        await assert.rejects(
          set(new SiMainStation(s.transport), new Date(s.clock), s.options),
          (err: Error) =>
            err instanceof ClockWriteUnknownError && /station 32 answered/.test(err.message)
        );
      }
    }
  });

  test('a refused correction whose read-back fails: the read-back error is the cause', async () => {
    for (const set of [setStationTime, setCoupledStationTime]) {
      const s = slowStation(
        (c, nth) =>
          refused(c, nth) ??
          (c === GET_TIME && nth >= 2 ? frame(c, [0x00, 0x20, ...SAT_PM_BYTES]) : undefined)
      );
      const err: unknown = await set(
        new SiMainStation(s.transport),
        new Date(s.clock),
        s.options
      ).then(
        () => assert.fail('resolved'),
        (e: unknown) => e
      );
      assert.ok(err instanceof ClockReadBackError, `${set.name}: ${String(err)}`);
      assert.match(String((err.cause as Error).message), /station 32 answered GET_TIME/, set.name);
    }
  });

  test('coupled, the unit is checked again before the correction is written', async () => {
    const s = slowStation();
    await setCoupledStationTime(new SiMainStation(s.transport), new Date(s.clock), s.options);
    const { GET_SYS_VAL, GET_TIME, SET_TIME } = proto.cmd;
    assert.deepEqual(
      commands(s.transport).filter((c) => c !== proto.cmd.SET_MS),
      [
        GET_SYS_VAL,
        GET_TIME,
        GET_SYS_VAL,
        SET_TIME,
        GET_TIME,
        GET_SYS_VAL,
        SET_TIME,
        GET_TIME,
        GET_SYS_VAL,
      ]
    );
  });

  test('corrects towards the date asked for, not the computer clock', async () => {
    const s = slowStation();
    const hour = 3_600_000;
    await setStationTime(new SiMainStation(s.transport), new Date(s.clock + hour), s.options);
    assert.ok(Math.abs(s.truth - hour) <= 12, `left ${s.truth - hour} ms off`);
  });

  test('a slow read-back does not correct the clock', async () => {
    // Set right on arrival, but every read after the write comes back 400 ms late.
    const s = linkedStation(
      (c) => (c === proto.cmd.GET_TIME ? 60 : 40),
      (c, nth) => (c === proto.cmd.GET_TIME ? (nth === 0 ? 20 : 400) : 40)
    );
    await setStationTime(new SiMainStation(s.transport), new Date(s.clock), s.options);
    assert.ok(Math.abs(s.truth) <= 4, `the station is left ${s.truth} ms off`);
    assert.equal(s.ahead.length, 1);
  });

  test('an error the link cannot explain is left alone', async () => {
    // A station that keeps its clock 1 s behind whatever it is sent.
    let clock = SAT_PM.getTime();
    const transport = new FakeTransport((command, parameters) => {
      clock += 10;
      if (command === proto.cmd.SET_MS) return msReply(parameters);
      if (command === proto.cmd.SET_TIME) return timeReply(command, parameters);
      if (command === proto.cmd.GET_TIME)
        return timeReply(command, date2arr(new Date(clock - 1000)));
      return undefined;
    });
    const t = await setStationTime(new SiMainStation(transport), SAT_PM, { now: () => clock });
    assert.equal(transport.sent.filter((c) => c.command === proto.cmd.SET_TIME).length, 1);
    assert.ok(t.offsetMs <= -1000, String(t.offsetMs));
  });
});

describe('station clock, slow reads', () => {
  const reads = (s: { transport: FakeTransport }) =>
    commands(s.transport).filter((c) => c === proto.cmd.GET_TIME).length;

  test('one slow reply: the read is redone, and the quick one times the write', async () => {
    for (const set of [setStationTime, setCoupledStationTime]) {
      const s = linkedStation(
        (c) => (c === proto.cmd.GET_TIME ? 60 : 40),
        (c, nth) =>
          c === proto.cmd.GET_TIME && nth === 0 ? 600 : c === proto.cmd.SET_TIME ? 40 : 20
      );
      await set(new SiMainStation(s.transport), new Date(s.clock), s.options);
      assert.ok(Math.abs(s.truth) <= 4, `${set.name}: the station is left ${s.truth} ms off`);
      assert.equal(reads(s), 3, set.name); // slow, quick, the read-back
    }
  });

  test('slow on the way back only: no time added, so the clock is still set right', async () => {
    // As over the pty rig: replies come 2 s late, requests arrive at once.
    for (const set of [setStationTime, setCoupledStationTime]) {
      const s = linkedStation(
        () => 0,
        () => 2000
      );
      const t = await set(new SiMainStation(s.transport), new Date(s.clock), s.options);
      assert.ok(Math.abs(s.truth) <= 4, `${set.name}: the station is left ${s.truth} ms off`);
      assert.deepEqual(s.ahead, [0], set.name);
      assert.equal(reads(s), 8, set.name); // 4 before the write, 4 after
      assert.ok(t.uncertaintyMs >= 2000, set.name);
    }
  });

  test('a slow read is kept when its redo gets no reply', async () => {
    let clock = SAT_PM.getTime();
    const transport = new FakeTransport((command, parameters, nth) => {
      if (command === proto.cmd.SET_MS) return msReply(parameters);
      if (command !== proto.cmd.GET_TIME) return undefined;
      clock += 300;
      return nth === 0 ? timeReply(command, SAT_PM_BYTES) : 'nak';
    });
    const t = await getStationTime(new SiMainStation(transport), { now: () => clock });
    assert.equal(t.uncertaintyMs, 300);
    assert.equal(commands(transport).filter((c) => c === proto.cmd.GET_TIME).length, 2);
  });

  test('no redo after a retried read: a late reply would be taken for it', async () => {
    // The first attempt's reply comes after the retry went out and is taken
    // for the retry's; the retry's own reply is still on its way.
    let clock = SAT_PM.getTime();
    const transport = new FakeTransport((command, parameters, nth) => {
      if (command === proto.cmd.SET_MS) return msReply(parameters);
      if (command !== proto.cmd.GET_TIME) return undefined;
      if (nth === 0) clock += 400;
      return { afterMs: 30 + 20 * nth, frame: timeReply(command, date2arr(new Date(clock))) };
    });
    const t = await getCoupledStationTime(new SiMainStation(transport), {
      now: () => clock,
      sleep: noSleep,
      attemptTimeoutMs: 20,
    });
    assert.equal(commands(transport).filter((c) => c === proto.cmd.GET_TIME).length, 2);
    assert.ok(t.uncertaintyMs >= 400, String(t.uncertaintyMs));
  });

  test('a computer clock stepped back during the first read sends nothing behind', async () => {
    // NTP steps the clock 5 s back while the first read is out: its round trip is negative.
    const s = linkedStation(
      (c, nth) => (c === proto.cmd.GET_TIME && nth === 0 ? -5000 : 4),
      () => 4
    );
    const t = await setStationTime(new SiMainStation(s.transport), new Date(s.clock), s.options);
    assert.ok(s.ahead[0]! >= -4, String(s.ahead[0]));
    // A read timed against a clock that stepped is no `before`.
    assert.ok(!('before' in t));
  });

  test('the time is sent at most 75 ms ahead', async () => {
    // The station takes 200 ms to answer a read: half the round trip is 102 ms.
    const s = linkedStation(
      (c) => (c === proto.cmd.GET_TIME ? 200 : 4),
      () => 4
    );
    await setStationTime(new SiMainStation(s.transport), new Date(s.clock), s.options);
    assert.ok(s.ahead[0]! <= 75 && s.ahead[0]! >= 71, String(s.ahead[0]));
  });
});

describe('station clock, set', () => {
  test('takes the time to set at the call, before the reader switches mode', async () => {
    for (const set of [setStationTime, setCoupledStationTime]) {
      let clock = SAT_PM.getTime();
      const transport = new FakeTransport((command, parameters) => {
        if (command === proto.cmd.SET_MS) {
          clock += 1500; // a slow mode switch
          return msReply(parameters);
        }
        if (command === proto.cmd.SET_TIME) return timeReply(command, parameters);
        if (command === proto.cmd.GET_TIME) return timeReply(command, SAT_PM_BYTES);
        return undefined;
      });
      await set(new SiMainStation(transport), SAT_PM, { now: () => clock, sleep: noSleep });
      // 13:05:09.000: the 1.5 s the switch took.
      assert.deepEqual(
        transport.sent.find((s) => s.command === proto.cmd.SET_TIME)?.parameters,
        [26, 12, 12, 0x0d, 0x0f, 0x45, 0x00],
        set.name
      );
    }
  });

  test('sets a station whose clock was never set', async () => {
    // Year byte 0x30, month 0, day 0: no time to show, but the station answers.
    for (const set of [setStationTime, setCoupledStationTime]) {
      let written: number[] | undefined;
      const transport = new FakeTransport((command, parameters) => {
        if (command === proto.cmd.SET_MS) return msReply(parameters);
        if (command === proto.cmd.SET_TIME) written = parameters;
        if (command === proto.cmd.SET_TIME || command === proto.cmd.GET_TIME)
          return timeReply(command, written ?? [0x30, 0, 0, 0, 0, 0, 0]);
        return undefined;
      });
      const t = await set(new SiMainStation(transport), SAT_PM, {
        now: () => SAT_PM.getTime(),
        sleep: noSleep,
      });
      assert.equal(t.time.getTime(), SAT_PM.getTime(), set.name);
      // The clock before the write cannot be decoded: no `before`.
      assert.ok(!('before' in t), set.name);
    }
  });

  test('returns the clock as read before the write', async () => {
    for (const set of [setStationTime, setCoupledStationTime]) {
      let clock = [26, 1, 1, 0x08, 0x00, 0x00, 0]; // Thursday 2026-01-01 00:00, far off
      const transport = new FakeTransport((command, parameters) => {
        if (command === proto.cmd.SET_MS) return msReply(parameters);
        if (command === proto.cmd.SET_TIME) clock = parameters;
        if (command === proto.cmd.SET_TIME || command === proto.cmd.GET_TIME)
          return timeReply(command, clock);
        return undefined;
      });
      const t = await set(new SiMainStation(transport), SAT_PM, {
        now: () => SAT_PM.getTime(),
        sleep: noSleep,
      });
      assert.equal(t.time.getTime(), SAT_PM.getTime(), set.name);
      assert.equal(t.before?.time.getTime(), new Date(2026, 0, 1).getTime(), set.name);
      assert.equal(t.before?.weekday, 4, set.name);
      assert.equal(t.before?.offsetMs, new Date(2026, 0, 1).getTime() - SAT_PM.getTime(), set.name);
    }
  });

  test('refuses a date the station cannot hold before sending anything', async () => {
    for (const set of [setStationTime, setCoupledStationTime]) {
      for (const date of [new Date(NaN), new Date(1999, 11, 31), new Date(2100, 0, 1)]) {
        const transport = new FakeTransport(() => undefined);
        await assert.rejects(set(new SiMainStation(transport), date), RangeError);
        assert.deepEqual(transport.sent, []);
      }
    }
  });

  test('a direct and a coupled set on one reader run one after the other', async () => {
    const transport = new FakeTransport((command, parameters) => {
      if (command === proto.cmd.SET_MS) return msReply(parameters);
      if (command === proto.cmd.SET_TIME) return timeReply(command, parameters);
      if (command === proto.cmd.GET_TIME) return timeReply(command, SAT_PM_BYTES);
      return undefined;
    });
    const station = new SiMainStation(transport);

    await Promise.all([
      setStationTime(station, SAT_PM),
      setCoupledStationTime(station, SAT_PM, { sleep: noSleep }),
    ]);

    const { SET_MS, SET_TIME, GET_TIME, GET_SYS_VAL } = proto.cmd;
    assert.deepEqual(
      transport.sent.map((s) => (s.command === SET_MS ? s.parameters[0] : s.command)),
      [
        proto.P_MS_DIRECT,
        GET_TIME,
        SET_TIME,
        GET_TIME,
        proto.P_MS_REMOTE,
        GET_SYS_VAL,
        GET_TIME,
        GET_SYS_VAL,
        SET_TIME,
        GET_TIME,
        GET_SYS_VAL,
        proto.P_MS_DIRECT,
      ]
    );
  });
});

describe('station clock, coupled', () => {
  test('getCoupledStationTime: remote mode, GET_SYS_VAL, retried GET_TIME, the unit, direct mode again', async () => {
    const transport = new FakeTransport((command, parameters, nth) => {
      if (command === proto.cmd.SET_MS) return msReply(parameters);
      if (command === proto.cmd.GET_TIME)
        return nth === 0 ? 'nak' : timeReply(command, SAT_PM_BYTES);
      return undefined;
    });

    const t = await getCoupledStationTime(new SiMainStation(transport), { sleep: noSleep });

    assert.deepEqual(transport.sent, [
      { command: proto.cmd.SET_MS, parameters: [proto.P_MS_REMOTE] },
      { command: proto.cmd.GET_SYS_VAL, parameters: [0x00, 0x80] },
      { command: proto.cmd.GET_TIME, parameters: [] },
      { command: proto.cmd.GET_TIME, parameters: [] },
      { command: proto.cmd.GET_SYS_VAL, parameters: [0x00, 0x04] },
      { command: proto.cmd.SET_MS, parameters: [proto.P_MS_DIRECT] },
    ]);
    assert.equal(t.time.getTime(), SAT_PM.getTime());
    assert.equal(t.serialNumber, 505050);
    assert.equal(t.mode, StationMode.Clear);
  });

  test('serial number and mode from a GET_SYS_VAL reply captured on hardware', async () => {
    // The reader in tests/fixtures/bench (2026-05-13): serial number 593656,
    // code 10, readout mode. A coupled station answers in the same layout.
    const bench = readFileSync(
      new URL('../../tests/fixtures/bench/si9-bench-001.bytes.hex', import.meta.url),
      'utf-8'
    )
      .split('\n')
      .filter((line) => line.startsWith('in '))
      .flatMap((line) => line.slice(3).trim().split(/\s+/))
      .map((tok) => parseInt(tok, 16));
    const at = bench.findIndex((b, i) => b === 0x02 && bench[i + 1] === proto.cmd.GET_SYS_VAL);
    // STX, command, length, the payload, CRC (2 bytes), ETX.
    const reply = bench.slice(at, at + 6 + bench[at + 2]!);
    const transport = new FakeTransport((command, parameters, nth) => {
      if (command === proto.cmd.SET_MS) return msReply(parameters);
      // Then the unit check: the first bytes of the same memory.
      if (command === proto.cmd.GET_SYS_VAL)
        return nth === 0 ? reply : frame(command, [0x00, 0x0a, 0x00, ...reply.slice(6, 10)]);
      if (command === proto.cmd.GET_TIME) return frame(command, [0x00, 0x0a, ...SAT_PM_BYTES]);
      return undefined;
    });

    const t = await getCoupledStationTime(new SiMainStation(transport), { sleep: noSleep });

    assert.equal(t.serialNumber, 593656);
    assert.equal(t.mode, StationMode.Readout);
  });

  test('serial number and mode of the six labelled units in __fixtures__/station-info-captures.md', async () => {
    // Each unit's memory at 0x00 and 0x70, as read on the bench, against its label.
    const windows = readFileSync(
      new URL('./__fixtures__/station-info-captures.md', import.meta.url),
      'utf-8'
    )
      .split('\n')
      .filter((line) => /^raw 0x(00|70) /.test(line))
      .map((line) =>
        line
          .split(':')[1]!
          .split('->')[0]!
          .trim()
          .split(' ')
          .map((h) => parseInt(h, 16))
      );
    const labels = [
      [589578, StationMode.BeaconControl], // 110, a numbered control
      [184723, StationMode.BeaconControl], // 136, a numbered control
      [183624, StationMode.Finish],
      [120073, StationMode.Clear],
      [85702, StationMode.Start],
      [118675, StationMode.Check],
    ];
    assert.equal(windows.length, 2 * labels.length);
    for (const [i, [serialNumber, mode]] of labels.entries()) {
      const memory = new Array<number>(128).fill(0);
      memory.splice(0x00, 8, ...windows[2 * i]!);
      memory.splice(0x70, 8, ...windows[2 * i + 1]!);
      const code = memory[0x72]!;
      const transport = new FakeTransport((command, parameters) => {
        if (command === proto.cmd.SET_MS) return msReply(parameters);
        if (command === proto.cmd.GET_SYS_VAL)
          return frame(command, [0x00, code, 0x00, ...memory.slice(0, parameters[1])]);
        if (command === proto.cmd.GET_TIME) return frame(command, [0x00, code, ...SAT_PM_BYTES]);
        return undefined;
      });
      const t = await getCoupledStationTime(new SiMainStation(transport), { sleep: noSleep });
      assert.deepEqual([t.serialNumber, t.mode, t.stationCode], [serialNumber, mode, code]);
    }
  });

  test('one station must answer the whole session: another one stops a get, and a set before SET_TIME', async () => {
    // The memory read comes from station 10, the clock from station 31 (swapped meanwhile).
    const transport = () =>
      new FakeTransport((command, parameters) => {
        if (command === proto.cmd.SET_MS) return msReply(parameters);
        if (command === proto.cmd.GET_SYS_VAL) return frame(command, [0x00, 0x0a, 0x00, ...CONFIG]);
        if (command === proto.cmd.SET_TIME) return timeReply(command, parameters);
        if (command === proto.cmd.GET_TIME) return timeReply(command, SAT_PM_BYTES);
        return undefined;
      });
    for (const run of [
      (s: SiMainStation) => getCoupledStationTime(s, { sleep: noSleep }),
      (s: SiMainStation) => setCoupledStationTime(s, SAT_PM, { sleep: noSleep }),
    ]) {
      const t = transport();
      await assert.rejects(run(new SiMainStation(t)), /station 31 answered.*station 10/);
      assert.ok(!commands(t).includes(proto.cmd.SET_TIME));
    }
  });

  test('another station on a slower redo of the first read stops the set before SET_TIME', async () => {
    // Station 31 answers the first read in 300 ms; station 2 the redos, in 350 ms.
    let clock = SAT_PM.getTime();
    const transport = new FakeTransport((command, parameters, nth) => {
      if (command === proto.cmd.SET_MS) return msReply(parameters);
      if (command === proto.cmd.SET_TIME) return timeReply(command, parameters);
      if (command === proto.cmd.GET_TIME) {
        clock += nth === 0 ? 300 : 350;
        return frame(command, [0x00, nth === 0 ? 0x1f : 0x02, ...SAT_PM_BYTES]);
      }
      return undefined;
    });
    await assert.rejects(
      setCoupledStationTime(new SiMainStation(transport), SAT_PM, {
        sleep: noSleep,
        now: () => clock,
      }),
      /station 2 answered/
    );
    assert.ok(!commands(transport).includes(proto.cmd.SET_TIME));
  });

  test('another station on a redo, even with a reply of the wrong length, stops the set', async () => {
    // Station 31 answers the first read in 300 ms; station 2 the redos, 8 bytes, in 350 ms.
    let clock = SAT_PM.getTime();
    const transport = new FakeTransport((command, parameters, nth) => {
      if (command === proto.cmd.SET_MS) return msReply(parameters);
      if (command === proto.cmd.SET_TIME) return timeReply(command, parameters);
      if (command === proto.cmd.GET_TIME) {
        clock += nth === 0 ? 300 : 350;
        return nth === 0
          ? timeReply(command, SAT_PM_BYTES)
          : frame(command, [0x00, 0x02, ...SAT_PM_BYTES.slice(1)]);
      }
      return undefined;
    });
    await assert.rejects(
      setCoupledStationTime(new SiMainStation(transport), SAT_PM, {
        sleep: noSleep,
        now: () => clock,
      }),
      /station 2 answered/
    );
    assert.ok(!commands(transport).includes(proto.cmd.SET_TIME));
  });

  test('direct, the first reply with a code names the station, whatever its length', async () => {
    // A first reply of 8 bytes from 31, or none of a code at all, in 300 ms;
    // then station 31 in 350 ms and station 2 in 20 ms, or 2 then 31.
    for (const first of [[0x00, 0x1f, ...SAT_PM_BYTES.slice(1)], []]) {
      for (const codes of [
        [0x1f, 0x02],
        [0x02, 0x1f],
      ]) {
        let clock = SAT_PM.getTime();
        const transport = new FakeTransport((command, parameters, nth) => {
          if (command === proto.cmd.SET_MS) return msReply(parameters);
          if (command === proto.cmd.SET_TIME) return timeReply(command, parameters);
          if (command === proto.cmd.GET_TIME) {
            clock += [300, 350][nth] ?? 20;
            if (nth === 0) return frame(command, first);
            return frame(command, [0x00, codes[nth - 1]!, ...SAT_PM_BYTES]);
          }
          return undefined;
        });
        await assert.rejects(
          setStationTime(new SiMainStation(transport), SAT_PM, { now: () => clock }),
          // Or, in the set's strict reads, the reply without the time bytes.
          /answered GET_TIME|no valid time/
        );
        assert.ok(!commands(transport).includes(proto.cmd.SET_TIME), `${first.length} ${codes}`);
      }
    }
  });

  test('a lost write reply and another station reading back: no read-back to trust', async () => {
    const transport = new FakeTransport((command, parameters, nth) => {
      if (command === proto.cmd.SET_MS) return msReply(parameters);
      if (command === proto.cmd.GET_TIME)
        return frame(command, [0x00, nth === 0 ? 0x1f : 0x02, ...SAT_PM_BYTES]);
      return undefined; // SET_TIME's reply is lost
    });
    const err: unknown = await setCoupledStationTime(new SiMainStation(transport), SAT_PM, {
      sleep: noSleep,
      maxRetries: 2,
      attemptTimeoutMs: 20,
      now: () => SAT_PM.getTime(),
    }).then(
      () => assert.fail('resolved although no write was confirmed'),
      (e: unknown) => e
    );
    assert.ok(err instanceof ClockWriteUnknownError, String(err));
    assert.equal(err.readBack, undefined);
  });

  test('another station after the write: SET_TIME unknown, or a failed read-back', async () => {
    // Station 31 answers the memory read and the first GET_TIME; then station 2.
    const swapped = (at: number) =>
      new FakeTransport((command, parameters, nth) => {
        if (command === proto.cmd.SET_MS) return msReply(parameters);
        const code = command === at && nth >= (at === proto.cmd.GET_TIME ? 1 : 0) ? 0x02 : 0x1f;
        if (command === proto.cmd.SET_TIME) return frame(command, [0x00, code, ...parameters]);
        if (command === proto.cmd.GET_TIME) return frame(command, [0x00, code, ...SAT_PM_BYTES]);
        return undefined;
      });
    const fast = {
      sleep: noSleep,
      maxRetries: 2,
      attemptTimeoutMs: 20,
      now: () => SAT_PM.getTime(),
    };
    await assert.rejects(
      setCoupledStationTime(new SiMainStation(swapped(proto.cmd.SET_TIME)), SAT_PM, fast),
      (err: Error) =>
        err instanceof ClockWriteUnknownError && /station 2 answered/.test(err.message)
    );
    await assert.rejects(
      setCoupledStationTime(new SiMainStation(swapped(proto.cmd.GET_TIME)), SAT_PM, fast),
      (err: Error) => err instanceof ClockReadBackError && /station 2 answered/.test(err.message)
    );
  });

  test('a set reads serial number and mode before it writes, and a bad reply stops it', async () => {
    const station = (sysVal: Reply) =>
      new FakeTransport((command, parameters) => {
        if (command === proto.cmd.SET_MS) return msReply(parameters);
        if (command === proto.cmd.GET_SYS_VAL) return sysVal;
        if (command === proto.cmd.SET_TIME) return timeReply(command, parameters);
        if (command === proto.cmd.GET_TIME) return timeReply(command, SAT_PM_BYTES);
        return undefined;
      });
    const good = station(undefined); // the bytes asked for
    const t = await setCoupledStationTime(new SiMainStation(good), SAT_PM, { sleep: noSleep });
    assert.deepEqual(
      commands(good).filter((c) => c !== proto.cmd.SET_MS),
      [
        proto.cmd.GET_SYS_VAL,
        proto.cmd.GET_TIME,
        proto.cmd.GET_SYS_VAL,
        proto.cmd.SET_TIME,
        proto.cmd.GET_TIME,
        proto.cmd.GET_SYS_VAL,
      ]
    );
    assert.equal(t.serialNumber, 505050);
    assert.equal(t.mode, StationMode.Clear);

    for (const bad of [
      sysValReply([0x00, 0x7f]), // short
      frame(proto.cmd.GET_SYS_VAL, [0x00, 0x1f, 0x01, ...CONFIG]), // from another address
    ]) {
      const transport = station(bad);
      await assert.rejects(
        setCoupledStationTime(new SiMainStation(transport), SAT_PM, { sleep: noSleep }),
        /GET_SYS_VAL reply/
      );
      assert.ok(!commands(transport).includes(proto.cmd.SET_TIME));
    }
  });

  test('a retried GET_TIME is timed from its first attempt', async () => {
    // A late reply to the first attempt can be taken for the retry's (the
    // multiplexer matches the command only), so the window covers both.
    let clock = SAT_PM.getTime();
    const transport = new FakeTransport((command, parameters, nth) => {
      if (command === proto.cmd.SET_MS) return msReply(parameters);
      if (command === proto.cmd.GET_TIME) {
        // Every read is answered on its retry only, so redoing it never helps.
        clock += nth % 2 === 0 ? 1200 : 20;
        return nth % 2 === 0 ? 'nak' : timeReply(command, SAT_PM_BYTES);
      }
      return undefined;
    });

    const t = await getCoupledStationTime(new SiMainStation(transport), {
      sleep: noSleep,
      now: () => clock,
    });

    assert.equal(t.uncertaintyMs, 1220);
    assert.equal(t.offsetMs, -1220);
  });

  test('a refused SET_TIME is not sent again: unknown write, with the read-back', async () => {
    const transport = new FakeTransport((command, parameters) => {
      if (command === proto.cmd.SET_MS) return msReply(parameters);
      if (command === proto.cmd.SET_TIME) return 'nak';
      if (command === proto.cmd.GET_TIME) return timeReply(command, SAT_PM_BYTES);
      return undefined;
    });

    const err: unknown = await setCoupledStationTime(new SiMainStation(transport), SAT_PM, {
      sleep: noSleep,
      now: () => SAT_PM.getTime(),
    }).then(
      () => assert.fail('resolved although SET_TIME was refused'),
      (e: unknown) => e
    );

    assert.ok(err instanceof ClockWriteUnknownError, String(err));
    assert.equal(err.readBack?.stationCode, 31);
    assert.equal(transport.sent.filter((s) => s.command === proto.cmd.SET_TIME).length, 1);
    assert.deepEqual(commands(transport).slice(-3), [
      proto.cmd.GET_TIME,
      proto.cmd.GET_SYS_VAL,
      proto.cmd.SET_MS,
    ]);
  });

  test('an unanswering coupled station is reported asleep and direct mode is restored', async () => {
    const transport = new FakeTransport((command, parameters) =>
      command === proto.cmd.SET_MS ? msReply(parameters) : 'silent'
    );

    await assert.rejects(
      setCoupledStationTime(new SiMainStation(transport), SAT_PM, {
        sleep: noSleep,
        maxRetries: 2,
        attemptTimeoutMs: 20,
      }),
      CoupledStationAsleepError
    );
    assert.deepEqual(transport.sent.at(-1), {
      command: proto.cmd.SET_MS,
      parameters: [proto.P_MS_DIRECT],
    });
  });
});

describe('station clock, fixed UTC offset', () => {
  /** Runs `fn` with this computer in `tz`. */
  const inTimeZone = async (tz: string, fn: () => Promise<void>) => {
    const saved = process.env.TZ;
    process.env.TZ = tz;
    try {
      await fn();
    } finally {
      if (saved === undefined) delete process.env.TZ;
      else process.env.TZ = saved;
    }
  };
  /** A station that keeps the 7 time bytes it was last set to. */
  const keeping = (clock: number[]) =>
    new FakeTransport((command, parameters) => {
      if (command === proto.cmd.SET_MS) return msReply(parameters);
      if (command === proto.cmd.SET_TIME) clock = parameters;
      if (command === proto.cmd.SET_TIME || command === proto.cmd.GET_TIME)
        return timeReply(command, clock);
      return undefined;
    });
  // Sunday am, 2 h 30 min = 9000 s = 0x2328.
  const SUN_0230 = [0x00, 0x23, 0x28, 0];

  test('sets and reads UTC + offsetMin, in the hour summer time skips', async () => {
    // 2026-03-29T00:30Z: 01:30 in Stockholm, which skips 02:00-03:00 at 01:00Z.
    // The competition keeps +120 all day, so its controls show 02:30.
    await inTimeZone('Europe/Stockholm', async () => {
      const at = Date.UTC(2026, 2, 29, 0, 30);
      for (const set of [setStationTime, setCoupledStationTime]) {
        const transport = keeping([26, 1, 1, 0x08, 0x00, 0x00, 0]);
        const t = await set(new SiMainStation(transport), new Date(at), {
          now: () => at,
          sleep: noSleep,
          offsetMin: 120,
        });
        const written = transport.sent.find((s) => s.command === proto.cmd.SET_TIME);
        assert.deepEqual(written?.parameters, [26, 3, 29, ...SUN_0230], set.name);
        assert.equal(t.time.getTime(), at, set.name);
        assert.equal(t.offsetMs, 0, set.name);
      }
    });
  });

  test('reads no repeated hour: the offset names one instant', async () => {
    // 2026-10-25: Stockholm shows 02:00-03:00 twice. The computer is at 01:10Z,
    // the station on +120 shows 02:30 (00:30Z): 40 min behind, not 20 ahead.
    await inTimeZone('Europe/Stockholm', async () => {
      const at = Date.UTC(2026, 9, 25, 1, 10);
      for (const get of [getStationTime, getCoupledStationTime]) {
        const transport = keeping([26, 10, 25, ...SUN_0230]);
        const t = await get(new SiMainStation(transport), {
          now: () => at,
          sleep: noSleep,
          offsetMin: 120,
        });
        assert.equal(t.offsetMs, -40 * 60_000, get.name);
      }
    });
  });

  test('checks the offset, and the year the station would show, before sending', async () => {
    const sent = async (run: (s: SiMainStation) => Promise<unknown>) => {
      const transport = keeping([26, 12, 12, 0x0d, 0x0f, 0x43, 0x80]);
      await assert.rejects(run(new SiMainStation(transport)), RangeError);
      return transport.sent;
    };
    const coupled = { sleep: noSleep };
    for (const offsetMin of [1.5, 24 * 60, NaN]) {
      for (const run of [
        (s: SiMainStation) => getStationTime(s, { offsetMin }),
        (s: SiMainStation) => getCoupledStationTime(s, { ...coupled, offsetMin }),
        (s: SiMainStation) => setStationTime(s, SAT_PM, { offsetMin }),
        (s: SiMainStation) => setCoupledStationTime(s, SAT_PM, { ...coupled, offsetMin }),
      ])
        assert.deepEqual(await sent(run), [], String(offsetMin));
    }
    await inTimeZone('Europe/Stockholm', async () => {
      // 23:30 on 2099-12-31 in Stockholm, but 2100 at +120.
      const late = new Date(Date.UTC(2099, 11, 31, 22, 30));
      const offsetMin = 120;
      assert.deepEqual(await sent((s) => setStationTime(s, late, { offsetMin })), []);
      assert.deepEqual(
        await sent((s) => setCoupledStationTime(s, late, { ...coupled, offsetMin })),
        []
      );
    });
  });
});

describe('station clock, a unit swapped during a coupled set', () => {
  const fast = { sleep: noSleep, maxRetries: 2, attemptTimeoutMs: 20, now: () => SAT_PM.getTime() };
  interface Unit {
    code: number;
    serial: number;
    /** Applies SET_TIME but loses the reply. */
    dropWrite?: boolean;
  }
  /** Unit `a` lies on the reader, then `b` from the command after `swapAt` says so. */
  const reader = (a: Unit, b: Unit, swapAt: 'info' | 'write') => {
    const units = [a, b];
    const got: number[][][] = [[], []]; // SET_TIME parameters each unit got
    const clocks = [
      [26, 1, 1, 0x08, 0, 0, 0],
      [26, 1, 1, 0x08, 0, 0, 0],
    ];
    let on = 0;
    let swapNext = false;
    const transport = new FakeTransport((command, parameters) => {
      if (command === proto.cmd.SET_MS) return msReply(parameters);
      if (swapNext) on = 1;
      const u = units[on]!;
      swapNext ||=
        (swapAt === 'info' && command === proto.cmd.GET_SYS_VAL) ||
        (swapAt === 'write' && command === proto.cmd.SET_TIME);
      if (command === proto.cmd.GET_SYS_VAL) {
        const memory = [...CONFIG];
        memory.splice(0, 4, ...[24, 16, 8, 0].map((s) => (u.serial >>> s) & 0xff));
        return frame(command, [0x00, u.code, 0x00, ...memory.slice(0, parameters[1])]);
      }
      if (command === proto.cmd.SET_TIME) {
        got[on]!.push(parameters);
        clocks[on] = parameters;
        return u.dropWrite ? undefined : frame(command, [0x00, u.code, ...parameters]);
      }
      if (command === proto.cmd.GET_TIME) return frame(command, [0x00, u.code, ...clocks[on]!]);
      return undefined;
    });
    return { transport, got };
  };

  test('a unit put on after a lost write reply never gets SET_TIME', async () => {
    for (const code of [32, 31]) {
      const r = reader({ code: 31, serial: 101, dropWrite: true }, { code, serial: 102 }, 'write');
      // The serial number is read even when another code fails the read-back.
      await assert.rejects(
        setCoupledStationTime(new SiMainStation(r.transport), SAT_PM, fast),
        StationChangedError
      );
      assert.equal(r.got[0]!.length, 1, `code ${code}`);
      assert.deepEqual(r.got[1], [], `code ${code}`);
    }
  });

  /** A GET_SYS_VAL reply: unit `code` with serial number `serial`. */
  const info = (code: number, serial: number, bytes = 128) => {
    const memory = [...CONFIG];
    memory.splice(0, 4, ...[24, 16, 8, 0].map((s) => (serial >>> s) & 0xff));
    return frame(proto.cmd.GET_SYS_VAL, [0x00, code, 0x00, ...memory.slice(0, bytes)]);
  };

  test('the check before a correction is not retried: a late reply cannot pass for it', async () => {
    // Each GET_TIME and SET_TIME takes 40 ms on the computer's clock and the unit
    // keeps the time it was sent: read back 60 ms behind, so a correction is due.
    // Unit 101 answers the check 30 ms late; unit 102 is on the reader after it.
    let clock = SAT_PM.getTime();
    let written = SAT_PM_BYTES;
    let on = 101;
    const got: Record<number, number> = { 101: 0, 102: 0 };
    const transport = new FakeTransport((command, parameters, nth) => {
      if (command === proto.cmd.SET_MS) return msReply(parameters);
      if (command === proto.cmd.GET_SYS_VAL) {
        if (nth <= 1) return info(31, 101, parameters[1]); // and before the write
        on = 102;
        return { afterMs: nth === 2 ? 30 : 60, frame: info(31, nth === 2 ? 101 : 102, 4) };
      }
      clock += 40;
      if (command === proto.cmd.SET_TIME) {
        got[on]!++;
        written = parameters;
        return timeReply(command, parameters);
      }
      if (command === proto.cmd.GET_TIME) return timeReply(command, written);
      return undefined;
    });
    await assert.rejects(
      setCoupledStationTime(new SiMainStation(transport), SAT_PM, { ...fast, now: () => clock })
    );
    assert.deepEqual(got, { 101: 1, 102: 0 });
  });

  test('a read-back lost after another unit took the write still finds the other unit', async () => {
    // Unit 101 answers the first reads; unit 102, same code, then takes SET_TIME
    // and answers everything but GET_TIME.
    let on = 101;
    const transport = new FakeTransport((command, parameters, nth) => {
      if (command === proto.cmd.SET_MS) return msReply(parameters);
      if (command === proto.cmd.GET_SYS_VAL) return info(31, nth === 0 ? 101 : on, parameters[1]);
      if (command === proto.cmd.SET_TIME) {
        on = 102;
        return timeReply(command, parameters);
      }
      if (command === proto.cmd.GET_TIME)
        return on === 101 ? timeReply(command, SAT_PM_BYTES) : 'silent';
      return undefined;
    });
    const err: unknown = await setCoupledStationTime(
      new SiMainStation(transport),
      SAT_PM,
      fast
    ).then(
      () => assert.fail('resolved'),
      (e: unknown) => e
    );
    assert.ok(err instanceof StationChangedError, String(err));
  });

  test('a read-back from another code is kept as the cause when the unit check fails too', async () => {
    const transport = new FakeTransport((command, parameters, nth) => {
      if (command === proto.cmd.SET_MS) return msReply(parameters);
      if (command === proto.cmd.GET_SYS_VAL) return nth <= 1 ? info(31, 101, parameters[1]) : 'nak';
      if (command === proto.cmd.SET_TIME) return timeReply(command, parameters);
      if (command === proto.cmd.GET_TIME)
        return frame(command, [0x00, nth === 0 ? 31 : 32, ...SAT_PM_BYTES]);
      return undefined;
    });
    const err: unknown = await setCoupledStationTime(
      new SiMainStation(transport),
      SAT_PM,
      fast
    ).then(
      () => assert.fail('resolved'),
      (e: unknown) => e
    );
    assert.ok(err instanceof ClockReadBackError, String(err));
    assert.match(String((err.cause as Error).message), /station 32 answered GET_TIME/);
  });

  test('a failed read-back keeps the other code the unit check found', async () => {
    const transport = new FakeTransport((command, parameters, nth) => {
      if (command === proto.cmd.SET_MS) return msReply(parameters);
      if (command === proto.cmd.GET_SYS_VAL) return info(nth <= 1 ? 31 : 32, 101, parameters[1]);
      if (command === proto.cmd.SET_TIME) return timeReply(command, parameters);
      if (command === proto.cmd.GET_TIME)
        return nth === 0 ? timeReply(command, SAT_PM_BYTES) : 'nak';
      return undefined;
    });
    const err: unknown = await setCoupledStationTime(
      new SiMainStation(transport),
      SAT_PM,
      fast
    ).then(
      () => assert.fail('resolved'),
      (e: unknown) => e
    );
    assert.ok(err instanceof ClockReadBackError, String(err));
    assert.match(String((err.cause as Error).message), /station 32 answered GET_SYS_VAL/);
  });

  test('a reply of the wrong length to the unit check still shows another unit', async () => {
    for (const bytes of [8, 127, 128]) {
      const transport = new FakeTransport((command, parameters, nth) => {
        if (command === proto.cmd.SET_MS) return msReply(parameters);
        if (command === proto.cmd.GET_SYS_VAL)
          return nth <= 1 ? info(31, 101, parameters[1]) : info(32, 102, bytes);
        if (command === proto.cmd.SET_TIME) return timeReply(command, parameters);
        if (command === proto.cmd.GET_TIME)
          return nth === 0 ? timeReply(command, SAT_PM_BYTES) : 'nak';
        return undefined;
      });
      await assert.rejects(
        setCoupledStationTime(new SiMainStation(transport), SAT_PM, fast),
        StationChangedError,
        String(bytes)
      );
    }
  });

  test('a lost write reply and another code in a short unit check: the error names it', async () => {
    const transport = new FakeTransport((command, parameters, nth) => {
      if (command === proto.cmd.SET_MS) return msReply(parameters);
      if (command === proto.cmd.GET_SYS_VAL)
        return nth <= 1 ? info(31, 101, parameters[1]) : frame(command, [0x00, 32]);
      if (command === proto.cmd.GET_TIME) return timeReply(command, SAT_PM_BYTES);
      return undefined; // SET_TIME's reply is lost
    });
    const err: unknown = await setCoupledStationTime(
      new SiMainStation(transport),
      SAT_PM,
      fast
    ).then(
      () => assert.fail('resolved'),
      (e: unknown) => e
    );
    assert.ok(err instanceof ClockWriteUnknownError, String(err));
    assert.equal(err.readBack, undefined);
    assert.match(err.message, /reading it back failed too \(station 32 answered GET_SYS_VAL/);
  });

  test('the check after the write wants the code number as well as the serial number', async () => {
    const transport = new FakeTransport((command, parameters, nth) => {
      if (command === proto.cmd.SET_MS) return msReply(parameters);
      if (command === proto.cmd.GET_SYS_VAL) return info(nth <= 1 ? 31 : 32, 101, parameters[1]);
      if (command === proto.cmd.SET_TIME) return timeReply(command, parameters);
      if (command === proto.cmd.GET_TIME) return timeReply(command, SAT_PM_BYTES);
      return undefined;
    });
    await assert.rejects(
      setCoupledStationTime(new SiMainStation(transport), SAT_PM, fast),
      /station 32 answered GET_SYS_VAL/
    );
  });

  test('two units with one code: a set is never reported for the wrong one', async () => {
    for (const swapAt of ['info', 'write'] as const) {
      const r = reader({ code: 31, serial: 101 }, { code: 31, serial: 102 }, swapAt);
      const err: unknown = await setCoupledStationTime(
        new SiMainStation(r.transport),
        SAT_PM,
        fast
      ).then(
        () => assert.fail(`${swapAt}: resolved for unit 101, but unit 102 answered`),
        (e: unknown) => e
      );
      assert.ok(err instanceof StationChangedError, `${swapAt}: ${String(err)}`);
      assert.equal(err.serialNumber, 101);
      assert.equal(err.found, 102);
    }
  });
});

describe('station clock, contact, late replies and timing around the write', () => {
  const fast = { sleep: noSleep, maxRetries: 2, attemptTimeoutMs: 20 };
  const { SET_TIME, GET_TIME, GET_SYS_VAL, SET_MS } = proto.cmd;
  /** Unit `code` with serial number `serial`: a GET_SYS_VAL reply with the bytes asked for. */
  const memoryOf = (code: number, serial: number, [address = 0, length = 0x80]: number[] = []) => {
    const memory = [...CONFIG];
    memory.splice(0, 4, ...[24, 16, 8, 0].map((s) => (serial >>> s) & 0xff));
    return frame(GET_SYS_VAL, [0x00, code, address, ...memory.slice(address, address + length)]);
  };
  const writes = (t: FakeTransport) => commands(t).filter((c) => c === SET_TIME).length;
  const nothingWritten = (e: unknown) =>
    !(
      e instanceof ClockWriteUnknownError ||
      e instanceof ClockReadBackError ||
      e instanceof StationChangedError
    );

  /** Unit 101, code 31, on the reader, its clock on time. */
  const unit101 = () =>
    new FakeTransport((command, parameters) => {
      if (command === SET_MS) return msReply(parameters);
      if (command === GET_SYS_VAL) return memoryOf(31, 101, parameters);
      if (command === SET_TIME) return frame(command, [0x00, 31, ...parameters]);
      if (command === GET_TIME) return frame(command, [0x00, 31, ...SAT_PM_BYTES]);
      return undefined;
    });
  const onTime = { ...fast, now: () => SAT_PM.getTime() };

  test('the errors of a coupled set carry the unit read first', async () => {
    const unit = [31, 101, CONFIG[0x71]];
    const station = (setTime: Reply, getTime: (nth: number) => Reply) =>
      new FakeTransport((command, parameters, nth) => {
        if (command === SET_MS) return msReply(parameters);
        if (command === GET_SYS_VAL) return memoryOf(31, 101, parameters);
        if (command === SET_TIME) return setTime;
        if (command === GET_TIME) return getTime(nth);
        return undefined;
      });
    const onTimeRead = frame(GET_TIME, [0x00, 31, ...SAT_PM_BYTES]);
    const fail = (transport: FakeTransport) =>
      setCoupledStationTime(new SiMainStation(transport), SAT_PM, onTime).then(
        () => assert.fail('resolved'),
        (e: unknown) => e
      );
    // SET_TIME unanswered, and the read-back too.
    const unknown = await fail(station('silent', (n) => (n === 0 ? onTimeRead : 'silent')));
    assert.ok(unknown instanceof ClockWriteUnknownError, String(unknown));
    assert.deepEqual([unknown.stationCode, unknown.serialNumber, unknown.mode], unit);
    // SET_TIME confirmed, the read-back unanswered.
    const confirmed = frame(SET_TIME, [0x00, 31, ...SAT_PM_BYTES]);
    const back = await fail(station(confirmed, (n) => (n === 0 ? onTimeRead : 'silent')));
    assert.ok(back instanceof ClockReadBackError, String(back));
    assert.deepEqual([back.stationCode, back.serialNumber, back.mode], unit);
  });

  test('another unit with another code after the clock read: each code with its serial number', async () => {
    // Unit 101, code 31, answers the memory read and the clock; then unit 102, code 32.
    let reads = 0;
    const transport = new FakeTransport((command, parameters) => {
      if (command === SET_MS) return msReply(parameters);
      if (command === GET_SYS_VAL)
        return reads++ === 0 ? memoryOf(31, 101, parameters) : memoryOf(32, 102, parameters);
      if (command === GET_TIME) return frame(command, [0x00, 31, ...SAT_PM_BYTES]);
      return undefined;
    });
    const err: unknown = await setCoupledStationTime(new SiMainStation(transport), SAT_PM, {
      ...onTime,
      expectSerial: 101,
    }).then(
      () => assert.fail('resolved'),
      (e: unknown) => e
    );
    assert.ok(err instanceof StationChangedError && !err.wrote, String(err));
    assert.deepEqual(
      [err.serialNumber, err.found, err.stationCode, err.foundStationCode],
      [101, 102, 31, 32]
    );
    assert.equal(writes(transport), 0);
  });

  test('a coupled get of a clock never set, or stepped, names the unit', async () => {
    // Year byte 0x30, month 0, day 0: the unit answers, its clock gives no time.
    const transport = new FakeTransport((command, parameters) => {
      if (command === SET_MS) return msReply(parameters);
      if (command === GET_SYS_VAL) return memoryOf(31, 101, parameters);
      if (command === GET_TIME) return frame(command, [0x00, 31, 0x30, 0, 0, 0, 0, 0, 0]);
      return undefined;
    });
    const unset: unknown = await getCoupledStationTime(new SiMainStation(transport), onTime).then(
      () => assert.fail('resolved'),
      (e: unknown) => e
    );
    assert.ok(unset instanceof ClockUnreadableError, String(unset));
    assert.deepEqual([unset.stationCode, unset.serialNumber, unset.mode], [31, 101, CONFIG[0x71]]);
    // The unit is checked first: its serial number came again.
    assert.equal(commands(transport).filter((c) => c === GET_SYS_VAL).length, 2);
    const s = steppedOn(GET_SYS_VAL, 1, 1000);
    const stepped: unknown = await getCoupledStationTime(
      new SiMainStation(s.transport),
      s.options
    ).then(
      () => assert.fail('resolved'),
      (e: unknown) => e
    );
    assert.ok(stepped instanceof ClockUnreadableError, String(stepped));
    assert.match(stepped.message, /stepped/);
    // The fake memory's own unit.
    assert.deepEqual(
      [stepped.stationCode, stepped.serialNumber, stepped.mode],
      [31, 505050, CONFIG[0x71]]
    );
  });

  test('expectSerial: the unit expected is set', async () => {
    const transport = unit101();
    const t = await setCoupledStationTime(new SiMainStation(transport), SAT_PM, {
      ...onTime,
      expectSerial: 101,
    });
    assert.equal(t.serialNumber, 101);
    assert.equal(writes(transport), 1);
  });

  test('expectSerial is read when the set is called', async () => {
    // A set queued behind another: the caller's options may change meanwhile.
    const transport = unit101();
    const options: { expectSerial?: number } = { ...onTime, expectSerial: 102 };
    const set = setCoupledStationTime(new SiMainStation(transport), SAT_PM, options);
    options.expectSerial = 101;
    await assert.rejects(set, StationChangedError);
    assert.equal(writes(transport), 0);
  });

  test('expectSerial: another unit gets nothing but the memory read', async () => {
    const transport = unit101();
    const err: unknown = await setCoupledStationTime(new SiMainStation(transport), SAT_PM, {
      ...onTime,
      expectSerial: 102,
    }).then(
      () => assert.fail('resolved'),
      (e: unknown) => e
    );
    assert.ok(err instanceof StationChangedError && !err.wrote, String(err));
    assert.deepEqual(
      [err.serialNumber, err.found, err.stationCode, err.foundStationCode],
      [102, 101, undefined, 31]
    );
    assert.deepEqual(transport.sent, [
      { command: SET_MS, parameters: [proto.P_MS_REMOTE] },
      { command: GET_SYS_VAL, parameters: [0x00, 0x80] },
      { command: SET_MS, parameters: [proto.P_MS_DIRECT] },
    ]);
  });

  test('a failed read before the write stops the set: no SET_TIME', async () => {
    // Unit 101 (code 31) answers a slow first GET_TIME; the redo gets NAKs, and
    // unit 102 is on the reader from then on. Or: one NAK, and unit 102 answers the retry.
    const station = (code: number, slowThenNak: boolean) => {
      let clock = SAT_PM.getTime();
      let on = 101;
      const transport = new FakeTransport((command, parameters, nth) => {
        if (command === SET_MS) return msReply(parameters);
        const unitCode = on === 101 ? 31 : code;
        if (command === GET_SYS_VAL) return memoryOf(unitCode, on, parameters);
        if (command === SET_TIME) return frame(command, [0x00, unitCode, ...parameters]);
        if (command !== GET_TIME) return undefined;
        if (nth === 0) {
          if (slowThenNak) clock += 300;
          else {
            on = 102;
            return 'nak';
          }
          return frame(command, [0x00, 31, ...SAT_PM_BYTES]);
        }
        if (slowThenNak) {
          on = 102;
          return 'nak';
        }
        return frame(command, [0x00, unitCode, ...SAT_PM_BYTES]);
      });
      return { transport, options: { ...fast, now: () => clock } };
    };
    for (const code of [31, 32])
      for (const slowThenNak of [true, false]) {
        const name = `code ${code}, ${slowThenNak ? 'slow read, then NAKs' : 'NAK, then another unit'}`;
        const s = station(code, slowThenNak);
        const err: unknown = await setCoupledStationTime(
          new SiMainStation(s.transport),
          SAT_PM,
          s.options
        ).then(
          () => assert.fail(`${name}: resolved`),
          (e: unknown) => e
        );
        assert.equal(writes(s.transport), 0, name);
        assert.ok(nothingWritten(err), `${name}: ${String(err)}`);
      }
    // The station in the USB port: a redo that fails stops the set too.
    const s = station(31, true);
    await assert.rejects(setStationTime(new SiMainStation(s.transport), SAT_PM, s.options));
    assert.equal(writes(s.transport), 0);
  });

  test('a late reply to the first memory read cannot pass for the unit check', async () => {
    // The first memory read gets no reply in time and is sent again; unit 101
    // answers that. Unit 102, same code, then answers the clock reads and the
    // write, and is silent to the check: only 101's late first reply comes.
    // The check right before a set's write still finds 101.
    const station = (staleAt: number) => {
      let stale: number[] = [];
      return new FakeTransport((command, parameters, nth) => {
        if (command === SET_MS) return msReply(parameters);
        if (command === GET_SYS_VAL) {
          if (nth === 0) {
            stale = memoryOf(31, 101, parameters);
            return 'silent';
          }
          return nth < staleAt ? memoryOf(31, 101, parameters) : stale;
        }
        if (command === SET_TIME) return timeReply(command, parameters);
        if (command === GET_TIME) return timeReply(command, SAT_PM_BYTES);
        return undefined;
      });
    };
    const options = { ...fast, now: () => SAT_PM.getTime() };
    await assert.rejects(
      setCoupledStationTime(new SiMainStation(station(3)), SAT_PM, options),
      ClockReadBackError
    );
    await assert.rejects(getCoupledStationTime(new SiMainStation(station(2)), options));
  });

  test('a late reply to a retried memory read: the unit is checked again before the write', async () => {
    // The first memory read times out; unit 101's late reply is taken for the
    // retry. Unit 102, same code, is on the reader by then: its own reply to
    // the retry comes while GET_TIME waits, and is dropped.
    let on = 101;
    const transport = new FakeTransport((command, parameters, nth) => {
      if (command === SET_MS) return msReply(parameters);
      if (command === GET_SYS_VAL) {
        if (nth === 0) return { afterMs: 150, frame: memoryOf(31, 101, parameters) };
        on = 102;
        return { afterMs: nth === 1 ? 100 : 0, frame: memoryOf(31, on, parameters) };
      }
      if (command === SET_TIME) return timeReply(command, parameters);
      if (command === GET_TIME) return { afterMs: 75, frame: timeReply(command, SAT_PM_BYTES) };
      return undefined;
    });
    const options = { ...fast, attemptTimeoutMs: 100, now: () => SAT_PM.getTime() };
    const err: unknown = await setCoupledStationTime(
      new SiMainStation(transport),
      SAT_PM,
      options
    ).then(
      () => assert.fail('resolved'),
      (e: unknown) => e
    );
    assert.equal(writes(transport), 0);
    assert.ok(err instanceof StationChangedError, String(err));
    assert.equal(err.wrote, false);
  });

  test('signalCoupled with expectSerial: a late reply to a retried memory read gets no SIGNAL', async () => {
    // As above: unit 101's late reply is taken for the retry, while unit 102,
    // same code, is on the reader. The unit is checked again before SIGNAL.
    const transport = new FakeTransport((command, parameters, nth) => {
      if (command === SET_MS) return msReply(parameters);
      if (command === GET_SYS_VAL) {
        if (nth === 0) return { afterMs: 150, frame: memoryOf(31, 101, parameters) };
        return { afterMs: nth === 1 ? 100 : 0, frame: memoryOf(31, 102, parameters) };
      }
      if (command === proto.cmd.SIGNAL) return frame(command, [0x00, 31, parameters[0]!]);
      return undefined;
    });
    const options = { ...fast, attemptTimeoutMs: 100, expectSerial: 101 };
    const err: unknown = await signalCoupled(new SiMainStation(transport), 1, options).then(
      () => assert.fail('resolved'),
      (e: unknown) => e
    );
    assert.ok(err instanceof StationChangedError, String(err));
    assert.deepEqual([err.found, err.wrote], [102, false]);
    assert.ok(!commands(transport).includes(proto.cmd.SIGNAL));
    assert.deepEqual(transport.sent.at(-1), { command: SET_MS, parameters: [proto.P_MS_DIRECT] });
  });

  describe('station adapters that do not match replies by their command', () => {
    /** Unit 101 or 102 (`unit()`), code 31; `reply` may change a frame. */
    const loose = (unit: () => number, reply = (_c: number, _p: number[], f: number[]) => f) => {
      const sent: number[] = [];
      const station: ISiStation = {
        sendMessage(m) {
          if (!('command' in m)) return Promise.reject(new Error('unexpected'));
          const { command, parameters: p } = m;
          sent.push(command);
          const f =
            command === GET_SYS_VAL
              ? memoryOf(31, unit(), p).slice(1, -3)
              : command === GET_TIME
                ? [GET_TIME, 9, 0x00, 31, ...SAT_PM_BYTES]
                : [command, 3, 0x00, 31, p[0]!];
          return Promise.resolve([reply(command, p, f)]);
        },
      };
      return { station, sent };
    };

    test('a clock read answered for SET_TIME: the unit is checked, and named', async () => {
      const asSetTime = (c: number, _p: number[], f: number[]) =>
        c === GET_TIME ? [proto.cmd.SET_TIME, ...f.slice(1)] : f;
      const options = { ...fast, now: () => SAT_PM.getTime() };
      // The same unit: no clock to read.
      const same = loose(() => 101, asSetTime);
      const err: unknown = await getCoupledStationTime(same.station, options).then(
        () => assert.fail('resolved'),
        (e: unknown) => e
      );
      assert.ok(err instanceof ClockUnreadableError, String(err));
      assert.deepEqual([err.stationCode, err.serialNumber], [31, 101]);
      assert.equal(same.sent.filter((c) => c === GET_SYS_VAL).length, 2);
      // Another unit by the unit check: that comes first.
      let reads = 0;
      const swapped = loose(() => (reads++ === 0 ? 101 : 102), asSetTime);
      await assert.rejects(getCoupledStationTime(swapped.station, options), StationChangedError);
      assert.equal(swapped.sent.at(-1), SET_MS);
    });

    test('replies a step behind: a clock reply is no serial number', async () => {
      // A late reply to the unit's memory comes for GET_TIME; the clock's reply,
      // year 00, for the unit check, where its bytes could read as a serial number.
      const { station } = loose(
        () => 101,
        (c, p, f) =>
          c === GET_TIME
            ? memoryOf(31, 101, [0x00, 0x04]).slice(1, -3)
            : c === GET_SYS_VAL && p[1] === 0x04
              ? [GET_TIME, 9, 0x00, 31, 0, 1, 1, 0x00, 0x0f, 0x43, 0x80]
              : f
      );
      const err: unknown = await getCoupledStationTime(station, {
        ...fast,
        now: () => SAT_PM.getTime(),
      }).then(
        () => assert.fail('resolved'),
        (e: unknown) => e
      );
      assert.ok(!(err instanceof StationChangedError), String(err));
    });

    test('signalCoupled: a cut 128-byte reply to the unit check gets no SIGNAL', async () => {
      // The 4-byte check gets the first 9 bytes of a 128-byte reply from unit
      // 101, its length byte and all; unit 102 is on the reader.
      let reads = 0;
      const { station, sent } = loose(
        () => 101,
        (c, p, f) =>
          c === GET_SYS_VAL && reads++ > 0 ? memoryOf(31, 101, [0x00, 0x80]).slice(1, 10) : f
      );
      await assert.rejects(signalCoupled(station, 1, { ...fast, expectSerial: 101 }), /4 bytes/);
      assert.ok(!sent.includes(proto.cmd.SIGNAL));
      assert.equal(sent.at(-1), SET_MS);
    });
  });

  test('a malformed clock reply before the write stops the set', async () => {
    // Three slow reads, then a slower redo whose reply carries no time at all.
    for (const code of [31, 32]) {
      let clock = SAT_PM.getTime();
      const transport = new FakeTransport((command, parameters, nth) => {
        if (command === SET_MS) return msReply(parameters);
        if (command === SET_TIME) return timeReply(command, parameters);
        if (command !== GET_TIME) return undefined;
        clock += nth < 3 ? 300 : 400;
        return nth < 3 ? timeReply(command, SAT_PM_BYTES) : frame(command, [0x00, code]);
      });
      const options = { ...fast, now: () => clock };
      for (const set of [setStationTime, setCoupledStationTime]) {
        await assert.rejects(set(new SiMainStation(transport), SAT_PM, options), set.name);
        assert.equal(writes(transport), 0, `${set.name}, code ${code}`);
      }
    }
  });

  test('a computer clock stepped back by less than the round trip gives no offset either', async () => {
    // A 200 ms round trip, and the clock steps 190 ms back in it: 10 ms on the
    // computer's clock, 200 on one that never steps.
    const stepped = (nth: number) => {
      let back = 0;
      const s = linkedStation(
        (c, n) => {
          if (c !== GET_TIME || n !== nth) return 4;
          back = 190;
          return 100 - 190;
        },
        (c, n) => (c === GET_TIME && n === nth ? 100 : 4)
      );
      return Object.assign(s, { options: { ...s.options, elapsed: () => s.clock + back } });
    };
    for (const get of [getStationTime, getCoupledStationTime]) {
      const s = stepped(0);
      await assert.rejects(get(new SiMainStation(s.transport), s.options), /stepped/, get.name);
    }
    for (const set of [setStationTime, setCoupledStationTime]) {
      const s = stepped(1);
      await assert.rejects(
        set(new SiMainStation(s.transport), new Date(s.clock), s.options),
        ClockReadBackError,
        set.name
      );
      assert.equal(s.ahead.length, 1, set.name);
    }
  });

  /** A station behind a link whose GET_TIME or SET_TIME `nth` sees the
   * computer's clock step `step` ms back; a clock that never steps does not. */
  const steppedOn = (command: number, nth: number, step: number, legMs = 4) => {
    let back = 0;
    const s = linkedStation(
      (c, n) => {
        if (c === SET_MS) return 4;
        if (c !== command || n !== nth) return legMs;
        back = step;
        return legMs - step;
      },
      () => 4
    );
    return Object.assign(s, { options: { ...s.options, elapsed: () => s.clock + back } });
  };

  test('a pause on the computer between its clock reads: no offset beyond the uncertainty', async () => {
    // Every read of either clock takes 30 ms (a busy or paused process). Such a
    // pause cannot be told from a step of the computer's clock: no offset.
    for (const get of [getStationTime, getCoupledStationTime]) {
      const s = linkedStation(
        () => 4,
        () => 4
      );
      const slow = () => (s.clock += 30);
      await assert.rejects(
        get(new SiMainStation(s.transport), { ...s.options, now: slow, elapsed: slow }),
        /stepped/,
        get.name
      );
    }
  });

  test('only now given: a step inside one reading is still seen', async () => {
    // `elapsed` is then `now`: the step falls between its two reads of the
    // steady clock. The unit check after it takes 220 ms.
    let armed = false;
    const s = linkedStation(
      (c, n) => (c === GET_SYS_VAL && n === 1 ? 216 : 4),
      (c) => ((armed ||= c === GET_TIME), c === GET_TIME ? 196 : 4)
    );
    const now = () => {
      const at = s.clock;
      if (armed) [armed, s.clock] = [false, s.clock - 190];
      return at;
    };
    await assert.rejects(
      getCoupledStationTime(new SiMainStation(s.transport), { now, sleep: noSleep }),
      /stepped/
    );
  });

  /** Only `now` given, so `elapsed` is `now` and a reading is three calls of
   * it. The process pauses 124 ms before the last call of reading `skip` + 1
   * after `pauseAfter`'s reply; the computer's clock steps back 120 ms right
   * after the first call that follows `stepAt`'s reply. */
  const pauseThenStep = (pauseAfter: [number, number, number], stepAt: [number, number]) => {
    let pauseIn = -1;
    let stepArmed = false;
    const s = linkedStation(
      (c) => (c === SET_MS ? 4 : 125),
      (c, n) => {
        if (c === pauseAfter[0] && n === pauseAfter[1]) pauseIn = 3 * pauseAfter[2] + 3;
        stepArmed ||= c === stepAt[0] && n === stepAt[1];
        return 4;
      }
    );
    const now = () => {
      if (pauseIn > 0 && --pauseIn === 0) s.clock += 124;
      const at = s.clock;
      if (stepArmed) [stepArmed, s.clock] = [false, s.clock - 120];
      return at;
    };
    return Object.assign(s, { options: { now, sleep: noSleep } });
  };

  test('only now given: a pause in one reading cannot hide a step back in another', async () => {
    // The pause falls in the reading that starts the write, the step in the one
    // at its reply: the write's timing is unsure, so no correction follows.
    const s = pauseThenStep([GET_SYS_VAL, 1, 0], [SET_TIME, 0]);
    await setCoupledStationTime(new SiMainStation(s.transport), new Date(s.clock), s.options);
    assert.equal(s.ahead.length, 1);
  });

  test('a long pause between the clock reads cannot hide a step', async () => {
    // The computer's clock steps 200 ms ahead during a unit check, and the
    // process pauses 194 ms right after its next read of the computer's clock.
    const station = (check: number) => {
      let ahead = 0; // the steady clock minus the computer's clock
      let pause = false;
      const s = linkedStation(
        (c, n) => {
          if (c !== GET_SYS_VAL || n !== check) return 4;
          pause = true;
          ahead -= 200;
          return 204;
        },
        () => 4
      );
      let paused = false;
      const now = () => {
        paused = pause;
        pause = false;
        return s.clock;
      };
      const elapsed = () => {
        if (paused) [paused, s.clock] = [false, s.clock + 194];
        return s.clock + ahead;
      };
      return Object.assign(s, { options: { ...s.options, now, elapsed } });
    };
    const get = station(1);
    await assert.rejects(
      getCoupledStationTime(new SiMainStation(get.transport), get.options),
      /stepped/
    );
    const before = station(1);
    const t = await setCoupledStationTime(
      new SiMainStation(before.transport),
      new Date(before.clock),
      before.options
    );
    assert.equal(t.before, undefined);
    const back = station(2);
    await assert.rejects(
      setCoupledStationTime(new SiMainStation(back.transport), new Date(back.clock), back.options),
      ClockReadBackError
    );
  });

  test('a computer clock stepped during the last unit check: no offset, no correction', async () => {
    // The clock read was fine, but the result is approved only after the check.
    const get = steppedOn(GET_SYS_VAL, 1, 1000);
    await assert.rejects(
      getCoupledStationTime(new SiMainStation(get.transport), get.options),
      /stepped/
    );
    const set = steppedOn(GET_SYS_VAL, 2, 1000, 125);
    await assert.rejects(
      setCoupledStationTime(new SiMainStation(set.transport), new Date(set.clock), set.options),
      ClockReadBackError
    );
    assert.equal(set.ahead.length, 1);
  });

  test('stepped back during a redo and forward during the unit check: no offset', async () => {
    // The quickest read comes after the step back; the step forward undoes it.
    const backAndForth = (slow: number[], backOn: number, forwardOn: number) => {
      let ahead = 0; // the steady clock minus the computer's clock
      const s = linkedStation(
        (c, n) => {
          if (c === GET_TIME && n === backOn) return ((ahead += 1000), 150 - 1000);
          if (c === GET_SYS_VAL && n === forwardOn) return ((ahead -= 1000), 4 + 1000);
          return c === GET_TIME && slow.includes(n) ? 150 : 4;
        },
        (c, n) => (c === GET_TIME && slow.includes(n) ? 150 : 4)
      );
      return Object.assign(s, { options: { ...s.options, elapsed: () => s.clock + ahead } });
    };
    const get = backAndForth([0, 1], 1, 1);
    await assert.rejects(
      getCoupledStationTime(new SiMainStation(get.transport), get.options),
      /stepped/
    );
    const set = backAndForth([1, 2], 2, 2);
    await assert.rejects(
      setCoupledStationTime(new SiMainStation(set.transport), new Date(set.clock), set.options),
      ClockReadBackError
    );
    assert.equal(set.ahead.length, 1);
  });

  test('a computer clock stepped right after the reply was timed: no offset', async () => {
    // The step falls between the reply's timing and anything read after it.
    const justAfter = (nth: number) => {
      let ahead = 0; // the steady clock minus the computer's clock
      let armed = false;
      const s = linkedStation(
        () => 4,
        (c, n) => ((armed ||= c === GET_TIME && n === nth), 4)
      );
      const elapsed = () => {
        const at = s.clock + ahead;
        if (armed) [armed, s.clock, ahead] = [false, s.clock + 1000, ahead - 1000];
        return at;
      };
      return Object.assign(s, { options: { ...s.options, elapsed } });
    };
    const get = justAfter(0);
    await assert.rejects(
      getCoupledStationTime(new SiMainStation(get.transport), get.options),
      /stepped/
    );
    const set = justAfter(1);
    await assert.rejects(
      setCoupledStationTime(new SiMainStation(set.transport), new Date(set.clock), set.options),
      ClockReadBackError
    );
    assert.equal(set.ahead.length, 1);
  });

  test('the 4-byte unit check answered as recorded on hardware', async () => {
    // A BSF9, serial number 589859, code 107: the reply with its CRC, as it came.
    const recorded = [0x02, 0x83, 0x07, 0x00, 0x6b, 0x00, 0x00, 0x09, 0x00, 0x23, 0xb3, 0x01, 0x03];
    const transport = new FakeTransport((command, parameters) => {
      if (command === SET_MS) return msReply(parameters);
      if (command === GET_TIME) return frame(command, [0x00, 0x6b, ...SAT_PM_BYTES]);
      if (parameters[1] === 0x04) return recorded;
      return memoryOf(0x6b, 589859, parameters);
    });
    const t = await getCoupledStationTime(new SiMainStation(transport), fast);
    assert.deepEqual([t.serialNumber, t.stationCode], [589859, 107]);
  });

  test('direct sets with SET_TIME replies that vary as measured: told as they are', async () => {
    // Round trips of the first and the corrected SET_TIME, in ms, as measured
    // on a BSM8 and a BSM7 in the USB port; the station takes the time at the
    // start, middle or end of each. Its result must hold within its uncertainty,
    // with one correction at most, whatever it leaves the station at.
    const pairs = [
      [82.1, 139.7],
      [129.0, 177.2],
      [127.2, 108.5],
      [95.4, 73.1],
      [106.5, 195.8],
      [31.6, 82.7],
    ];
    for (const [first, second] of pairs)
      for (const takenAt of [0.1, 0.5, 0.9]) {
        const leg = (c: number, n: number, part: number) =>
          c === SET_TIME ? (n === 0 ? first! : second!) * part : c === SET_MS ? 2 : 50;
        const s = linkedStation(
          (c, n) => leg(c, n, takenAt),
          (c, n) => leg(c, n, 1 - takenAt)
        );
        const t = await setStationTime(
          new SiMainStation(s.transport),
          new Date(s.clock),
          s.options
        );
        const name = `${first}/${second} ms, taken at ${takenAt}`;
        assert.ok(s.ahead.length <= 2, name);
        assert.ok(
          Math.abs(t.offsetMs - s.truth) <= t.uncertaintyMs,
          `${name}: ${t.offsetMs} vs ${s.truth}`
        );
      }
  });

  test('a redo the computer clock stepped during: the read before it is void too', async () => {
    // That read is on the clock before the step: no offset against today's.
    for (const get of [getStationTime, getCoupledStationTime]) {
      const s = steppedOn(GET_TIME, 1, 190, 296);
      await assert.rejects(get(new SiMainStation(s.transport), s.options), /stepped/, get.name);
    }
  });

  test('a step in a read-back redo not kept: no correction', async () => {
    // The read-back takes 300 ms; its redos step the computer's clock by `steps`
    // ms each; the next read takes 40 ms and is kept; the unit check after it
    // steps by `check` ms. Without a step the station would be corrected.
    const station = (steps: number[], check = 0) => {
      let ahead = 0; // the steady clock minus the computer's clock
      const leg = (c: number, n: number) =>
        c !== GET_TIME ? 4 : n === 1 ? 150 : n - 2 < steps.length ? 10 : 20;
      const s = linkedStation((c, n) => {
        if (c === SET_MS) return 4;
        if (c === SET_TIME) return 125;
        const step = c === GET_TIME ? steps[n - 2] : c === GET_SYS_VAL && n === 2 ? check : 0;
        if (step === undefined || step === 0) return leg(c, n);
        ahead -= step;
        return leg(c, n) + step;
      }, leg);
      return Object.assign(s, { options: { ...s.options, elapsed: () => s.clock + ahead } });
    };
    for (const [steps, check] of [
      [[120], 0],
      [[16], -8], // undone in part by the check
      [[120, -120], 0], // undone in full
    ] as const) {
      const s = station([...steps], check);
      await setCoupledStationTime(new SiMainStation(s.transport), new Date(s.clock), s.options);
      assert.equal(s.ahead.length, 1, `${steps} then ${check}`);
    }
  });

  test('two small steps before the read-back kept, one back after it: no correction', async () => {
    // GET_TIME n: [ms each way, step]. The read-back takes 300 ms; two redos
    // over 250 ms step the computer's clock 8 ms ahead each (16 ms by the read
    // kept, 40 ms); the unit check steps it 8 ms back.
    const gets: Record<number, [number, number]> = {
      1: [150, 0],
      2: [130, 8],
      3: [127, 8],
      4: [20, 0],
    };
    let ahead = 0; // the steady clock minus the computer's clock
    const s = linkedStation(
      (c, n) => {
        if (c === SET_MS) return 4;
        if (c === SET_TIME) return 125;
        const [leg, step] =
          c === GET_TIME ? (gets[n] ?? [4, 0]) : c === GET_SYS_VAL && n === 2 ? [4, -8] : [4, 0];
        ahead -= step;
        return leg + step;
      },
      (c, n) => (c === GET_TIME ? (gets[n]?.[0] ?? 4) : 4)
    );
    await setCoupledStationTime(new SiMainStation(s.transport), new Date(s.clock), {
      ...s.options,
      elapsed: () => s.clock + ahead,
    });
    assert.equal(s.ahead.length, 1);
  });

  test('opposite steps between read-back redos: no correction', async () => {
    // Read-backs of 300, 310 and 40 ms (the last kept). The computer's clock
    // steps 120 ms ahead between the first two, back between the last two:
    // no round trip sees it, nor the whole.
    const legs: Record<number, number> = { 1: 150, 2: 155, 3: 20 };
    let ahead = 0; // the steady clock minus the computer's clock
    let nows = -1;
    let step = 0;
    const s = linkedStation(
      (c, n) => (c === SET_MS ? 4 : c === SET_TIME ? 125 : c === GET_TIME ? (legs[n] ?? 4) : 4),
      (c, n) => {
        if (c === GET_TIME && (n === 1 || n === 2)) [nows, step] = [0, n === 1 ? 120 : -120];
        return c === GET_TIME ? (legs[n] ?? 4) : 4;
      }
    );
    // The reply's reading is the first call after it; the next request's, the second.
    const now = () => {
      if (nows >= 0 && ++nows === 2) [nows, s.clock, ahead] = [-1, s.clock + step, ahead - step];
      return s.clock;
    };
    await setCoupledStationTime(new SiMainStation(s.transport), new Date(s.clock), {
      ...s.options,
      now,
      elapsed: () => s.clock + ahead,
    });
    assert.equal(s.ahead.length, 1);
  });

  test('a pause inside the reading that would time the correction: not sent', async () => {
    // 500 ms pass between the computer's clock and the steady one, in the second
    // reading after the read-back's unit check (the first approves the read-back).
    let nows = -1;
    let pause = false;
    const s = linkedStation(
      (c) => (c === SET_MS ? 4 : c === SET_TIME ? 125 : 4),
      (c, n) => ((nows = c === GET_SYS_VAL && n === 2 ? 0 : nows), 4)
    );
    const now = () => {
      if (nows >= 0 && ++nows === 2) pause = true;
      return s.clock;
    };
    const elapsed = () => {
      if (pause) [pause, s.clock] = [false, s.clock + 500];
      return s.clock;
    };
    await setCoupledStationTime(new SiMainStation(s.transport), new Date(s.clock), {
      ...s.options,
      now,
      elapsed,
    });
    assert.equal(s.ahead.length, 1);
  });

  test('the read-back is approved on one reading of the clocks, within its error handling', async () => {
    // Counts the calls of the computer's clock after the read-back's unit check.
    const station = (fail: boolean) => {
      let calls = -1;
      const s = linkedStation(
        () => 4,
        (c, n) => ((calls = c === GET_SYS_VAL && n === 2 ? 0 : calls), 4)
      );
      const now = () => {
        if (calls >= 0) calls++;
        if (fail && calls === 1) throw new Error('clock failed');
        return s.clock;
      };
      const options = { ...s.options, now, elapsed: () => s.clock };
      return Object.assign(s, { options, calls: () => calls });
    };
    // No correction is due: one reading approves the read-back, and no other follows.
    const one = station(false);
    await setCoupledStationTime(new SiMainStation(one.transport), new Date(one.clock), one.options);
    assert.equal(one.calls(), 1);
    // That reading fails: the write was confirmed all the same.
    const failed = station(true);
    await assert.rejects(
      setCoupledStationTime(
        new SiMainStation(failed.transport),
        new Date(failed.clock),
        failed.options
      ),
      ClockReadBackError
    );
  });

  test('small steps in a row, before and after the reply kept: no correction', async () => {
    // 9 ms ahead in the gap between the write's reply and the read-back's request,
    // 9 ms more during the unit check: within STEPPED_MS each, 18 ms in all.
    let ahead = 0; // the steady clock minus the computer's clock
    let nows = -1;
    const s = linkedStation(
      (c, n) => {
        if (c === SET_MS) return 4;
        if (c === SET_TIME) return 125;
        if (c === GET_SYS_VAL && n === 2) return ((ahead -= 9), 4 + 9);
        return 4;
      },
      (c, n) => ((nows = c === SET_TIME && n === 0 ? 0 : nows), 4)
    );
    // The write's reply reading is the first call after it; the read-back's request, the second.
    const now = () => {
      if (nows >= 0 && ++nows === 2) [nows, s.clock, ahead] = [-1, s.clock + 9, ahead - 9];
      return s.clock;
    };
    await setCoupledStationTime(new SiMainStation(s.transport), new Date(s.clock), {
      ...s.options,
      now,
      elapsed: () => s.clock + ahead,
    });
    assert.equal(s.ahead.length, 1);
  });

  test('two small steps, during the read and during its unit check: no offset', async () => {
    // 8 ms each, within STEPPED_MS alone; 16 ms from the request on.
    const station = (read: number, check: number) => {
      let ahead = 0; // the steady clock minus the computer's clock
      const s = linkedStation(
        (c, n) =>
          (c === GET_TIME && n === read) || (c === GET_SYS_VAL && n === check)
            ? ((ahead -= 8), 4 + 8)
            : 4,
        () => 4
      );
      return Object.assign(s, { options: { ...s.options, elapsed: () => s.clock + ahead } });
    };
    const get = station(0, 1);
    await assert.rejects(
      getCoupledStationTime(new SiMainStation(get.transport), get.options),
      /stepped/
    );
    const set = station(1, 2);
    await assert.rejects(
      setCoupledStationTime(new SiMainStation(set.transport), new Date(set.clock), set.options),
      ClockReadBackError
    );
    assert.equal(set.ahead.length, 1);
  });

  test('one reading of the clocks ends the check of the first read and times the write', async () => {
    // A step between two readings there would leave `before` on another clock.
    let reads = 0;
    let atCheck = 0;
    const between: number[] = [];
    const s = linkedStation(
      (c, n) => (c === SET_TIME && n === 0 && between.push(reads - atCheck), 4),
      (c, n) => (c === GET_SYS_VAL && n === 1 && (atCheck = reads), 4)
    );
    const now = () => (reads++, s.clock);
    await setCoupledStationTime(new SiMainStation(s.transport), new Date(s.clock), {
      ...s.options,
      now,
      elapsed: () => s.clock,
    });
    assert.deepEqual(between, [1]);
  });

  test('a computer clock stepped between the first read and the write: no before', async () => {
    const s = steppedOn(GET_SYS_VAL, 1, 1000);
    const t = await setCoupledStationTime(
      new SiMainStation(s.transport),
      new Date(s.clock),
      s.options
    );
    assert.equal(t.before, undefined);
  });

  test('a computer clock stepped during the write: no correction', async () => {
    // Without the step, the station lands 60 ms behind and is corrected.
    for (const set of [setStationTime, setCoupledStationTime]) {
      const s = steppedOn(SET_TIME, 0, 150, 125);
      await set(new SiMainStation(s.transport), new Date(s.clock), s.options);
      assert.equal(s.ahead.length, 1, set.name);
    }
  });

  test('a get checks the unit after reading the clock, and never writes', async () => {
    // Unit 101 answers the memory read; unit 102, same code, everything after.
    let on = 101;
    const transport = new FakeTransport((command, parameters) => {
      if (command === SET_MS) return msReply(parameters);
      if (command === GET_SYS_VAL) {
        const r = memoryOf(31, on, parameters);
        on = 102;
        return r;
      }
      if (command === GET_TIME) return timeReply(command, SAT_PM_BYTES);
      return undefined;
    });
    const err: unknown = await getCoupledStationTime(new SiMainStation(transport), fast).then(
      () => assert.fail('resolved with unit 101 for the clock of unit 102'),
      (e: unknown) => e
    );
    assert.ok(err instanceof StationChangedError, String(err));
    assert.deepEqual(
      [err.serialNumber, err.found, err.stationCode, err.foundStationCode],
      [101, 102, 31, 31]
    );
    assert.doesNotMatch(err.message, /SET_TIME/);
    assert.equal(writes(transport), 0);
  });

  test('a computer clock stepped back during a read gives no offset', async () => {
    const stepped = () =>
      linkedStation(
        (c) => (c === GET_TIME ? -1000 : 4),
        () => 4
      );
    for (const get of [getStationTime, getCoupledStationTime]) {
      const s = stepped();
      await assert.rejects(get(new SiMainStation(s.transport), s.options), /stepped/, get.name);
    }
  });

  test('a computer clock stepped back during the read-back: written, no offset, no correction', async () => {
    for (const set of [setStationTime, setCoupledStationTime]) {
      const s = linkedStation(
        (c, nth) => (c === GET_TIME && nth === 1 ? -1000 : 4),
        () => 4
      );
      const err: unknown = await set(
        new SiMainStation(s.transport),
        new Date(s.clock),
        s.options
      ).then(
        (t) => assert.fail(`${set.name}: resolved, ${t.offsetMs} ± ${t.uncertaintyMs} ms`),
        (e: unknown) => e
      );
      assert.ok(err instanceof ClockReadBackError, `${set.name}: ${String(err)}`);
      assert.equal(s.ahead.length, 1, set.name);
    }
  });

  test('a time the station cannot hold is never sent, neither first nor as the correction', async () => {
    for (const set of [setStationTime, setCoupledStationTime]) {
      // 50 ms before 2100 and a first read of 100 ms: sent 50 ms ahead, it would be 2100.
      const first = linkedStation(
        (c) => (c === GET_TIME ? 96 : 0),
        () => 4
      );
      first.clock = new Date(2099, 11, 31, 23, 59, 59, 950).getTime();
      const err: unknown = await set(
        new SiMainStation(first.transport),
        new Date(first.clock),
        first.options
      ).then(
        () => assert.fail(`${set.name}: resolved`),
        (e: unknown) => e
      );
      assert.ok(err instanceof RangeError, `${set.name}: ${String(err)}`);
      assert.equal(first.ahead.length, 0, set.name);
      // The first write and its read-back land in 2099, 60 ms behind; the
      // correction would not. A coupled set takes longer: it starts earlier.
      const late = linkedStation(
        (c) => (c === SET_MS ? 4 : 125),
        () => 4
      );
      const before = set === setStationTime ? 500 : 900;
      late.clock = new Date(2099, 11, 31, 23, 59, 59, 1000 - before).getTime();
      const t = await set(new SiMainStation(late.transport), new Date(late.clock), late.options);
      assert.equal(late.ahead.length, 1, set.name);
      // The correction was due: the read-back is 60 ms behind, still in 2099.
      assert.ok(t.offsetMs < -30 && t.offsetMs > -100, `${set.name}: ${t.offsetMs}`);
    }
  });

  test('a SET_TIME reply need not repeat the time sent', async () => {
    const transport = new FakeTransport((command, parameters) => {
      if (command === SET_MS) return msReply(parameters);
      if (command === SET_TIME) return timeReply(command, [26, 1, 1, 0x08, 0, 0, 0]);
      if (command === GET_TIME) return timeReply(command, SAT_PM_BYTES);
      return undefined;
    });
    const options = { ...fast, now: () => SAT_PM.getTime() };
    for (const set of [setStationTime, setCoupledStationTime])
      await set(new SiMainStation(transport), SAT_PM, options);
  });

  test('the mode byte comes raw, radio bits and all', async () => {
    for (const mode of [0x32, 0x72, 0xf2, 0xb2, 0x34, 0x05]) {
      const memory = [...CONFIG];
      memory[0x71] = mode;
      const transport = new FakeTransport((command, parameters) => {
        if (command === SET_MS) return msReply(parameters);
        if (command === GET_TIME) return timeReply(command, SAT_PM_BYTES);
        const [address = 0, length = 0] = parameters;
        return frame(command, [0x00, 0x1f, address, ...memory.slice(address, address + length)]);
      });
      const t = await getCoupledStationTime(new SiMainStation(transport), fast);
      assert.equal(t.mode, mode);
    }
  });

  describe('the confirmation beep (signal)', () => {
    const { SIGNAL } = proto.cmd;
    const beeped = (c: number, _nth: number, p: number[]): Reply =>
      c === SIGNAL ? frame(SIGNAL, [0x00, 0x1f, p[0]!]) : undefined;
    /** A station 60 ms behind after the first write, so it is corrected once. */
    const lateStation = (other: (c: number, nth: number, p: number[]) => Reply = beeped) =>
      linkedStation(
        (c) => (c === SET_MS ? 4 : 125),
        () => 4,
        other
      );
    const signals = (t: FakeTransport) => t.sent.filter((x) => x.command === SIGNAL);
    /** The commands sent, SET_MS as its mode. */
    const steps = (t: FakeTransport) =>
      t.sent.map((x) => (x.command === SET_MS ? x.parameters[0] : x.command));
    const allowed = [0xf0, 0x83, 0xf7, 0xf6, 0xf9];

    test('none by default', async () => {
      for (const signal of [{}, { signal: false }]) {
        const s = lateStation();
        await setCoupledStationTime(new SiMainStation(s.transport), new Date(s.clock), {
          ...s.options,
          ...signal,
        });
        assert.equal(signals(s.transport).length, 0);
      }
    });

    test('one F9 01 after the last unit check, before direct mode, also after a correction', async () => {
      const s = lateStation();
      const t = await setCoupledStationTime(new SiMainStation(s.transport), new Date(s.clock), {
        ...s.options,
        signal: true,
      });
      assert.equal(t.beep, 'confirmed');
      assert.deepEqual(steps(s.transport), [
        proto.P_MS_REMOTE,
        GET_SYS_VAL,
        GET_TIME,
        GET_SYS_VAL,
        SET_TIME,
        GET_TIME,
        GET_SYS_VAL,
        SET_TIME, // the correction: no beep before it
        GET_TIME,
        GET_SYS_VAL,
        SIGNAL,
        proto.P_MS_DIRECT,
      ]);
      assert.deepEqual(
        signals(s.transport).map((x) => x.parameters),
        [[1]]
      );
    });

    test('none when a write is unconfirmed, the correction too, even if the read-back is good', async () => {
      // The correction's reply is lost; the read-back after it is fine.
      const lost = lateStation((c, nth, p) =>
        c === SET_TIME && nth === 1 ? 'silent' : beeped(c, nth, p)
      );
      const t = await setCoupledStationTime(
        new SiMainStation(lost.transport),
        new Date(lost.clock),
        {
          ...lost.options,
          signal: true,
        }
      );
      assert.equal(t.beep, 'withheld');
      assert.equal(signals(lost.transport).length, 0);
      // The first write's reply is lost: unknown write.
      const first = lateStation((c, nth, p) =>
        c === SET_TIME && nth === 0 ? 'silent' : beeped(c, nth, p)
      );
      await assert.rejects(
        setCoupledStationTime(new SiMainStation(first.transport), new Date(first.clock), {
          ...fast,
          ...first.options,
          signal: true,
        }),
        ClockWriteUnknownError
      );
      assert.equal(signals(first.transport).length, 0);
    });

    test('none for another unit, a clock that stepped, or an asleep unit', async () => {
      // [name, station, SET_TIME sent, error]
      const cases: [
        string,
        () => ReturnType<typeof linkedStation>,
        number,
        new (...a: never[]) => Error,
      ][] = [
        [
          // Found at the check after the correction's read-back: both writes confirmed.
          'same code, another serial number at the last check',
          () =>
            lateStation((c, nth, p) =>
              c === GET_SYS_VAL && nth === 3 ? memoryOf(31, 102, p) : beeped(c, nth, p)
            ),
          2,
          StationChangedError,
        ],
        [
          'another code after the first write',
          () =>
            lateStation((c, nth, p) =>
              c === GET_SYS_VAL && nth > 1 ? memoryOf(32, 505050, p) : beeped(c, nth, p)
            ),
          1,
          ClockReadBackError,
        ],
        ['a clock that stepped', () => steppedOn(GET_SYS_VAL, 2, 1000, 125), 1, ClockReadBackError],
        [
          'asleep',
          () => lateStation((c, nth, p) => (c === GET_SYS_VAL ? 'silent' : beeped(c, nth, p))),
          0,
          CoupledStationAsleepError,
        ],
        [
          // As seen through a BSM7, which refused each memory read: no unit to set.
          'asleep, refused',
          () => lateStation((c, nth, p) => (c === GET_SYS_VAL ? 'nak' : beeped(c, nth, p))),
          0,
          CoupledStationAsleepError,
        ],
      ];
      for (const [name, make, written, error] of cases) {
        const s = make();
        await assert.rejects(
          setCoupledStationTime(new SiMainStation(s.transport), new Date(s.clock), {
            ...fast,
            ...s.options,
            signal: true,
          }),
          (e: unknown) => e instanceof error || assert.fail(`${name}: ${String(e)}`),
          name
        );
        assert.equal(signals(s.transport).length, 0, name);
        assert.equal(writes(s.transport), written, name);
        assert.deepEqual(
          s.transport.sent.at(-1),
          { command: SET_MS, parameters: [proto.P_MS_DIRECT] },
          name
        );
      }
    });

    test('none when the computer clock stepped during a write, the correction too', async () => {
      // Each set resolves: the read-back holds. The step makes the write's timing unsure.
      for (const nth of [0, 1]) {
        const s = steppedOn(SET_TIME, nth, 1000, 125);
        const t = await setCoupledStationTime(new SiMainStation(s.transport), new Date(s.clock), {
          ...s.options,
          signal: true,
        });
        assert.equal(t.beep, 'withheld', `SET_TIME ${nth}`);
        assert.equal(signals(s.transport).length, 0, `SET_TIME ${nth}`);
      }
    });

    test('only now given: a step back at a SET_TIME reply withholds it, the correction too', async () => {
      // `elapsed` is then `now`; the step falls inside the reading at the reply.
      for (const nth of [0, 1]) {
        let armed = false;
        const s = linkedStation(
          (c) => (c === SET_MS ? 4 : 125),
          (c, n) => ((armed ||= c === SET_TIME && n === nth), 4),
          beeped
        );
        const now = () => {
          const at = s.clock;
          if (armed) [armed, s.clock] = [false, s.clock - 120];
          return at;
        };
        const t = await setCoupledStationTime(new SiMainStation(s.transport), new Date(s.clock), {
          now,
          sleep: noSleep,
          signal: true,
        });
        assert.equal(t.beep, 'withheld', `SET_TIME ${nth}`);
        assert.equal(signals(s.transport).length, 0, `SET_TIME ${nth}`);
        assert.equal(writes(s.transport), nth + 1, `SET_TIME ${nth}`);
        assert.deepEqual(s.transport.sent.at(-1), {
          command: SET_MS,
          parameters: [proto.P_MS_DIRECT],
        });
      }
    });

    test('only now given: a pause in one reading and a step back in the next withhold it', async () => {
      // The pause falls in the reading that starts a write, the step in the one at its reply.
      for (const [pauseAfter, stepAt, written] of [
        [[GET_SYS_VAL, 1, 0], [SET_TIME, 0], 1],
        // The pause in the correction's own reading: it is not sent.
        [[GET_SYS_VAL, 2, 1], [SET_TIME, 1], 1],
      ] as const) {
        const s = pauseThenStep([...pauseAfter], [...stepAt]);
        const t = await setCoupledStationTime(new SiMainStation(s.transport), new Date(s.clock), {
          ...s.options,
          signal: true,
        });
        assert.equal(t.beep, 'withheld', `SET_TIME ${stepAt[1]}`);
        assert.equal(signals(s.transport).length, 0, `SET_TIME ${stepAt[1]}`);
        assert.equal(writes(s.transport), written, `SET_TIME ${stepAt[1]}`);
      }
    });

    test('none after a step in a read-back redo not kept, after the correction too', async () => {
      // Read-back `slow` takes 310 ms; its redos step the computer's clock by
      // `steps` ms each; the next read takes 40 ms and is kept.
      const station = (slow: number, steps: readonly number[]) => {
        let ahead = 0; // the steady clock minus the computer's clock
        const leg = (c: number, n: number) =>
          c !== GET_TIME
            ? 4
            : n === slow
              ? 155
              : n > slow && n - slow <= steps.length
                ? 10
                : n > slow
                  ? 20
                  : 4;
        const s = linkedStation(
          (c, n) => {
            if (c === SET_MS) return 4;
            if (c === SET_TIME) return 125;
            const step = c === GET_TIME && n > slow ? steps[n - slow - 1] : undefined;
            if (step === undefined) return leg(c, n);
            ahead -= step;
            return leg(c, n) + step;
          },
          leg,
          beeped
        );
        return Object.assign(s, { options: { ...s.options, elapsed: () => s.clock + ahead } });
      };
      for (const [slow, written] of [
        [1, 1],
        [2, 2],
      ] as const)
        for (const steps of [[120], [120, -120]]) {
          const name = `read-back ${slow}, steps ${steps}`;
          const s = station(slow, steps);
          const t = await setCoupledStationTime(new SiMainStation(s.transport), new Date(s.clock), {
            ...s.options,
            signal: true,
          });
          assert.equal(t.beep, 'withheld', name);
          assert.equal(signals(s.transport).length, 0, name);
          assert.equal(writes(s.transport), written, name);
          assert.deepEqual(s.transport.sent.at(-1), {
            command: SET_MS,
            parameters: [proto.P_MS_DIRECT],
          });
        }
    });

    test('none after opposite steps between read-back redos, after the correction too', async () => {
      // Read-back `slow` and its redos take 300, 310 and 40 ms (the last kept);
      // the computer's clock steps 120 ms ahead between the first two, back
      // between the last two.
      for (const [slow, written] of [
        [1, 1],
        [2, 2],
      ] as const) {
        const legs: Record<number, number> = { [slow]: 150, [slow + 1]: 155, [slow + 2]: 20 };
        let ahead = 0; // the steady clock minus the computer's clock
        let nows = -1;
        let step = 0;
        const s = linkedStation(
          (c, n) => (c === SET_MS ? 4 : c === SET_TIME ? 125 : c === GET_TIME ? (legs[n] ?? 4) : 4),
          (c, n) => {
            if (c === GET_TIME && (n === slow || n === slow + 1))
              [nows, step] = [0, n === slow ? 120 : -120];
            return c === GET_TIME ? (legs[n] ?? 4) : 4;
          },
          beeped
        );
        // The reply's reading is the first call after it; the next request's, the second.
        const now = () => {
          if (nows >= 0 && ++nows === 2)
            [nows, s.clock, ahead] = [-1, s.clock + step, ahead - step];
          return s.clock;
        };
        const t = await setCoupledStationTime(new SiMainStation(s.transport), new Date(s.clock), {
          ...s.options,
          now,
          elapsed: () => s.clock + ahead,
          signal: true,
        });
        assert.equal(t.beep, 'withheld', `read-back ${slow}`);
        assert.equal(signals(s.transport).length, 0, `read-back ${slow}`);
        assert.equal(writes(s.transport), written, `read-back ${slow}`);
        assert.deepEqual(s.transport.sent.at(-1), {
          command: SET_MS,
          parameters: [proto.P_MS_DIRECT],
        });
      }
    });

    test('a computer clock that fails as the correction is timed: set, no beep', async () => {
      // The read-back is approved on the first call after its unit check; the
      // correction's reading is the second.
      let nows = -1;
      const s = linkedStation(
        (c) => (c === SET_MS ? 4 : c === SET_TIME ? 125 : 4),
        (c, n) => ((nows = c === GET_SYS_VAL && n === 2 ? 0 : nows), 4),
        beeped
      );
      const now = () => {
        if (nows >= 0 && ++nows === 2) throw new Error('clock failed');
        return s.clock;
      };
      const t = await setCoupledStationTime(new SiMainStation(s.transport), new Date(s.clock), {
        ...s.options,
        now,
        elapsed: () => s.clock,
        signal: true,
      });
      assert.equal(t.beep, 'withheld');
      assert.equal(signals(s.transport).length, 0);
      assert.equal(writes(s.transport), 1);
    });

    test('none when the computer clock gives no number, or fails in a redo', async () => {
      /** Counts the clock calls after command `after`'s reply; `fault` may change one. */
      const station = (
        after: [number, number],
        slowFirstReadBack: boolean,
        fault: (call: 'now' | 'elapsed', nth: number, clock: number) => number
      ) => {
        const nths = { now: -1, elapsed: -1 };
        const leg = (c: number, n: number) =>
          c === GET_TIME && n === 1 && slowFirstReadBack ? 150 : 4;
        const s = linkedStation(
          (c, n) => (c === SET_MS ? 4 : c === SET_TIME ? 125 : leg(c, n)),
          (c, n) => {
            if (c === after[0] && n === after[1]) [nths.now, nths.elapsed] = [0, 0];
            return leg(c, n);
          },
          beeped
        );
        const call = (name: 'now' | 'elapsed') =>
          nths[name] < 0 ? s.clock : fault(name, ++nths[name], s.clock);
        return Object.assign(s, {
          options: { ...s.options, now: () => call('now'), elapsed: () => call('elapsed') },
        });
      };
      const set = (s: ReturnType<typeof station>) =>
        setCoupledStationTime(new SiMainStation(s.transport), new Date(s.clock), {
          ...s.options,
          signal: true,
        });
      // NaN as the correction is timed: the second reading after the read-back's check.
      const timed = station([GET_SYS_VAL, 2], false, (c, n, at) =>
        c === 'now' && n === 2 ? NaN : at
      );
      assert.equal((await set(timed)).beep, 'withheld');
      assert.deepEqual([signals(timed.transport).length, writes(timed.transport)], [0, 1]);
      // NaN at the reply to the read-back after the correction.
      const final = station([GET_TIME, 2], false, (c, n, at) =>
        c === 'now' && n === 1 ? NaN : at
      );
      await assert.rejects(set(final), ClockReadBackError);
      assert.deepEqual([signals(final.transport).length, writes(final.transport)], [0, 2]);
      // A slow read-back's redo: the computer's clock reads 112 ms back, then the
      // steady one fails; the first read is kept.
      const redo = station([GET_TIME, 2], true, (c, n, at) => {
        if (c === 'now' && n === 1) return at - 112;
        if (c === 'elapsed' && n === 2) throw new Error('clock failed');
        return at;
      });
      assert.equal((await set(redo)).beep, 'withheld');
      assert.deepEqual([signals(redo.transport).length, writes(redo.transport)], [0, 1]);
    });

    test('a correction past 2099 is no write left unsure: the beep goes', async () => {
      // 700 ms before 2100: the first write and its read-back land in 2099, 60 ms
      // behind; the correction, some 1.2 s on, would not.
      const s = linkedStation(
        (c) => (c === SET_MS ? 4 : 125),
        () => 4,
        beeped
      );
      s.clock = new Date(2099, 11, 31, 23, 59, 59, 300).getTime();
      const t = await setCoupledStationTime(new SiMainStation(s.transport), new Date(s.clock), {
        ...s.options,
        signal: true,
      });
      assert.equal(t.beep, 'confirmed');
      assert.deepEqual([signals(s.transport).length, writes(s.transport)], [1, 1]);
    });

    test('as a BSF9 was set through a BSM7: one F9 01 between the last unit check and F0 4D', async () => {
      // Serial number 589859, code 107; the 4-byte unit check answered as recorded.
      const recorded = [
        0x02, 0x83, 0x07, 0x00, 0x6b, 0x00, 0x00, 0x09, 0x00, 0x23, 0xb3, 0x01, 0x03,
      ];
      const s = linkedStation(
        (c) => (c === SET_MS ? 4 : 125),
        () => 4,
        (c, _nth, p) => {
          if (c === GET_SYS_VAL) return p[1] === 0x04 ? recorded : memoryOf(0x6b, 589859, p);
          return c === SIGNAL ? frame(SIGNAL, [0x00, 0x6b, p[0]!]) : undefined;
        },
        0x6b
      );
      const t = await setCoupledStationTime(new SiMainStation(s.transport), new Date(s.clock), {
        ...s.options,
        expectSerial: 589859,
        signal: true,
      });
      assert.deepEqual([t.serialNumber, t.stationCode, t.beep], [589859, 107, 'confirmed']);
      // As recorded, F0 53 to F0 4D, with one F9 01 put in before F0 4D.
      assert.deepEqual(steps(s.transport), [
        proto.P_MS_REMOTE,
        GET_SYS_VAL,
        GET_TIME,
        GET_SYS_VAL,
        SET_TIME,
        GET_TIME,
        GET_SYS_VAL,
        SET_TIME,
        GET_TIME,
        GET_SYS_VAL,
        SIGNAL,
        proto.P_MS_DIRECT,
      ]);
      assert.deepEqual(signals(s.transport)[0]!.parameters, [1]);
    });

    test('none when expectSerial finds another unit: nothing written', async () => {
      const s = lateStation();
      await assert.rejects(
        setCoupledStationTime(new SiMainStation(s.transport), new Date(s.clock), {
          ...s.options,
          expectSerial: 589859,
          signal: true,
        }),
        StationChangedError
      );
      assert.deepEqual([signals(s.transport).length, writes(s.transport)], [0, 0]);
      assert.deepEqual(s.transport.sent.at(-1), {
        command: SET_MS,
        parameters: [proto.P_MS_DIRECT],
      });
    });

    test('signalWithinMs: none for a result past the limit, as the time status', async () => {
      // A set corrected once: |offsetMs| + uncertaintyMs is about 135 ms.
      const set = async (within?: number) => {
        const s = lateStation();
        const t = await setCoupledStationTime(new SiMainStation(s.transport), new Date(s.clock), {
          ...s.options,
          signal: true,
          ...(within === undefined ? {} : { signalWithinMs: within }),
        });
        assert.equal(writes(s.transport), 2);
        assert.deepEqual(s.transport.sent.at(-1), {
          command: SET_MS,
          parameters: [proto.P_MS_DIRECT],
        });
        return {
          t,
          sent: signals(s.transport).length,
          off: Math.abs(t.offsetMs) + t.uncertaintyMs,
        };
      };
      const { off } = await set();
      assert.ok(off > 20 && off < 500, `${off}`);
      // The limit is the last good value; 0 is a limit too.
      for (const [within, beep, sent] of [
        [undefined, 'confirmed', 1],
        [500, 'confirmed', 1],
        [off, 'confirmed', 1],
        [off - 0.001, 'withheld', 0],
        [0, 'withheld', 0],
      ] as const) {
        const r = await set(within);
        assert.deepEqual([r.t.beep, r.sent], [beep, sent], `${within}`);
      }
    });

    test('signalWithinMs: a station far behind, its offset not undone by its sign', async () => {
      // SET_TIME confirmed but not applied: the station stays 2 s behind, too far
      // off for a correction.
      for (const [within, beep] of [
        [undefined, 'confirmed'],
        [500, 'withheld'],
      ] as const) {
        const s = linkedStation(
          (c) => (c === SET_MS ? 4 : 125),
          () => 4,
          (c, nth, p) => (c === SET_TIME ? frame(SET_TIME, [0x00, 0x1f, ...p]) : beeped(c, nth, p))
        );
        s.truth = -2000;
        const t = await setCoupledStationTime(new SiMainStation(s.transport), new Date(s.clock), {
          ...s.options,
          signal: true,
          ...(within === undefined ? {} : { signalWithinMs: within }),
        });
        assert.ok(t.offsetMs < -1800, `${t.offsetMs}`);
        assert.equal(t.beep, beep, `${within}`);
        assert.equal(writes(s.transport), 1);
      }
    });

    test('signalWithinMs that is no limit throws before anything is sent', async () => {
      // An object with no string form too: the error is still a RangeError.
      const odd = JSON.parse('{"toString":null}') as number;
      // Without signal too: a wrong setting shows before the day it is used.
      for (const [within, signal] of [
        [-1, true],
        [NaN, true],
        [Infinity, true],
        [odd, true],
        [-1, false],
      ] as const) {
        const s = lateStation();
        await assert.rejects(
          setCoupledStationTime(new SiMainStation(s.transport), new Date(s.clock), {
            ...s.options,
            signal,
            signalWithinMs: within,
          }),
          RangeError,
          typeof within
        );
        assert.equal(s.transport.sent.length, 0);
      }
    });

    test('a reply of the other clock command: no SIGNAL', async () => {
      // Not through the multiplexer, which matches replies by their command:
      // `[command, nth]` is answered with the other clock command's reply.
      const loose = ([swap, at]: [number, number]) => {
        const sent: number[] = [];
        const station: ISiStation = {
          sendMessage(m) {
            if (!('command' in m)) return Promise.reject(new Error('unexpected'));
            const { command, parameters: p } = m;
            const nth = sent.filter((c) => c === command).length;
            sent.push(command);
            if (command === SET_MS) return Promise.resolve([[command, 3, 0x00, 0x1f, p[0]!]]);
            if (command === GET_SYS_VAL)
              return Promise.resolve([memoryOf(31, 101, p).slice(1, -3)]);
            if (command === SIGNAL) return Promise.resolve([[command, 3, 0x00, 0x1f, p[0]!]]);
            const as =
              command === swap && nth === at
                ? command === SET_TIME
                  ? GET_TIME
                  : SET_TIME
                : command;
            const time = command === SET_TIME ? p : SAT_PM_BYTES;
            return Promise.resolve([[as, 9, 0x00, 0x1f, ...time]]);
          },
        };
        return { station, sent };
      };
      // [the reply swapped, SET_TIME sent, error]
      const cases: [[number, number], number, new (...a: never[]) => Error][] = [
        [[GET_TIME, 0], 0, Error],
        [[SET_TIME, 0], 1, ClockWriteUnknownError],
        [[GET_TIME, 1], 1, ClockReadBackError],
      ];
      for (const [swap, written, error] of cases) {
        const { station, sent } = loose(swap);
        await assert.rejects(
          setCoupledStationTime(station, SAT_PM, {
            ...fast,
            now: () => SAT_PM.getTime(),
            signal: true,
          }),
          error,
          `${swap}`
        );
        assert.equal(sent.filter((c) => c === SET_TIME).length, written, `${swap}`);
        assert.ok(!sent.includes(SIGNAL), `${swap}`);
        assert.equal(sent.at(-1), SET_MS, `${swap}`);
      }
    });

    test('a read-back with a reply of another command, kept or not: no SIGNAL', async () => {
      // Read-back replies in turn: [command answered, ms]; the first write is
      // on time, so only a quick, valid read-back would approve it.
      for (const replies of [
        [
          [SET_TIME, 300],
          [GET_TIME, 20],
        ],
        [
          [GET_TIME, 300],
          [SET_TIME, 310],
          [SET_TIME, 320],
          [SET_TIME, 330],
        ],
      ]) {
        let clock = SAT_PM.getTime();
        const sent: number[] = [];
        const station: ISiStation = {
          sendMessage(m) {
            if (!('command' in m)) return Promise.reject(new Error('unexpected'));
            const { command, parameters: p } = m;
            const nth = sent.filter((c) => c === command).length;
            sent.push(command);
            if (command === SET_MS) return Promise.resolve([[command, 3, 0x00, 0x1f, p[0]!]]);
            if (command === GET_SYS_VAL)
              return Promise.resolve([memoryOf(31, 101, p).slice(1, -3)]);
            if (command === SIGNAL) return Promise.resolve([[command, 3, 0x00, 0x1f, p[0]!]]);
            if (command === SET_TIME) return Promise.resolve([[command, 9, 0x00, 0x1f, ...p]]);
            const [as, ms] = nth === 0 ? [GET_TIME, 4] : replies[nth - 1]!;
            clock += ms!;
            return Promise.resolve([[as!, 9, 0x00, 0x1f, ...date2arr(new Date(clock))]]);
          },
        };
        await assert.rejects(
          setCoupledStationTime(station, new Date(clock), {
            ...fast,
            now: () => clock,
            signal: true,
          }),
          ClockReadBackError,
          `${replies}`
        );
        assert.ok(!sent.includes(SIGNAL), `${replies}`);
        assert.equal(sent.at(-1), SET_MS, `${replies}`);
      }
    });

    test('a signal that is no boolean throws before anything is sent', async () => {
      const s = lateStation();
      await assert.rejects(
        setCoupledStationTime(new SiMainStation(s.transport), new Date(s.clock), {
          ...s.options,
          signal: 'false' as unknown as boolean,
        }),
        TypeError
      );
      assert.equal(s.transport.sent.length, 0);
    });

    test('signal is read when the set is called', async () => {
      const s = lateStation();
      const options: { signal?: boolean; signalWithinMs?: number } = {
        ...s.options,
        signal: false,
      };
      const set = setCoupledStationTime(new SiMainStation(s.transport), new Date(s.clock), options);
      options.signal = true;
      assert.equal((await set).beep, undefined);
      assert.equal(signals(s.transport).length, 0);
      // The limit too: a beep withheld for it.
      const late = lateStation();
      const limited = { ...late.options, signal: true, signalWithinMs: 20 };
      const t = setCoupledStationTime(
        new SiMainStation(late.transport),
        new Date(late.clock),
        limited
      );
      limited.signalWithinMs = 500;
      assert.equal((await t).beep, 'withheld');
    });

    test('a lost or wrong signal reply: the clock is set, no more F9 or F6', async () => {
      for (const reply of [
        'silent',
        frame(SIGNAL, [0x00, 0x1f, 2]),
        frame(SIGNAL, [0x00, 0x20, 1]),
      ] as Reply[]) {
        const s = lateStation((c, nth, p) => (c === SIGNAL ? reply : beeped(c, nth, p)));
        const t = await setCoupledStationTime(new SiMainStation(s.transport), new Date(s.clock), {
          ...fast,
          ...s.options,
          signal: true,
        });
        assert.equal(t.beep, 'unconfirmed');
        assert.equal(signals(s.transport).length, 1);
        assert.equal(writes(s.transport), 2); // the first write and its correction
        assert.ok(commands(s.transport).every((c) => allowed.includes(c)));
      }
    });

    test('direct mode not confirmed afterwards: the result, beep included, comes with the error', async () => {
      const transport = new FakeTransport((command, parameters) => {
        if (command === SET_MS)
          return parameters[0] === proto.P_MS_DIRECT ? 'silent' : msReply(parameters);
        if (command === SET_TIME) return timeReply(command, parameters);
        if (command === GET_TIME) return timeReply(command, SAT_PM_BYTES);
        if (command === SIGNAL) return frame(SIGNAL, [0x00, 0x1f, parameters[0]!]);
        return undefined;
      });
      const err: unknown = await setCoupledStationTime(new SiMainStation(transport), SAT_PM, {
        ...fast,
        now: () => SAT_PM.getTime(),
        signal: true,
      }).then(
        () => assert.fail('resolved'),
        (e: unknown) => e
      );
      assert.ok(err instanceof ReaderModeUnknownError, String(err));
      assert.ok(err.operation.ok);
      assert.equal((err.operation.value as { beep?: string }).beep, 'confirmed');
      assert.equal(signals(transport).length, 1);
      assert.equal(writes(transport), 1);
    });
  });

  test('the clock calls never write memory, erase the backup or turn the unit off', async () => {
    // And a coupled call leaves the reader in direct mode, whatever went wrong.
    const forbidden = [0x82, proto.cmd.ERASE_BDATA, 0xf8];
    const odd: [string, (command: number, nth: number) => Reply][] = [
      ['answers', () => undefined],
      ['asleep', (c) => (c === GET_SYS_VAL ? 'silent' : undefined)],
      ['lost write', (c) => (c === SET_TIME ? 'silent' : undefined)],
      ['read-back refused', (c, nth) => (c === GET_TIME && nth > 0 ? 'nak' : undefined)],
      ['another unit', (c, nth) => (c === GET_SYS_VAL && nth > 0 ? memoryOf(31, 102) : undefined)],
    ];
    const runs: [string, boolean, (s: SiMainStation, o: typeof fast) => Promise<unknown>][] = [
      ['get', false, (s) => getStationTime(s)],
      ['set', false, (s) => setStationTime(s, SAT_PM)],
      ['coupled get', true, (s, o) => getCoupledStationTime(s, o)],
      ['coupled set', true, (s, o) => setCoupledStationTime(s, SAT_PM, o)],
    ];
    for (const [how, reply] of odd)
      for (const [name, coupled, run] of runs) {
        const transport = new FakeTransport((command, parameters, nth) => {
          if (command === SET_MS) return msReply(parameters);
          const r = reply(command, nth);
          if (r !== undefined) return r;
          if (command === SET_TIME) return timeReply(command, parameters);
          if (command === GET_TIME) return timeReply(command, SAT_PM_BYTES);
          return undefined;
        });
        await run(new SiMainStation(transport), fast).catch(() => undefined);
        assert.ok(!commands(transport).some((c) => forbidden.includes(c)), `${name}, ${how}`);
        if (coupled)
          assert.deepEqual(
            transport.sent.at(-1),
            { command: SET_MS, parameters: [proto.P_MS_DIRECT] },
            `${name}, ${how}`
          );
      }
  });
});
