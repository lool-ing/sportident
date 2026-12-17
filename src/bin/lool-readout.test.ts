// Authored for lool. Not ported from upstream.
//
// lool-readout keeps reading after a failed card read or a serial-port
// error: one bad card must not end readout for the day.

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';

import { makeShutdown, startupExitCode, wireReadout } from './lool-readout.ts';
import { NdjsonEmitter } from '../output/ndjson.ts';
import type { SiMainStation } from '../SiStation/SiMainStation.ts';
import type { ISerialTransport } from '../transport/ISerialTransport.ts';
import { DeviceClosedError } from '../transport/errors.ts';
import { SiCard9 } from '../SiCard/types/SiCard9.ts';
import { fixture as si9 } from '../../tests/fixtures/upstream/si9-typical.ts';

test('a failed card read and a transport error are reported; the next card is still emitted; a device close exits 3', () => {
  const station = new EventEmitter();
  const transport = new EventEmitter();
  const lines: string[] = [];
  const emitter = new NdjsonEmitter({ device_path: '/dev/test', out: (l) => lines.push(l) });
  const shutdowns: number[] = [];
  wireReadout(
    station as unknown as SiMainStation,
    transport as unknown as ISerialTransport,
    emitter,
    { once: false },
    async (code) => void shutdowns.push(code)
  );

  station.emit('error', new Error('card removed during read'));
  transport.emit('error', new Error('EIO'));
  const card = new SiCard9(si9.cardData.cardNumber as number);
  card.decodeFromStorage(si9.storageData);
  station.emit('cardRead', card);

  const events = lines.map((l) => JSON.parse(l) as { event: string; error?: string });
  assert.deepStrictEqual(
    events.map((e) => [e.event, e.error]),
    [
      ['connection_changed', 'card removed during read'],
      ['connection_changed', 'EIO'],
      ['card_read', undefined],
    ]
  );
  assert.deepStrictEqual(shutdowns, [], 'readout keeps running');

  // The device going away mid-read is the one error that ends readout.
  station.emit('error', new DeviceClosedError('transport closed mid-flight'));
  assert.deepStrictEqual(shutdowns, [3]);
});

test('an unsupported card gives a card_unsupported line', () => {
  const station = new EventEmitter();
  const lines: string[] = [];
  const emitter = new NdjsonEmitter({ device_path: '/dev/test', out: (l) => lines.push(l) });
  wireReadout(
    station as unknown as SiMainStation,
    new EventEmitter() as unknown as ISerialTransport,
    emitter,
    { once: false },
    async () => undefined
  );
  station.emit('cardUnsupported', { cardNumber: 3_500_000, command: 0xe8, seriesByte: 0x0f });
  const e = JSON.parse(lines[0]!) as Record<string, unknown>;
  assert.deepStrictEqual(
    [e.event, e.card_number, e.detect_command, e.card_series_byte],
    ['card_unsupported', 3_500_000, 0xe8, 0x0f]
  );
});

test('the device closing while idle exits 3; our own shutdown keeps its code', async () => {
  const station = new EventEmitter();
  const emitter = new NdjsonEmitter({ device_path: '/dev/test', out: () => undefined });
  const exits: number[] = [];
  const shutdown = makeShutdown({
    closeStation: async () => void station.emit('connectionChanged', 'closed'), // as station.close() does
    closeRecord: async () => undefined,
    exit: (code) => void exits.push(code),
  });
  wireReadout(
    station as unknown as SiMainStation,
    new EventEmitter() as unknown as ISerialTransport,
    emitter,
    { once: false },
    shutdown
  );

  // Ctrl-C: closing the station emits 'closed', which must not change the code.
  await shutdown(0);
  assert.deepStrictEqual(exits, [0]);

  // Unplugged while idle, on a fresh process.
  exits.length = 0;
  const station2 = new EventEmitter();
  const shutdown2 = makeShutdown({
    closeStation: async () => undefined,
    closeRecord: async () => undefined,
    exit: (code) => void exits.push(code),
  });
  wireReadout(
    station2 as unknown as SiMainStation,
    new EventEmitter() as unknown as ISerialTransport,
    emitter,
    { once: false },
    shutdown2
  );
  station2.emit('connectionChanged', 'closed');
  void shutdown2(0); // a SIGTERM right behind it does not change the code
  await new Promise((r) => setTimeout(r, 20));
  assert.deepStrictEqual(exits, [3]);
});

