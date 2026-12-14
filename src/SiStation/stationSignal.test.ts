// Authored for lool. Not ported from upstream.
//
// SIGNAL (0xF9), direct and through a coupled station: the bytes on the wire,
// through the real SiMainStation and multiplexer.

import { describe, test } from 'node:test';
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';

import { proto } from '../constants.ts';
import { render } from '../siProtocol.ts';
import { NakError } from '../transport/errors.ts';
import type { ISerialTransport } from '../transport/ISerialTransport.ts';
import { SiMainStation } from './SiMainStation.ts';
import type { ISiStation } from './ISiStation.ts';
import { CoupledStationAsleepError, ReaderModeUnknownError } from './readBackup.ts';
import { StationChangedError } from './stationClock.ts';
import { signal, signalCoupled } from './stationSignal.ts';

/** Records the bytes sent; answers each command with `reply(command, parameters)`. */
class FakeTransport extends EventEmitter implements ISerialTransport {
  out: number[][] = [];
  private reply: (command: number, parameters: number[]) => number[] | undefined;
  constructor(reply: (command: number, parameters: number[]) => number[] | undefined) {
    super();
    this.reply = reply;
  }
  open(): Promise<void> {
    return Promise.resolve();
  }
  send(bytes: number[]): Promise<void> {
    this.out.push(bytes);
    // [WAKEUP, STX, cmd, len, ...params, CRC1, CRC0, ETX]
    const r = this.reply(bytes[2]!, bytes.slice(4, 4 + bytes[3]!));
    if (r) setImmediate(() => this.emit('data', r));
    return Promise.resolve();
  }
  close(): Promise<void> {
    setImmediate(() => this.emit('close'));
    return Promise.resolve();
  }
}

const frame = (command: number, parameters: number[]) => render({ command, parameters });
/** A station that echoes SET_MS, tells the time, and beeps when `beeps`. */
const station = (
  beeps = true,
  signalReply = (p: number[]) => frame(proto.cmd.SIGNAL, [0x00, 0x1f, p[0]!])
) =>
  new FakeTransport((command, parameters) => {
    if (command === proto.cmd.SET_MS) return frame(command, [0x00, 0x1f, parameters[0]!]);
    if (command === proto.cmd.GET_TIME)
      return frame(command, [0x00, 0x1f, 26, 12, 12, 0x0d, 0x0f, 0x43, 0x80]);
    if (command === proto.cmd.SIGNAL && beeps) return signalReply(parameters);
    return undefined;
  });
const hex = (bytes: number[]) => bytes.map((b) => b.toString(16).padStart(2, '0')).join(' ');
const commands = (t: FakeTransport) => t.out.map((bytes) => bytes[2]);
// 200 ms a try: enough for a reply on a loaded machine, short for one that never comes.
const fast = { sleep: () => Promise.resolve(), maxRetries: 2, attemptTimeoutMs: 200 };

