// Authored for lool. Not ported from upstream.
// Reader BT framing, reassembly, readout decoding and the client's pull
// model, over a fake GATT link. Messages are built by hand from the
// published layout; card numbers are made up.

import { describe, test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';

import {
  decodeReadout,
  encodeMessage,
  READER_BT_MSG,
  READER_BT_UUID,
  Reassembler,
  toRaceResult,
  type ReaderBtReadout,
} from './messages.ts';
import { ReaderBt, type ConfirmRead, type GattLink } from './ReaderBt.ts';
import { toHalfDayClock } from '../output/ndjson.ts';
import { dayOfWeekFromRaw } from '../siProtocol.ts';

const MINIMAL = 'reader-bt-segmented-readout.hex';
/** What the client asks a SIAC for. */
const COMPLETE = 'reader-bt-segmented-complete-readout.hex';
const notifications = (name = MINIMAL): Uint8Array[] =>
  readFileSync(
    join(import.meta.dirname, '..', '..', 'tests', 'fixtures', 'synthetic', name),
    'utf8'
  )
    .split('\n')
    .filter((l) => l.trim() && !l.startsWith('#'))
    .map((l) => Uint8Array.from(l.trim().split(/\s+/), (h) => parseInt(h, 16)));

const u16 = (n: number) => [n & 0xff, n >> 8];
const u32 = (n: number) => [n & 0xff, (n >> 8) & 0xff, (n >> 16) & 0xff, n >>> 24];

const readout = (card: number, punches: [type: number, code: number, ms: number][] = []) =>
  encodeMessage(READER_BT_MSG.cardReadoutMinimal, [
    ...u32(card),
    15,
    ...u16(punches.length),
    ...punches.flatMap(([type, code, ms]) => [0, type, ...u16(code), ...u32(ms)]),
  ]);
const cardState = (card: number, inserted: boolean) =>
  encodeMessage(READER_BT_MSG.cardStateChange, [...u32(card), inserted ? 1 : 0, ...u16(1)]);
const segment = (flag: number, bytes: number[]) =>
  encodeMessage(READER_BT_MSG.segment, [flag, ...bytes]);

const reassemble = (packets: Uint8Array[]) => {
  const r = new Reassembler();
  return packets.map((p) => r.push(p));
};

describe('Reader BT reassembly', () => {
  test('four segments of the fixture make one 75-byte readout', () => {
    const results = reassemble(notifications());
    assert.deepEqual(results.slice(0, 3), [null, null, null]);
    const last = results[3];
    assert.ok(last && 'message' in last);
    assert.equal(last.message.length, 75);
    assert.equal(decodeReadout(last.message).cardNumber, 8123456);
  });

  test('a payload longer than the 16-bit length field cannot be encoded', () => {
    assert.throws(() => encodeMessage(READER_BT_MSG.feedback, new Uint8Array(0x10000)), RangeError);
  });

  test('a whole message passes through unchanged', () => {
    const m = readout(1234567);
    assert.deepEqual(reassemble([m]), [{ message: m }]);
  });

  test('a whole message inside a segmented one is kept; the half one is lost', () => {
    const m = [...readout(1234567)];
    const whole = readout(7654321);
    const results = reassemble([
      segment(1, [...u32(m.length), ...m.slice(0, 5)]),
      whole,
      segment(2, m.slice(5)),
    ]);
    assert.deepEqual(results, [
      null,
      { message: whole },
      { error: 'segment flag 2 without a first segment' },
    ]);
  });

  test('a continuation without a first segment is an error', () => {
    assert.deepEqual(reassemble([segment(0, [1, 2])]), [
      { error: 'segment flag 0 without a first segment' },
    ]);
  });

  test('a first segment mid-message restarts, and the restarted message completes', () => {
    const m = [...readout(1234567)];
    const results = reassemble([
      segment(1, [...u32(m.length), ...m.slice(0, 5)]),
      segment(1, [...u32(m.length), ...m.slice(0, 5)]),
      segment(2, m.slice(5)),
    ]);
    assert.equal(results[0], null);
    assert.deepEqual(results[1], { error: 'segmented message restarted' });
    assert.deepEqual(results[2], { message: Uint8Array.from(m) });
  });

  test('a first segment whose total is longer than any message is rejected', () => {
    // A message's length field is 16 bits, so it is at most 4 + 65535 bytes.
    assert.deepEqual(reassemble([segment(1, [...u32(4 + 0x10000), 1, 2])]), [
      { error: 'segment total 65540 is longer than any message' },
    ]);
  });

  test('a last segment short of the total length is dropped', () => {
    const m = [...readout(1234567)];
    const results = reassemble([
      segment(1, [...u32(m.length), ...m.slice(0, 5)]),
      segment(2, m.slice(5, -1)),
    ]);
    assert.deepEqual(results[1], { error: 'segments do not add up to the total length' });
  });

  test('segments are copied: a Buffer the link reuses after a push does not change the message', () => {
    const m = [...readout(1234567)];
    const first = Buffer.from(segment(1, [...u32(m.length), ...m.slice(0, 5)]));
    const r = new Reassembler();
    r.push(first);
    first.fill(0);
    assert.deepEqual(r.push(Buffer.from(segment(2, m.slice(5)))), {
      message: Uint8Array.from(m),
    });
  });

  test('a header whose length disagrees with the bytes is an error', () => {
    const m = readout(1234567);
    const results = reassemble([m.subarray(0, m.length - 1)]);
    assert.ok(results[0] && 'error' in results[0]);
  });
});

describe('Reader BT readout', () => {
  const fixtureReadout = (): ReaderBtReadout => {
    const last = reassemble(notifications())[3];
    assert.ok(last && 'message' in last);
    return decodeReadout(last.message);
  };

  test('decodes card, family and every punch record', () => {
    const r = fixtureReadout();
    assert.equal(r.cardFamily, 15);
    assert.deepEqual(
      r.punches.map((p) => [p.type, p.code]),
      [
        [1, 0],
        [2, 10],
        [3, 1],
        [7, 31],
        [7, 32],
        [7, 33],
        [5, 2],
        [6, 2],
      ]
    );
  });

  test('the stored bytes decode to the same readout', () => {
    const r = fixtureReadout();
    assert.deepEqual(decodeReadout(r.bytes), r);
  });

  test('a punch count that does not fit the payload is rejected', () => {
    const m = readout(1234567, [[7, 31, 0]]);
    m[9] = 2; // punch_count low byte
    assert.throws(() => decodeReadout(m), /2 punches do not fit/);
  });

  test('maps to the serial decoders’ race result', () => {
    const rr = toRaceResult(fixtureReadout());
    assert.equal(rr.cardNumber, 8123456);
    assert.equal(rr.clearTime, 36000);
    assert.deepEqual([rr.checkTime, rr.checkCode], [36005, 10]);
    assert.deepEqual([rr.startTime, rr.startCode, rr.startSubsec256], [36930, 1, 128]);
    assert.deepEqual([rr.finishTime, rr.finishCode, rr.finishSubsec256], [49510, 2, 64]);
    assert.deepEqual([rr.finishFirstTime, rr.finishFirstCode], [49509, 2]);
    assert.equal(rr.finishFirstSubsec256, undefined);
    assert.deepEqual(rr.punches, [
      { code: 31, time: 37200, weekdayRaw: 2 },
      { code: 32, time: 47107, weekdayRaw: 2 },
      { code: 33, time: 48600, weekdayRaw: 2 },
    ]);
  });

  test('a reserve record with a fraction has no code in the race result; the readout keeps it', () => {
    const r = decodeReadout(
      readout(8123456, [
        [4, 1, 2 * 86_400_000 + 36_929_500],
        [6, 2, 2 * 86_400_000 + 49_509_250],
      ])
    );
    const rr = toRaceResult(r);
    assert.deepEqual(
      [rr.startFirstTime, rr.startFirstSubsec256, rr.startFirstCode],
      [36929, 128, undefined]
    );
    assert.deepEqual(
      [rr.finishFirstTime, rr.finishFirstSubsec256, rr.finishFirstCode],
      [49509, 64, undefined]
    );
    assert.deepEqual(
      r.punches.map((p) => p.code),
      [1, 2]
    );
  });

  test('a week time of Tuesday 03:04:05 is Tuesday at 03:04:05 AM', () => {
    const rr = toRaceResult(
      decodeReadout(readout(1234567, [[7, 31, 2 * 86_400_000 + 11_045_000]]))
    );
    const p = rr.punches![0]!;
    assert.deepEqual(toHalfDayClock(p.time, null, undefined, p.weekdayRaw), {
      seconds_in_half_day: 11045,
      half_day: 0,
      weekday: 2,
      weekday_raw: 2,
    });
  });

  test('complete SIAC readout: battery data decoded, owner data zeroed in the stored bytes', () => {
    // Stands in for the owner data: a byte pattern, not a name.
    const owner = [0x01, 0xa5, 0x5a, 0xa5, 0x5a, 0xa5, 0x5a, 0xa5, 0x5a];
    const production = [43, 43, ...u16(120), ...u16(7), ...u16(2980), 24, 3, 15, 20, 11];
    const m = encodeMessage(READER_BT_MSG.cardReadoutComplete, [
      ...u32(8123456),
      15,
      ...u16(1),
      0,
      7,
      ...u16(31),
      ...u32(1000),
      ...production,
      ...owner,
    ]);
    const r = decodeReadout(m);
    assert.deepEqual(r.battery, {
      batteryMillivolts: 2980,
      hardwareVersion: '4.3',
      softwareVersion: '4.3',
      batteryDate: '2024-03-15',
    });
    const ownerAt = m.length - owner.length;
    assert.deepEqual([...r.bytes.subarray(0, ownerAt)], [...m.subarray(0, ownerAt)]);
    assert.ok(r.bytes.subarray(ownerAt).every((b) => b === 0));
    assert.deepEqual(decodeReadout(r.bytes), r);
    const rr = toRaceResult(r);
    assert.deepEqual(
      [rr.batteryMillivolts, rr.hardwareVersion, rr.softwareVersion, rr.batteryDate],
      [2980, '4.3', '4.3', '2024-03-15']
    );
  });

  test('complete readout of another card: no battery data, everything after the punches zeroed', () => {
    const m = encodeMessage(READER_BT_MSG.cardReadoutComplete, [
      ...u32(1234567),
      1,
      ...u16(0),
      1,
      65,
      66,
      0,
    ]);
    const r = decodeReadout(m);
    assert.equal(r.battery, undefined);
    assert.deepEqual([...r.bytes.subarray(11)], [0, 0, 0, 0]);
  });

  test('the stored bytes are a copy: zeroing the owner data leaves a Buffer passed in unchanged', () => {
    const m = Buffer.from(
      encodeMessage(READER_BT_MSG.cardReadoutComplete, [...u32(1234567), 1, ...u16(0), 1, 65, 66])
    );
    const before = [...m];
    decodeReadout(m);
    assert.deepEqual([...m], before);
  });

  test('a time past Saturday has no day of week', () => {
    const rr = toRaceResult(decodeReadout(readout(1234567, [[7, 31, 7 * 86_400_000]])));
    assert.equal(dayOfWeekFromRaw(rr.punches![0]!.weekdayRaw!), null);
  });
});

/** Fake link: records writes, lets the test deliver notifications. */
class FakeLink implements GattLink {
  writes: { characteristic: string; bytes: number[] }[] = [];
  subscribed: string[] = [];
  private subs = new Map<string, (b: Uint8Array) => void>();
  private disconnect: (() => void) | undefined;
  failWrites = false;
  private held: Promise<void> | undefined;

  /** Holds the next write until the test settles the returned promise. */
  holdNextWrite(): PromiseWithResolvers<void> {
    const write = Promise.withResolvers<void>();
    this.held = write.promise;
    return write;
  }
  async write(characteristic: string, bytes: Uint8Array): Promise<void> {
    if (this.failWrites) throw new Error('GATT write failed');
    this.writes.push({ characteristic, bytes: [...bytes] });
    const held = this.held;
    this.held = undefined;
    await held;
  }
  async subscribe(characteristic: string, onValue: (b: Uint8Array) => void): Promise<void> {
    this.subs.set(characteristic, onValue);
    this.subscribed.push(characteristic);
  }
  onDisconnect(listener: () => void): void {
    this.disconnect = listener;
  }
  notify(characteristic: string, bytes: Uint8Array): void {
    this.subs.get(characteristic)!(bytes);
  }
  dropConnection(): void {
    this.disconnect!();
  }
}

const REQUEST = [...encodeMessage(READER_BT_MSG.cardReadoutMinimal)];
/** A SIAC gets the complete readout, for its battery data. */
const REQUEST_SIAC = [...encodeMessage(READER_BT_MSG.cardReadoutComplete)];
const FEEDBACK_OK = [...encodeMessage(READER_BT_MSG.feedback, [1])];

const setup = async (opts: { confirmReads?: boolean } = {}) => {
  const link = new FakeLink();
  const reader = new ReaderBt(link, opts);
  const events: [string, unknown][] = [];
  const confirms: ConfirmRead[] = [];
  const readouts: ReaderBtReadout[] = [];
  reader
    .on('cardInserted', (n) => events.push(['inserted', n]))
    .on('cardRead', (r, confirm) => {
      events.push(['read', r.cardNumber]);
      confirms.push(confirm);
      readouts.push(r);
    })
    .on('cardRemoved', (n) => events.push(['removed', n]))
    .on('error', (e) => events.push(['error', e.message]));
  await reader.start();
  const state = (card: number, inserted: boolean) =>
    link.notify(READER_BT_UUID.cardState, cardState(card, inserted));
  const data = (bytes: Uint8Array) => link.notify(READER_BT_UUID.cardData, bytes);
  const flush = () => new Promise((r) => setImmediate(r));
  return { reader, link, events, confirms, readouts, state, data, flush };
};

describe('ReaderBt client', () => {
  test('subscribes to card data before card state, so every request has a listener for its reply', async () => {
    const { link } = await setup();
    assert.deepEqual(link.subscribed, [READER_BT_UUID.cardData, READER_BT_UUID.cardState]);
  });

  test('card in: request, segmented reply, cardRead, then OK feedback', async () => {
    const { link, events, readouts, state, data, flush } = await setup();
    state(8123456, true);
    await flush();
    assert.deepEqual(link.writes, [
      { characteristic: READER_BT_UUID.cardData, bytes: REQUEST_SIAC },
    ]);
    for (const n of notifications(COMPLETE)) data(n);
    await flush();
    assert.deepEqual(events, [
      ['inserted', 8123456],
      ['read', 8123456],
    ]);
    assert.equal(readouts[0]!.punches.length, 4);
    assert.equal(readouts[0]!.battery?.batteryMillivolts, 2980);
    assert.deepEqual(link.writes[1], {
      characteristic: READER_BT_UUID.cardData,
      bytes: FEEDBACK_OK,
    });
  });

  test('card out before the reply: the late reply is ignored and gets no feedback', async () => {
    const { link, events, state, data, flush } = await setup();
    state(8123456, true);
    await flush();
    state(8123456, false);
    for (const n of notifications(COMPLETE)) data(n);
    await flush();
    assert.deepEqual(events, [
      ['inserted', 8123456],
      ['removed', 8123456],
    ]);
    assert.deepEqual(
      link.writes.map((w) => w.bytes),
      [REQUEST_SIAC]
    );
  });

  test('swap: the old card’s reply is not used for the new card', async () => {
    const { link, events, state, data, flush } = await setup();
    state(1111111, true);
    await flush();
    state(1111111, false);
    state(2222222, true);
    data(readout(1111111));
    data(readout(2222222));
    await flush();
    assert.deepEqual(events, [
      ['inserted', 1111111],
      ['removed', 1111111],
      ['inserted', 2222222],
      ['read', 2222222],
    ]);
    assert.deepEqual(
      link.writes.map((w) => w.bytes),
      [REQUEST, REQUEST, FEEDBACK_OK]
    );
  });

  test('one read per insertion: a repeated card in is ignored until card out', async () => {
    const { link, events, state, data, flush } = await setup();
    state(1111111, true);
    data(readout(1111111));
    await flush();
    state(1111111, true);
    state(1111111, false);
    state(1111111, true);
    await flush();
    assert.deepEqual(
      events.map(([e]) => e),
      ['inserted', 'read', 'removed', 'inserted']
    );
    assert.deepEqual(
      link.writes.map((w) => w.bytes),
      [REQUEST, FEEDBACK_OK, REQUEST]
    );
  });

  test('a dropped connection mid-read loses the half message and the pending read', async () => {
    const { events, state, data, link, flush } = await setup();
    state(8123456, true);
    const [first, second] = notifications(COMPLETE);
    data(first!);
    data(second!);
    link.dropConnection();
    // After reconnecting, the rest of the old message arrives without its start.
    for (const n of notifications(COMPLETE).slice(2)) data(n);
    // A whole reply for the card read before the drop is not used either.
    data(readout(8123456));
    await flush();
    assert.deepEqual(events, [
      ['inserted', 8123456],
      ['error', 'Reader BT: segment flag 0 without a first segment'],
      ['error', 'Reader BT: segment flag 2 without a first segment'],
    ]);
  });

  test('confirmReads: no feedback until the app confirms, then once', async () => {
    const { link, confirms, state, data, flush } = await setup({ confirmReads: true });
    state(1111111, true);
    data(readout(1111111));
    await flush();
    assert.deepEqual(
      link.writes.map((w) => w.bytes),
      [REQUEST]
    );
    await confirms[0]!();
    await confirms[0]!();
    assert.deepEqual(
      link.writes.map((w) => w.bytes),
      [REQUEST, FEEDBACK_OK]
    );
  });

  test('confirmReads: a confirm after its card is out plays nothing, so the next card hears no beep', async () => {
    const { link, confirms, state, data, flush } = await setup({ confirmReads: true });
    state(1111111, true);
    await flush();
    data(readout(1111111));
    state(1111111, false);
    state(2222222, true);
    await confirms[0]!();
    assert.deepEqual(
      link.writes.map((w) => w.bytes),
      [REQUEST, REQUEST]
    );
  });

  test('confirmReads: a confirm waiting behind another write plays nothing if its card goes out first', async () => {
    const { reader, link, confirms, state, data, flush } = await setup({ confirmReads: true });
    state(1111111, true);
    data(readout(1111111));
    await flush();
    const held = link.holdNextWrite();
    const error = reader.feedback('error');
    await flush();
    const confirmed = confirms[0]!();
    state(1111111, false);
    held.resolve();
    await Promise.all([error, confirmed]);
    assert.deepEqual(
      link.writes.map((w) => w.bytes),
      [REQUEST, [...encodeMessage(READER_BT_MSG.feedback, [2])]]
    );
  });

  test('confirmReads: a confirm after a dropped connection plays nothing', async () => {
    const { link, confirms, state, data, flush } = await setup({ confirmReads: true });
    state(1111111, true);
    await flush();
    data(readout(1111111));
    link.dropConnection();
    await confirms[0]!();
    assert.deepEqual(
      link.writes.map((w) => w.bytes),
      [REQUEST]
    );
  });

  test('confirmReads: a pending confirm is shared, and a failed one can be called again', async () => {
    const { link, confirms, state, data, flush } = await setup({ confirmReads: true });
    state(1111111, true);
    data(readout(1111111));
    await flush();
    const write = link.holdNextWrite();
    const first = confirms[0]!();
    await flush();
    const second = confirms[0]!();
    write.reject(new Error('GATT write failed'));
    await assert.rejects(first, /GATT write failed/);
    await assert.rejects(second, /GATT write failed/);
    await confirms[0]!();
    assert.deepEqual(
      link.writes.map((w) => w.bytes),
      [REQUEST, FEEDBACK_OK, FEEDBACK_OK]
    );
  });

  test('confirmReads: the app can answer error feedback when it could not store the read', async () => {
    const { link, confirms, state, data } = await setup({ confirmReads: true });
    state(1111111, true);
    data(readout(1111111));
    await confirms[0]!('error');
    assert.deepEqual(link.writes.at(-1)!.bytes, [...encodeMessage(READER_BT_MSG.feedback, [2])]);
  });

  test('without confirmReads, confirm after the automatic feedback sends nothing more', async () => {
    const { link, confirms, state, data, flush } = await setup();
    state(1111111, true);
    data(readout(1111111));
    await flush();
    await confirms[0]!();
    assert.deepEqual(
      link.writes.map((w) => w.bytes),
      [REQUEST, FEEDBACK_OK]
    );
  });

  test('a failed request write is reported and the card can be read on its next insertion', async () => {
    const { link, events, state, flush } = await setup();
    link.failWrites = true;
    state(1111111, true);
    await flush();
    link.failWrites = false;
    state(1111111, false);
    state(1111111, true);
    await flush();
    assert.deepEqual(
      events.map(([e]) => e),
      ['inserted', 'error', 'removed', 'inserted']
    );
    assert.deepEqual(
      link.writes.map((w) => w.bytes),
      [REQUEST]
    );
  });

  test('a late failure of an earlier request does not cancel the request after it', async () => {
    const { link, events, state, data, flush } = await setup();
    const first = link.holdNextWrite();
    state(1111111, true);
    await flush();
    state(1111111, false);
    state(1111111, true);
    await flush();
    first.reject(new Error('GATT write failed'));
    await flush();
    data(readout(1111111));
    await flush();
    assert.deepEqual(
      events.map(([e]) => e),
      ['inserted', 'removed', 'inserted', 'error', 'read']
    );
  });

  test('writes go one at a time: the next card’s request waits for the feedback write', async () => {
    // A platform may reject a GATT operation while another one is in progress.
    const { link, state, data, flush } = await setup();
    state(1111111, true);
    await flush();
    const feedback = link.holdNextWrite();
    data(readout(1111111));
    await flush();
    state(1111111, false);
    state(2222222, true);
    await flush();
    assert.deepEqual(
      link.writes.map((w) => w.bytes),
      [REQUEST, FEEDBACK_OK]
    );
    feedback.resolve();
    await flush();
    assert.deepEqual(
      link.writes.map((w) => w.bytes),
      [REQUEST, FEEDBACK_OK, REQUEST]
    );
  });

  test('a queued request is not sent once its card is out: the reader would read the next card', async () => {
    const { link, state, data, flush } = await setup();
    state(1111111, true);
    await flush();
    const feedback = link.holdNextWrite();
    data(readout(1111111));
    await flush();
    state(1111111, false);
    state(2222222, true);
    state(2222222, false);
    state(8123456, true);
    feedback.resolve();
    await flush();
    assert.deepEqual(
      link.writes.map((w) => w.bytes),
      [REQUEST, FEEDBACK_OK, REQUEST_SIAC]
    );
  });

  test('a minimal reply to an earlier card’s request is not the SIAC’s read; its complete reply is', async () => {
    const { link, events, readouts, state, data, flush } = await setup();
    state(2222222, true);
    await flush();
    state(2222222, false);
    state(8123456, true);
    await flush();
    // The earlier request carries no card number: the reader answers it with the SIAC now in.
    data(readout(8123456));
    for (const n of notifications(COMPLETE)) data(n);
    await flush();
    assert.deepEqual(
      events.filter(([e]) => e === 'read'),
      [['read', 8123456]]
    );
    assert.equal(readouts[0]!.battery?.batteryMillivolts, 2980);
    assert.deepEqual(
      link.writes.map((w) => w.bytes),
      [REQUEST, REQUEST_SIAC, FEEDBACK_OK]
    );
  });
});