test('--once: a read card exits 0, even though closing the station emits closed', async () => {
  const station = new EventEmitter();
  const emitter = new NdjsonEmitter({ device_path: '/dev/test', out: () => undefined });
  const exits: number[] = [];
  const shutdown = makeShutdown({
    closeStation: async () => void station.emit('connectionChanged', 'closed'),
    closeRecord: async () => undefined,
    exit: (code) => void exits.push(code),
  });
  wireReadout(
    station as unknown as SiMainStation,
    new EventEmitter() as unknown as ISerialTransport,
    emitter,
    { once: true },
    shutdown
  );
  const card = new SiCard9(si9.cardData.cardNumber as number);
  card.decodeFromStorage(si9.storageData);
  station.emit('cardRead', card);
  await new Promise((r) => setTimeout(r, 20));
  assert.deepStrictEqual(exits, [0]);
});

test('startup exit code: an EIO from open() is a bad device (1); after open it is a lost device (3)', () => {
  const openError = new Error('Error Input/output error Cannot open /dev/ttyS3');
  assert.strictEqual(startupExitCode(openError, false), 1);
  assert.strictEqual(startupExitCode(new DeviceClosedError('gone'), false), 1);
  assert.strictEqual(
    startupExitCode(Object.assign(new Error('write failed'), { code: 'EIO' }), true),
    3
  );
  assert.strictEqual(startupExitCode(new DeviceClosedError('gone'), true), 3);
  assert.strictEqual(startupExitCode(new Error('No answer from the station'), true), 1);
});

test('a second signal exits at once with the first code when closing hangs', async () => {
  const exits: number[] = [];
  const onExit = (code: number): void => void exits.push(code);
  const shutdown = makeShutdown({
    closeStation: () => new Promise<void>(() => undefined), // port.close() never returns
    closeRecord: async () => undefined,
    exit: onExit,
  });
  void shutdown(0);
  await new Promise((r) => setTimeout(r, 20));
  assert.deepStrictEqual(exits, []);
  shutdown.force();
  assert.deepStrictEqual(exits, [0]);
  const fresh = makeShutdown({
    closeStation: async () => undefined,
    closeRecord: async () => undefined,
    exit: onExit,
  });
  fresh.force(); // no code taken yet: nothing to force
  assert.deepStrictEqual(exits, [0]);
});

test('startup exit code: errno code and the binding drain error count, a path with EIO does not', () => {
  const errno = Object.assign(new Error('write failed'), { code: 'EIO' });
  assert.strictEqual(startupExitCode(errno, true), 3);
  assert.strictEqual(startupExitCode(new Error('Input/output error, cannot drain'), true), 3);
  const timeout = new Error(
    'No answer from the station on /dev/EIO at 38400 baud (Send timed out)'
  );
  assert.strictEqual(startupExitCode(timeout, true), 1);
  const inPath = new Error('No answer on /dev/Input/output error, cannot drain (Send timed out)');
  assert.strictEqual(startupExitCode(inPath, true), 1);
});

test('the first signal during a failure shutdown waits for it; only the second forces', async () => {
  const exits: number[] = [];
  const onExit = (code: number): void => void exits.push(code);
  let release: () => void = () => undefined;
  const shutdown = makeShutdown({
    closeStation: async () => undefined,
    closeRecord: () => new Promise<void>((resolve) => (release = resolve)), // flushing
    exit: onExit,
  });
  void shutdown(1); // a startup failure is flushing the recording
  await new Promise((r) => setTimeout(r, 20));
  shutdown.signal();
  assert.deepStrictEqual(exits, [], 'the first signal does not cut the flush short');
  release();
  await new Promise((r) => setTimeout(r, 20));
  assert.deepStrictEqual(exits, [1]);

  const hung = makeShutdown({
    closeStation: () => new Promise<void>(() => undefined),
    closeRecord: async () => undefined,
    exit: onExit,
  });
  hung.signal();
  await new Promise((r) => setTimeout(r, 20));
  hung.signal();
  assert.deepStrictEqual(exits, [1, 0]);
});

test('a close that hangs does not keep the process: the recording is flushed and the code taken', async () => {
  const exits: number[] = [];
  const closed: string[] = [];
  const shutdown = makeShutdown({
    closeStation: () => new Promise<void>(() => undefined), // port.close() on a dead adapter
    closeRecord: async () => void closed.push('record'),
    exit: (code) => void exits.push(code),
    closeTimeoutMs: 30,
  });
  await shutdown(3);
  assert.deepStrictEqual(closed, ['record']);
  assert.deepStrictEqual(exits, [3]);
});