describe('station signal', () => {
  test('signal claims direct mode, then sends 02 F9 01 <count> CRC 03', async () => {
    const transport = station();
    await signal(new SiMainStation(transport), 2);
    // CRC 14 0A, checked against SPORTident's CRC algorithm.
    assert.deepEqual(transport.out.map(hex), [
      'ff 02 f0 01 4d 6d 0a 03',
      'ff 02 f9 01 02 14 0a 03',
    ]);
  });

  test('signalCoupled reads the clock first, then SIGNAL, then direct mode again', async () => {
    const transport = station();
    await signalCoupled(new SiMainStation(transport), 1, fast);
    const { SET_MS, GET_TIME, SIGNAL } = proto.cmd;
    assert.deepEqual(commands(transport), [SET_MS, GET_TIME, SIGNAL, SET_MS]);
    assert.equal(hex(transport.out[2]!), 'ff 02 f9 01 01 17 0a 03');
    assert.equal(transport.out.at(-1)![4], proto.P_MS_DIRECT);
  });

  test('an asleep coupled station is reported asleep and gets no SIGNAL', async () => {
    const transport = new FakeTransport((command, parameters) =>
      command === proto.cmd.SET_MS ? frame(command, [0x00, 0x1f, parameters[0]!]) : undefined
    );
    await assert.rejects(
      signalCoupled(new SiMainStation(transport), 1, fast),
      CoupledStationAsleepError
    );
    assert.ok(!commands(transport).includes(proto.cmd.SIGNAL));
  });

  test('a coupled SIGNAL answered by another station than the clock read is an error', async () => {
    // Station 31 answers GET_TIME, then is swapped for station 32, which gets
    // SIGNAL, beeps and answers.
    const transport = new FakeTransport((command, parameters) => {
      if (command === proto.cmd.SET_MS) return frame(command, [0x00, 0x1f, parameters[0]!]);
      if (command === proto.cmd.GET_TIME)
        return frame(command, [0x00, 0x1f, 26, 12, 12, 0x0d, 0x0f, 0x43, 0x80]);
      if (command === proto.cmd.SIGNAL) return frame(command, [0x00, 0x20, parameters[0]!]);
      return undefined;
    });
    await assert.rejects(signalCoupled(new SiMainStation(transport), 1, fast), /station 32/);
    assert.equal(transport.out.at(-1)![4], proto.P_MS_DIRECT);
  });

  test('a coupled SIGNAL without a reply is sent once, not retried into more beeps', async () => {
    const transport = station(false);
    await assert.rejects(
      signalCoupled(new SiMainStation(transport), 3, fast),
      /no reply to SIGNAL.*may have beeped/
    );
    assert.equal(commands(transport).filter((c) => c === proto.cmd.SIGNAL).length, 1);
    assert.equal(transport.out.at(-1)![4], proto.P_MS_DIRECT);
  });

  test('replies of the wrong length are errors', async () => {
    // SIGNAL: [F9, 03, CN1, CN0, count] only.
    for (const reply of [
      [0x00, 0x1f, 0x02, 0x07],
      [0x00, 0x1f],
    ]) {
      const transport = station(true, () => frame(proto.cmd.SIGNAL, reply));
      await assert.rejects(signal(new SiMainStation(transport), 2), /SIGNAL reply/);
    }
    // The coupled GET_TIME before it: 9 bytes after the length, or no SIGNAL.
    const transport = new FakeTransport((command, parameters) => {
      if (command === proto.cmd.SET_MS) return frame(command, [0x00, 0x1f, parameters[0]!]);
      if (command === proto.cmd.GET_TIME) return frame(command, []);
      return undefined;
    });
    await assert.rejects(signalCoupled(new SiMainStation(transport), 1, fast), /GET_TIME reply/);
    assert.ok(!commands(transport).includes(proto.cmd.SIGNAL));
    assert.equal(transport.out.at(-1)![4], proto.P_MS_DIRECT);
  });

  test('a reply without the count is an error', async () => {
    const transport = station(true, () => frame(proto.cmd.SIGNAL, [0x00, 0x1f, 0x05]));
    await assert.rejects(
      signal(new SiMainStation(transport), 2),
      /SIGNAL reply.*count 2.*: f9 03 00 1f 05/
    );
  });

  test('refuses a count that does not fit, before sending anything', async () => {
    for (const count of [0, 256, 1.5, NaN]) {
      for (const run of [signal, signalCoupled]) {
        const transport = station();
        await assert.rejects(run(new SiMainStation(transport), count), RangeError);
        assert.deepEqual(transport.out, [], `${run.name} ${count}`);
      }
    }
  });

  // The SIGNAL request and replies as recorded on hardware, CRC included, fed
  // to the parser unchanged; the SET_MS and GET_TIME replies are made up.
  const recordedRequest = 'ff 02 f9 01 01 17 0a 03';
  const recorded = {
    direct10: [0x02, 0xf9, 0x03, 0x00, 0x0a, 0x01, 0x75, 0x28, 0x03],
    coupled107: [0x02, 0xf9, 0x03, 0x00, 0x6b, 0x01, 0xf4, 0x6d, 0x03],
    coupled29: [0x02, 0xf9, 0x03, 0x00, 0x1d, 0x01, 0x75, 0x5a, 0x03],
  };
  /** Every SIGNAL sent. */
  const signals = (t: FakeTransport) => t.out.filter((b) => b[2] === proto.cmd.SIGNAL).map(hex);
  const recordedStation = (code: number, signalReply: number[]) =>
    new FakeTransport((command, parameters) => {
      if (command === proto.cmd.SET_MS) return frame(command, [0x00, code, parameters[0]!]);
      if (command === proto.cmd.GET_TIME)
        return frame(command, [0x00, code, 26, 12, 12, 0x0d, 0x0f, 0x43, 0x80]);
      if (command === proto.cmd.SIGNAL) return signalReply;
      return undefined;
    });

  test('replays the recorded direct exchange (code 10)', async () => {
    const transport = recordedStation(0x0a, recorded.direct10);
    await signal(new SiMainStation(transport), 1);
    assert.deepEqual(signals(transport), [recordedRequest]);
  });

  for (const [name, code] of [
    ['coupled107', 0x6b],
    ['coupled29', 0x1d],
  ] as const) {
    test(`replays the recorded coupled exchange (${name})`, async () => {
      const transport = recordedStation(code, recorded[name]);
      await signalCoupled(new SiMainStation(transport), 1, fast);
      assert.deepEqual(signals(transport), [recordedRequest]);
    });
  }

  test('replays the two and three beeps recorded on hardware, each heard', async () => {
    const direct = recordedStation(0x0a, [0x02, 0xf9, 0x03, 0x00, 0x0a, 0x02, 0x76, 0x28, 0x03]);
    await signal(new SiMainStation(direct), 2);
    assert.deepEqual(signals(direct), ['ff 02 f9 01 02 14 0a 03']);
    const coupled = recordedStation(0x6b, [0x02, 0xf9, 0x03, 0x00, 0x6b, 0x03, 0xf6, 0x6d, 0x03]);
    await signalCoupled(new SiMainStation(coupled), 3, fast);
    assert.deepEqual(signals(coupled), ['ff 02 f9 01 03 15 0a 03']);
  });

  test('a NAK to the clock read: only the clock read is sent again, then one SIGNAL', async () => {
    // As seen through a BSM8: GET_TIME refused once, then answered (the
    // replies here are built, not the recorded bytes).
    let reads = 0;
    const transport = new FakeTransport((command, parameters) => {
      if (command === proto.cmd.SET_MS) return frame(command, [0x00, 0x6b, parameters[0]!]);
      if (command === proto.cmd.GET_TIME)
        return reads++ === 0
          ? [proto.NAK]
          : frame(command, [0x00, 0x6b, 26, 12, 12, 0x0d, 0x0f, 0x43, 0x80]);
      if (command === proto.cmd.SIGNAL)
        return [0x02, 0xf9, 0x03, 0x00, 0x6b, 0x03, 0xf6, 0x6d, 0x03];
      return undefined;
    });
    // Each send's failure: the clock read is sent again on the NAK, not on a timeout.
    const station = new SiMainStation(transport);
    const failures: unknown[] = [];
    const sendMessage = station.sendMessage.bind(station);
    station.sendMessage = (...args) =>
      sendMessage(...args).catch((e: unknown) => {
        failures.push(e);
        throw e;
      });
    await signalCoupled(station, 3, fast);
    assert.equal(failures.length, 1);
    assert.ok(failures[0] instanceof NakError, String(failures[0]));
    const { SET_MS, GET_TIME, SIGNAL } = proto.cmd;
    assert.deepEqual(commands(transport), [SET_MS, GET_TIME, GET_TIME, SIGNAL, SET_MS]);
  });

  describe('signalCoupled with expectSerial', () => {
    const { SET_MS, GET_SYS_VAL, SIGNAL } = proto.cmd;
    /** Unit `serial`, code 31: its first 128 bytes hold the serial number
     * first. Its SIGNAL reply names `signalCode`. */
    const unit = (serial: number, awake = true, signalCode = 0x1f) => {
      const memory = [
        ...[24, 16, 8, 0].map((s) => (serial >>> s) & 0xff),
        ...Array<number>(124).fill(0),
      ];
      return new FakeTransport((command, p) => {
        if (command === SET_MS) return frame(command, [0x00, 0x1f, p[0]!]);
        if (command === GET_SYS_VAL && awake)
          return frame(command, [0x00, 0x1f, p[0]!, ...memory.slice(p[0]!, p[0]! + p[1]!)]);
        if (command === SIGNAL) return frame(SIGNAL, [0x00, signalCode, p[0]!]);
        return undefined;
      });
    };

    test('the unit expected: its serial number is read, then one SIGNAL', async () => {
      const transport = unit(589859);
      await signalCoupled(new SiMainStation(transport), 1, { ...fast, expectSerial: 589859 });
      // The serial number twice: 128 bytes, then 4 sent once, right before SIGNAL.
      assert.deepEqual(commands(transport), [SET_MS, GET_SYS_VAL, GET_SYS_VAL, SIGNAL, SET_MS]);
      assert.equal(transport.out.at(-1)![4], proto.P_MS_DIRECT);
    });

    test('another unit, the same code: no SIGNAL, direct mode again', async () => {
      const transport = unit(42);
      const err: unknown = await signalCoupled(new SiMainStation(transport), 1, {
        ...fast,
        expectSerial: 7,
      }).then(
        () => assert.fail('resolved'),
        (e: unknown) => e
      );
      assert.ok(err instanceof StationChangedError, String(err));
      assert.deepEqual([err.serialNumber, err.found, err.wrote], [7, 42, false]);
      assert.deepEqual(commands(transport), [SET_MS, GET_SYS_VAL, SET_MS]);
      assert.equal(transport.out.at(-1)![4], proto.P_MS_DIRECT);
    });

    test('a SIGNAL answered by another code: an error, after the SIGNAL', async () => {
      const transport = unit(589859, true, 0x20);
      await assert.rejects(
        signalCoupled(new SiMainStation(transport), 1, { ...fast, expectSerial: 589859 }),
        /station 32 answered SIGNAL, not station 31/
      );
      assert.equal(transport.out.at(-1)![4], proto.P_MS_DIRECT);
    });

    test('a unit that does not answer: asleep, no SIGNAL', async () => {
      const transport = unit(589859, false);
      await assert.rejects(
        signalCoupled(new SiMainStation(transport), 1, { ...fast, expectSerial: 589859 }),
        CoupledStationAsleepError
      );
      assert.ok(!commands(transport).includes(SIGNAL));
      assert.equal(transport.out.at(-1)![4], proto.P_MS_DIRECT);
    });

    test('expectSerial is read when the call is made', async () => {
      const transport = unit(42);
      const options: { expectSerial?: number } = { ...fast, expectSerial: 7 };
      const call = signalCoupled(new SiMainStation(transport), 1, options);
      options.expectSerial = 42;
      await assert.rejects(call, StationChangedError);
      assert.ok(!commands(transport).includes(SIGNAL));
    });
  });

  test('a coupled clock read answered with another command: no SIGNAL', async () => {
    // Not through the multiplexer, which matches replies by their command.
    const sent: number[] = [];
    const loose: ISiStation = {
      sendMessage(m) {
        if (!('command' in m)) return Promise.reject(new Error('unexpected'));
        sent.push(m.command);
        const { SET_MS, GET_TIME, SET_TIME } = proto.cmd;
        if (m.command === SET_MS)
          return Promise.resolve([[SET_MS, 3, 0x00, 0x1f, m.parameters[0]!]]);
        // A SET_TIME reply of the length of a GET_TIME one.
        if (m.command === GET_TIME)
          return Promise.resolve([[SET_TIME, 9, 0x00, 0x1f, 26, 12, 12, 0x0d, 0x0f, 0x43, 0x80]]);
        return Promise.resolve([[m.command, 3, 0x00, 0x1f, m.parameters[0]!]]);
      },
    };
    await assert.rejects(signalCoupled(loose, 1, fast), /GET_TIME/);
    assert.ok(!sent.includes(proto.cmd.SIGNAL));
    assert.equal(sent.at(-1), proto.cmd.SET_MS);
  });

  test('sends only SET_MS, GET_TIME and SIGNAL; coupled ends in direct mode', async () => {
    // So never SET_SYS_VAL, ERASE_BDATA, SET_TIME or OFF, on a failure either.
    // The bytes themselves, not proto.cmd: a wrong constant must not pass.
    const allowed = [0xf0, 0xf7, 0xf9];
    const wrongCount = (p: number[]) => frame(proto.cmd.SIGNAL, [0x00, 0x1f, p[0]! + 1]);
    // What each call must end in, and the SIGNALs it may send: [direct, coupled].
    const cases: [string, () => FakeTransport, [RegExp | null, RegExp | null], [number, number]][] =
      [
        ['ok', () => station(), [null, null], [1, 1]],
        [
          'no reply',
          () => station(false),
          [/no reply to SIGNAL.*may have beeped/, /no reply to SIGNAL.*may have beeped/],
          [1, 1],
        ],
        [
          'wrong count',
          () => station(true, wrongCount),
          [/does not carry the count 1/, /does not carry the count 1/],
          [1, 1],
        ],
        [
          'asleep',
          () =>
            new FakeTransport((command, parameters) =>
              command === proto.cmd.SET_MS
                ? frame(command, [0x00, 0x1f, parameters[0]!])
                : undefined
            ),
          [/no reply to SIGNAL.*may have beeped/, /asleep/],
          [1, 0],
        ],
      ];
    for (const [name, make, ends, sent] of cases) {
      for (const coupled of [false, true]) {
        if (name === 'asleep' && !coupled) continue; // direct, the same as no reply
        const transport = make();
        const s = new SiMainStation(transport);
        const outcome = await (coupled ? signalCoupled(s, 1, fast) : signal(s, 1)).then(
          () => undefined,
          (e: unknown) => e
        );
        const label = `${coupled ? 'signalCoupled' : 'signal'} ${name}`;
        const end = ends[coupled ? 1 : 0];
        if (end === null) assert.equal(outcome, undefined, label);
        else {
          // The error expected, not one that says the reader stayed coupled.
          assert.ok(!(outcome instanceof ReaderModeUnknownError), `${label}: ${String(outcome)}`);
          assert.match(String(outcome), end, label);
        }
        assert.equal(signals(transport).length, sent[coupled ? 1 : 0], label);
        assert.ok(
          commands(transport).every((c) => allowed.includes(c!)),
          label
        );
        if (coupled) {
          assert.equal(transport.out.at(-1)![2], proto.cmd.SET_MS, label);
          assert.equal(transport.out.at(-1)![4], proto.P_MS_DIRECT, label);
        }
      }
    }
  });
});
