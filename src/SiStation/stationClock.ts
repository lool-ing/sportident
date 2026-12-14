// Authored for lool. Not ported from upstream.
//
// A station's clock: GET_TIME (0xF7) and SET_TIME (0xF6), on the station in
// the USB port or, through it, on a station coupled on top of it.
//
// Facts from SPORTident's PC Programmer's Guide 5 (BS7/8 instructions): both
// replies carry CN1 CN0 and then 7 bytes, the same layout SET_TIME sends:
// year (2 digits), month, day, a day byte (bits 3-1 weekday, 0 = Sunday; bit 0
// pm), seconds in the half day (2 bytes, big-endian) and 1/256 s. date2arr
// writes that layout. The station keeps wall-clock time, no time zone: the
// computer's local time, or UTC plus a fixed offset (ClockOptions.offsetMin).

import { proto } from '../constants.ts';
import { arr2date, date2arr, SI_TIME_CUTOFF } from '../siProtocol.ts';
import { STATION_CONFIG_OFFSETS } from './BaseSiStation.ts';
import type { ISiStation } from './ISiStation.ts';
import {
  direct,
  oneAtATime,
  withCoupledStation,
  type CoupledReadOptions,
  type CoupledSend,
} from './readBackup.ts';

/** A station's clock as read, against this computer's clock. */
export interface StationTime {
  /** The station's time, read as local time on this computer, or as UTC +
   * `offsetMin` when that option is given. */
  time: Date;
  /** The weekday the station keeps (0 Sunday … 6 Saturday, 7 none). It can
   * disagree with `time.getDay()` on a clock set without one. */
  weekday: number;
  /** Code number from the reply (CN1 CN0): tells which station answered. */
  stationCode: number;
  /** Station minus computer in ms, when the reply arrived: stations read
   * their clock as they answer. Positive: the station is ahead. */
  offsetMs: number;
  /** The time from that request's first attempt to its reply (all attempts,
   * when it was retried). The station read its clock somewhere in it, so
   * `offsetMs` is good to ± this. */
  uncertaintyMs: number;
}

/** A coupled station's clock, with what tells the unit apart. */
export interface CoupledStationTime extends StationTime {
  /** The station's serial number: two units with one code differ here. */
  serialNumber: number;
  /** The station's mode byte, raw: a `StationMode` value (Control, Clear, …)
   * or another one. */
  mode: number;
}

/** A coupled set's result; `beep` only when `signal` was asked for. */
export interface CoupledSetResult extends CoupledStationTime, SetStationTimeResult {
  /** The confirmation beep: `confirmed`, the station answered SIGNAL;
   * `unconfirmed`, SIGNAL went out without a valid answer, so it may have
   * beeped, or another unit did; `withheld`, none was sent, as a SET_TIME
   * (the correction) was not confirmed, or the computer's clock stepped, or a
   * reading of it failed or gave no number, from a write until its read-back
   * was approved, or the result is past `signalWithinMs`. The clock result
   * stands either way. */
  beep?: 'confirmed' | 'unconfirmed' | 'withheld';
}

/** A set's result: the clock read back after the write, and before it. */
export interface SetStationTimeResult extends StationTime {
  /** The clock as read before the write; none when it could not be decoded
   * (a clock never set, month 0) or timed (the computer's clock stepped
   * between the read and the write), though the set still works. */
  before?: StationTime;
}

export interface ClockOptions {
  /** The computer's clock (tests inject one). Default: Date.now. */
  now?: () => number;
  /** A clock that never steps, in ms, to tell whether `now` stepped during a
   * round trip (tests inject one). Default: performance.now, or `now` when
   * only that is given: then a step is not surely seen. */
  elapsed?: () => number;
  /** Keep the station at UTC plus this many minutes (120 for CEST) rather
   * than this computer's local time: a competition on one fixed offset
   * keeps it across a summer time switch. Whole minutes, under a day. */
  offsetMin?: number;
}

/** The computer's clock, one that never steps, and the station's offset
 * from UTC (undefined: local time). */
interface Clock {
  now: () => number;
  elapsed: () => number;
  offsetMin: number | undefined;
  /** The last reading taken on it. */
  last?: Reading;
}

/** Throws before anything is sent when `offsetMin` is no offset. */
function clockOf({ now, elapsed, offsetMin }: ClockOptions): Clock {
  if (offsetMin !== undefined && !(Number.isInteger(offsetMin) && Math.abs(offsetMin) < 24 * 60))
    throw new RangeError(`offsetMin is whole minutes under a day, not ${offsetMin}`);
  return { now: now ?? Date.now, elapsed: elapsed ?? now ?? (() => performance.now()), offsetMin };
}

/** A read is approved only after its unit check: the computer's clock must
 * not have stepped from the read's reply until then. */
const SETTLED = `the computer's clock stepped before the read was approved: no offset to show`;

/** More than this between the two clocks over a round trip: `now` stepped. */
const STEPPED_MS = 10;

/** The computer's clock, read between two reads of the steady clock;
 * `steps`: how many steps were seen so far, each between two readings in a row
 * (or within one), so none goes unseen in a gap between round trips. */
interface Reading {
  at: number;
  lo: number;
  hi: number;
  steps: number;
}

const reading = (clock: Clock): Reading => {
  const last = clock.last;
  // A step until read: a reading that throws leaves the clocks unknown.
  if (last) clock.last = { ...last, steps: last.steps + 1 };
  const lo = clock.elapsed();
  const at = clock.now();
  const r = { at, lo, hi: clock.elapsed(), steps: last?.steps ?? 0 };
  if (r.hi < r.lo || (last ? span(last, r) : span(r, r)) < 0) r.steps++;
  clock.last = r;
  return r;
};

/** Steady ms from `a` to `b` (at most), or -1 unless the computer's clock
 * surely held within STEPPED_MS: a pause inside a reading counts as a step. */
function span(a: Reading, b: Reading): number {
  const wall = b.at - a.at;
  const least = b.lo - a.hi;
  const most = b.hi - a.lo;
  // Each reading on its own: its steady clock gone back (`elapsed` is `now`),
  // or a clock read that is no number, is a step.
  if (a.hi < a.lo || b.hi < b.lo) return -1;
  if (![a.at, a.lo, a.hi, b.at, b.lo, b.hi].every(Number.isFinite)) return -1;
  return least < 0 || wall - least > STEPPED_MS || most - wall > STEPPED_MS ? -1 : most;
}

/** Starts timing a round trip, from `startedAt` on the computer's clock.
 * `stop()` gives its end on that clock and its length in ms, or -1 when the
 * computer's clock stepped meanwhile: read the end there, not again. Both
 * ends can be given as readings already taken. */
function stopwatch(
  clock: Clock,
  from?: Reading
): { startedAt: number; stop: (end?: Reading) => Reading & { trip: number } } {
  const start = from ?? reading(clock);
  return {
    startedAt: start.at,
    stop: (end = reading(clock)) => ({ ...end, trip: span(start, end) }),
  };
}

export type CoupledClockOptions = CoupledReadOptions & ClockOptions;

export type CoupledSetOptions = CoupledClockOptions & {
  /** The serial number of the unit to set, from an earlier read: another unit
   * on the reader throws StationChangedError (wrote: false) before any write. */
  expectSerial?: number;
  /** Make the station beep once (SIGNAL, count 1) at the end of a set that
   * worked, in the same session: after the last read-back and unit check,
   * and only when every SET_TIME was confirmed, with no step of the
   * computer's clock while it went. Default false; anything but a boolean
   * throws a TypeError before anything is sent. */
  signal?: boolean;
  /** With `signal`, beep only when `abs(offsetMs) + uncertaintyMs` is at most
   * this, the limit that makes the time good: one decision for beep and time
   * status. Without it the beep does not judge the offset. Anything but a
   * finite number of ms, 0 or more, throws a RangeError, with `signal` or not. */
  signalWithinMs?: number;
};

/** An error's message; a value a transport rejected with may not even convert. */
const messageOf = (e: unknown): string => {
  try {
    return String(e instanceof Error ? e.message : e);
  } catch {
    return 'an error without a message';
  }
};

/**
 * SET_TIME was never confirmed, so whether the clock changed is unknown: a
 * station can apply a write and lose the reply. `readBack` is the station's
 * clock read afterwards, when that worked; `cause` is why the write failed.
 */
export class ClockWriteUnknownError extends Error {
  readonly readBack: StationTime | undefined;
  /** The unit as a coupled set read it first; none for a direct set. */
  readonly stationCode: number | undefined;
  readonly serialNumber: number | undefined;
  readonly mode: number | undefined;
  /** `readError`: why reading it back failed, for the message. */
  constructor(cause: unknown, readBack: StationTime | undefined, readError?: unknown, unit?: Unit) {
    super(
      `the station did not confirm SET_TIME, so its clock may or may not be set ` +
        `(${messageOf(cause)}); ` +
        (readBack
          ? `read back afterwards: ${(readBack.offsetMs / 1000).toFixed(3)} s from the computer`
          : `reading it back failed too${readError === undefined ? '' : ` (${messageOf(readError)})`}`),
      { cause }
    );
    this.name = 'ClockWriteUnknownError';
    this.readBack = readBack;
    this.stationCode = unit?.stationCode;
    this.serialNumber = unit?.serialNumber;
    this.mode = unit?.mode;
  }
}

/** A unit as a coupled call read it first. */
interface Unit {
  stationCode: number;
  serialNumber: number;
  mode: number;
}

/** SET_TIME was confirmed, so the clock is set, but reading it back failed:
 * there is no offset to show. `cause` is why the read-back failed; `before`
 * is the clock as read before the write, when it could be decoded. */
export class ClockReadBackError extends Error {
  readonly written = true;
  readonly before: StationTime | undefined;
  /** The unit as a coupled set read it first; none for a direct set. */
  readonly stationCode: number | undefined;
  readonly serialNumber: number | undefined;
  readonly mode: number | undefined;
  constructor(cause: unknown, before: StationTime | undefined, unit?: Unit) {
    super(
      `the station confirmed SET_TIME, but reading the clock back or checking the unit failed ` +
        `(${messageOf(cause)})`,
      { cause }
    );
    this.name = 'ClockReadBackError';
    this.before = before;
    this.stationCode = unit?.stationCode;
    this.serialNumber = unit?.serialNumber;
    this.mode = unit?.mode;
  }
}

/** A coupled get read the unit, but its clock gave no offset: a reply with
 * no time in it (a clock never set, month 0, or one that does not decode), or
 * a read the computer's clock stepped during, or after until it was approved.
 * `cause` says which. The unit is as read first, then checked: a failed check
 * throws its own error instead. */
export class ClockUnreadableError extends Error {
  readonly stationCode: number;
  readonly serialNumber: number;
  readonly mode: number;
  constructor(cause: unknown, unit: Unit) {
    super(`the clock of station ${unit.serialNumber} gave no offset: ${messageOf(cause)}`, {
      cause,
    });
    this.name = 'ClockUnreadableError';
    this.stationCode = unit.stationCode;
    this.serialNumber = unit.serialNumber;
    this.mode = unit.mode;
  }
}

/** The unit on the reader changed during a coupled call: the serial number
 * read last is not the one read first, or not the one expected
 * (expectSerial). With `wrote`, SET_TIME was sent and which unit got it, if
 * any, is unknown; without, nothing was written. */
export class StationChangedError extends Error {
  /** Read first, or expected (expectSerial). */
  readonly serialNumber: number;
  /** Found on the reader instead. */
  readonly found: number;
  /** SET_TIME was sent before the change was found. */
  readonly wrote: boolean;
  /** The station code of unit `serialNumber`, as read first; none when that
   * unit was only expected (expectSerial). */
  readonly stationCode: number | undefined;
  /** The station code of unit `found`, from the reply that named it. */
  readonly foundStationCode: number | undefined;
  constructor(
    serialNumber: number,
    found: number,
    wrote = true,
    stationCode?: number,
    foundStationCode?: number
  ) {
    super(
      `station ${found} is on the reader in place of station ${serialNumber} (serial numbers): ` +
        (wrote ? `which one got SET_TIME is unknown; check both` : `nothing was written`)
    );
    this.name = 'StationChangedError';
    this.serialNumber = serialNumber;
    this.found = found;
    this.wrote = wrote;
    this.stationCode = stationCode;
    this.foundStationCode = foundStationCode;
  }
}

// arr2date takes the century that puts the year at or before `asOf`; with
// 2099 a station clock set ahead reads 20yy, not 19yy.
const AS_OF_2099 = new Date(Date.UTC(2099, 11, 31));

const hex = (bytes: number[]): string =>
  bytes.map((b) => b.toString(16).padStart(2, '0')).join(' ');

/** A read slower than this is redone: its round trip cannot time the link. */
export const LONG_READ_MS = 250;
/** At most this much is added to the time sent for the link's delay. */
const MAX_AHEAD_MS = 75;
/** A read-back further off than this is corrected, once. Not less: a coupled
 * station's reply takes some 25 ms back, as measured through a BSM8. */
const CORRECT_ABOVE_MS = 30;

/** A reply to `command`, GET_TIME or SET_TIME: [cmd, 9, CN1, CN0, 7 time
 * bytes], no more. The command too: a station adapter other than the
 * multiplexer need not match replies by it. */
const isTimeReply = (frame: number[], command: number): boolean =>
  frame[0] === command && frame.length === 11 && frame[1] === 9;

/** The code number (CN1 CN0) a reply comes from. */
const codeOf = (frame: number[]): number => (frame[2]! << 8) | frame[3]!;

/** A reply from another code number than the station's. */
class OtherStationError extends Error {}

/** A reply to another command than the one sent. */
class OtherCommandError extends Error {}

/** Throws unless station `code` answered `command`: a station swapped on the
 * reader must not get the write, nor lend its clock to another's serial
 * number. Only the code number is compared: two units with one code pass. */
function assertStation(expected: number, code: number, command: string): void {
  if (code !== expected)
    throw new OtherStationError(
      `station ${code} answered ${command}, not station ${expected}: was it swapped?`
    );
}

/** A GET_TIME reply, with when it came and its round trip. */
interface Sample {
  frame: number[];
  receivedAt: number;
  /** From the first attempt (a late reply to it can be taken for a retry's:
   * replies match on the command only); -1 when the computer's clock stepped. */
  trip: number;
  retried: boolean;
  /** Whether the computer's clock has held since the reply, and since the
   * request, until now or `reading`: a pause between the two clock reads at
   * the reply hides no step. */
  held: (reading?: Reading) => boolean;
  /** The reading that timed the reply. */
  reply: Reading;
}

const trip = (s: Sample): number => s.trip;

async function sample(send: CoupledSend, clock: Clock, once = false): Promise<Sample> {
  let watch: ReturnType<typeof stopwatch> | undefined;
  let attempts = 0;
  const [frame = []] = await send(
    () => {
      attempts++;
      watch ??= stopwatch(clock);
      return { command: proto.cmd.GET_TIME, parameters: [] };
    },
    false,
    once
  );
  const request = watch ?? stopwatch(clock);
  const stopped = request.stop();
  // Goes on from the very readings that timed the reply: no gap.
  const since = stopwatch(clock, stopped);
  const held = (end?: Reading) => {
    const fromReply = since.stop(end);
    return fromReply.trip >= 0 && request.stop(fromReply).trip >= 0;
  };
  return {
    frame,
    receivedAt: stopped.at,
    trip: stopped.trip,
    retried: attempts > 1,
    held,
    reply: stopped,
  };
}

/** A sample over LONG_READ_MS (a late reply, a retry) is redone up to 3
 * times and the quickest kept. Not after a retried one: the retry's own reply
 * may still come, and be taken for the redo's. A redo that fails keeps what
 * there is, unless `strict`: then each read is sent once, and a failure or
 * a reply without the time bytes throws, for a write must not follow a break
 * in contact (another unit may be on the reader by then). */
async function quickSample(
  send: CoupledSend,
  clock: Clock,
  code?: number,
  strict = false
): Promise<Sample> {
  let best = await sample(send, clock, strict);
  // Every reply, not only the quickest kept, must come from one station.
  // The first reply long enough to carry CN1 CN0, valid or not, names the station.
  let station = code;
  const check = (s: Sample) => {
    // Any reply of another command, kept or not: a station adapter other than
    // the multiplexer need not match replies by it.
    if (s.frame.length > 0 && s.frame[0] !== proto.cmd.GET_TIME)
      throw new OtherCommandError(`a reply of another command to GET_TIME: ${hex(s.frame)}`);
    if (s.frame.length >= 4) {
      station ??= codeOf(s.frame);
      assertStation(station, codeOf(s.frame), 'GET_TIME');
    }
    if (strict && !isTimeReply(s.frame, proto.cmd.GET_TIME))
      throw new Error(`station sent no valid time: ${hex(s.frame)}`);
  };
  check(best);
  let last = best;
  for (let i = 0; i < 3 && !last.retried && trip(best) > LONG_READ_MS; i++) {
    const next = strict
      ? await sample(send, clock, true)
      : await sample(send, clock).catch(() => undefined);
    if (!next) break;
    check(next);
    last = next;
    // A redo the computer's clock stepped during times nothing: it is not kept.
    if (trip(next) >= 0 && trip(next) < trip(best)) best = next;
  }
  return best;
}

/** The 7 time bytes for instant `ms` at UTC + `offsetMin` (date2arr's layout). */
function toStation(ms: number, offsetMin: number): number[] {
  const d = new Date(ms + offsetMin * 60_000);
  const hours = d.getUTCHours();
  const secs = (hours % 12) * 3600 + d.getUTCMinutes() * 60 + d.getUTCSeconds();
  return [
    d.getUTCFullYear() % 100,
    d.getUTCMonth() + 1,
    d.getUTCDate(),
    (d.getUTCDay() << 1) + Math.floor(hours / 12),
    secs >> 8,
    secs & 0xff,
    Math.floor((d.getUTCMilliseconds() * 256) / 1000),
  ];
}

/** The instant 7 time bytes name at UTC + `offsetMin`; undefined for an
 * impossible date, as arr2date. The seconds are checked by the caller. */
function fromStation(bytes: number[], offsetMin: number): Date | undefined {
  const [yy = 0, month = 0, day = 0, dayByte = 0, hi = 0, lo = 0, sub = 0] = bytes;
  const ms = (sub * 1000) / 256;
  const d = new Date(
    Date.UTC(2000 + yy, month - 1, day, (dayByte & 1) * 12, 0, (hi << 8) | lo, ms)
  );
  // Date.UTC rolls an impossible date over (31 April: 1 May).
  if (yy > 99 || d.getUTCMonth() !== month - 1 || d.getUTCDate() !== day) return undefined;
  return new Date(d.getTime() - offsetMin * 60_000);
}

function decode({ frame, receivedAt, trip }: Sample, offsetMin: number | undefined): StationTime {
  // Not a measurement: the offset is not good to ± the round trip.
  if (trip < 0) throw new Error(`the computer's clock stepped during the read: no offset to show`);
  const bytes = isTimeReply(frame, proto.cmd.GET_TIME) ? frame.slice(4) : [];
  // arr2date does not check the seconds against the half day.
  const halfDayOk = bytes.length === 7 && ((bytes[4]! << 8) | bytes[5]!) < SI_TIME_CUTOFF;
  let time = !halfDayOk
    ? undefined
    : offsetMin === undefined
      ? arr2date(bytes, AS_OF_2099)
      : fromStation(bytes, offsetMin);
  if (!time) throw new Error(`station sent no valid time: ${hex(frame)}`);
  // In the hour repeated when summer time ends, the local time names two
  // instants (arr2date gives the first): take the one nearer the computer's.
  const later = new Date(time.getTime() + 3_600_000);
  if (
    offsetMin === undefined &&
    later.getHours() === time.getHours() &&
    Math.abs(later.getTime() - receivedAt) < Math.abs(time.getTime() - receivedAt)
  )
    time = later;
  return {
    time,
    weekday: (bytes[3]! >> 1) & 0x07,
    stationCode: codeOf(frame),
    offsetMs: time.getTime() - receivedAt,
    uncertaintyMs: trip,
  };
}

/** The serial number in a GET_SYS_VAL reply from address 0 ([cmd, len, CN1,
 * CN0, address, bytes…]); undefined when the reply has none. */
function serialOf(frame: number[]): number | undefined {
  const sn = 5 + STATION_CONFIG_OFFSETS.SERIAL_NUMBER.offset;
  if (frame[4] !== 0x00 || frame.length < sn + 4) return undefined;
  return (
    ((frame[sn]! << 24) | (frame[sn + 1]! << 16) | (frame[sn + 2]! << 8) | frame[sn + 3]!) >>> 0
  );
}

/** Code, serial number and mode, from the first 128 bytes of the station's
 * memory. The reply: CN1 CN0, the address, then the bytes. First in a coupled
 * session, so a station that never answers is reported asleep. */
export async function readInfo(
  send: CoupledSend
): Promise<{ code: number; serialNumber: number; mode: number }> {
  const [frame = []] = await send(
    { command: proto.cmd.GET_SYS_VAL, parameters: [0x00, 0x80] },
    true
  );
  if (frame[0] !== proto.cmd.GET_SYS_VAL || frame.length !== 5 + 0x80 || frame[4] !== 0x00)
    throw new Error(`GET_SYS_VAL reply is not 128 bytes from address 0: ${hex(frame)}`);
  const mode = frame[5 + STATION_CONFIG_OFFSETS.MODE]!;
  return { code: codeOf(frame), serialNumber: serialOf(frame)!, mode };
}

/** Throws unless unit `serialNumber`, station `code`, is still on the reader:
 * the serial number (4 bytes from address 0), sent once. Not the 128 bytes
 * readInfo asks for, so a late reply to it cannot pass for this one's; and
 * once, so neither can a late reply to a first try. Another serial number or
 * code throws even from a reply too short to use. `wrote`: as in
 * StationChangedError. */
export async function checkUnit(
  send: CoupledSend,
  { code, serialNumber }: { code: number; serialNumber: number },
  wrote: boolean
): Promise<void> {
  const [frame = []] = await send(
    { command: proto.cmd.GET_SYS_VAL, parameters: [0x00, 0x04] },
    false,
    true
  );
  // Another command's reply first: its bytes are no serial number.
  if (frame.length > 0 && frame[0] !== proto.cmd.GET_SYS_VAL)
    throw new OtherCommandError(`a reply of another command to GET_SYS_VAL: ${hex(frame)}`);
  const found = serialOf(frame);
  if (found !== undefined && found !== serialNumber)
    throw new StationChangedError(serialNumber, found, wrote, code, codeOf(frame));
  if (frame.length >= 4) assertStation(code, codeOf(frame), 'GET_SYS_VAL');
  if (
    frame[0] !== proto.cmd.GET_SYS_VAL ||
    frame[1] !== 3 + 4 ||
    frame.length !== 5 + 4 ||
    found === undefined
  )
    throw new Error(`GET_SYS_VAL reply is not 4 bytes from address 0: ${hex(frame)}`);
}

/** SIGNAL (see stationSignal.ts), once, and its reply [F9, 03, CN1, CN0,
 * count], from station `code` when given. Not retried: each attempt the
 * station gets beeps. */
export async function beep(send: CoupledSend, count: number, code?: number): Promise<void> {
  const [reply = []] = await send(
    { command: proto.cmd.SIGNAL, parameters: [count] },
    false,
    true
  ).catch((e: unknown) => {
    throw new Error(`no reply to SIGNAL, though the station may have beeped`, { cause: e });
  });
  if (reply[0] !== proto.cmd.SIGNAL || reply.length !== 5 || reply[1] !== 3 || reply[4] !== count)
    throw new Error(
      `the SIGNAL reply does not carry the count ${count}, though the station may have ` +
        `beeped: ${hex(reply)}`
    );
  // A station put on the reader after the clock read: its beep is not this one's.
  if (code !== undefined && codeOf(reply) !== code)
    throw new Error(
      `station ${codeOf(reply)} answered SIGNAL, not station ${code}: was it swapped?`
    );
}

/** The clock, from the quickest of up to 4 reads (see quickSample); `held`
 * says whether the computer's clock has held since that read's reply. */
const readQuick = async (send: CoupledSend, clock: Clock, code?: number) => {
  const s = await quickSample(send, clock, code);
  return { t: decode(s, clock.offsetMin), held: s.held, reply: s.reply };
};

/** A time the station cannot hold, found before it was sent. */
class NotSentError extends RangeError {}

/** Throws NotSentError unless the station can hold instant `ms`: it keeps a
 * two-digit year, read as 20yy. */
function assertHolds(ms: number, offsetMin: number | undefined): void {
  const year =
    offsetMin === undefined
      ? new Date(ms).getFullYear()
      : new Date(ms + offsetMin * 60_000).getUTCFullYear();
  if (!(year >= 2000 && year <= 2099))
    throw new NotSentError(
      `a station clock holds 2000-2099, not ${year} (${new Date(ms).toString()})`
    );
}

/** `date` minus the computer's clock; throws before anything is sent when the
 * station cannot hold the date. */
function leadOf(date: Date, { now, offsetMin }: Clock): number {
  assertHolds(date.getTime(), offsetMin);
  return date.getTime() - now();
}

/** SET_TIME of the computer's clock plus `lead`, to station `code`, once:
 * a retry could reach a unit put on the reader meanwhile. Returns the round
 * trip; throws when that station did not confirm it, NotSentError before
 * sending a time the station cannot hold, and an Error before sending when
 * the computer's clock stepped since `since`. */
async function writeOnce(
  send: CoupledSend,
  lead: number,
  clock: Clock,
  code: number,
  from?: Reading,
  since?: Reading
): Promise<number> {
  const { offsetMin } = clock;
  const start = from ?? reading(clock);
  // Sent only if the computer's clock held since `since`, its own reading included.
  if (since !== undefined && span(since, start) < 0)
    throw new Error(`the computer's clock stepped before SET_TIME: not sent`);
  const watch = stopwatch(clock, start);
  const sentAt = watch.startedAt;
  assertHolds(sentAt + lead, offsetMin);
  const parameters =
    offsetMin === undefined
      ? date2arr(new Date(sentAt + lead))
      : toStation(sentAt + lead, offsetMin);
  const [reply = []] = await send({ command: proto.cmd.SET_TIME, parameters }, false, true);
  // The code first: a reply of any length from another unit means it took the write.
  if (reply.length >= 4) assertStation(code, codeOf(reply), 'SET_TIME');
  if (!isTimeReply(reply, proto.cmd.SET_TIME))
    throw new Error(`no 9-byte SET_TIME reply: ${hex(reply)}`);
  return watch.stop().trip;
}

/** Read the clock, SET_TIME, then read it back, all from station `code` (by
 * default the one that answers the first read); `sameUnit(wrote)` checks the
 * unit (StationChangedError for another serial number, an error for another
 * code) right before the first write, and after each read-back, failed or
 * not, before a correction is written and before the result is returned.
 * Anything thrown before the first write means nothing was written;
 * `sure` says every SET_TIME sent was confirmed, with no step of the computer's
 * clock from its start until its read-back was approved. `lead` is the time to set
 * minus the computer's clock, taken at the public call, so neither the mode
 * switch nor a retry makes the time stale. The first read checks the station
 * before anything is written, and times the link (the time in it need not be
 * valid): the time is sent ahead by half its round trip, the one-way delay if
 * both ways take as long, at most MAX_AHEAD_MS, and not at all when no read
 * was quick. A read-back more than CORRECT_ABOVE_MS off is corrected once,
 * when the write and the read were quick and their round trips can explain
 * the error (a station applying the time late, as the BSM8 seemed to on
 * hardware). */
async function writeTime(
  send: CoupledSend,
  lead: number,
  clock: Clock,
  code?: number,
  sameUnit: (wrote: boolean) => Promise<void> = () => Promise.resolve(),
  unit?: Unit
): Promise<{ time: SetStationTimeResult; sure: boolean }> {
  // Contact and timing only: a clock never set (month 0) is no reason not to
  // set it. Strict: any failure stops the set, with nothing written.
  const first = await quickSample(send, clock, code, true);
  if (!isTimeReply(first.frame, proto.cmd.GET_TIME))
    throw new Error(`station sent no valid time: ${hex(first.frame)}`);
  const station = codeOf(first.frame);
  let before: StationTime | undefined;
  try {
    before = decode(first, clock.offsetMin);
  } catch {
    // A clock that cannot be decoded, such as one never set, or a read the
    // computer's clock stepped back during: no `before`.
  }
  const withBefore = (t: StationTime): SetStationTimeResult => (before ? { ...t, before } : t);
  const roundTrip = trip(first);
  // Never behind: a computer clock that stepped makes the round trip -1.
  const ahead = roundTrip > LONG_READ_MS ? 0 : Math.max(0, Math.min(roundTrip / 2, MAX_AHEAD_MS));
  // The unit is checked even when the read fails: another one may have taken
  // the write. A unit found changed wins, then a reply from another code, then
  // the read's own error.
  const rank = (e: unknown) =>
    e instanceof StationChangedError ? 2 : e instanceof OtherStationError ? 1 : 0;
  // `steady`: the computer's clock held from `since` until the read was
  // approved, on the one reading that approves it: over the whole, up to the
  // kept reply, and between any two readings in a row.
  const verifiedRead = async (since?: Reading) => {
    const read = await readQuick(send, clock, station).catch((error: unknown) => ({ error }));
    const failed = await sameUnit(true).then(
      (): unknown[] => [],
      (e: unknown) => [e]
    );
    if ('t' in read && failed.length === 0) {
      const end = reading(clock);
      if (read.held(end)) {
        // No step seen from `since` on, in any gap, nor over the whole.
        const steady =
          since === undefined ||
          (end.steps === since.steps && span(since, read.reply) >= 0 && span(since, end) >= 0);
        return { t: read.t, steady, end };
      }
      failed.push(new Error(SETTLED));
    }
    if ('error' in read) failed.unshift(read.error);
    throw failed.sort((a, b) => rank(b) - rank(a))[0];
  };
  // After a confirmed write, a failed read-back must not read as nothing written.
  const readBack = (since?: Reading) =>
    verifiedRead(since).catch((e: unknown) => {
      throw e instanceof StationChangedError ? e : new ClockReadBackError(e, before, unit);
    });
  // A write not confirmed: the station may have set its clock and lost the reply.
  const unknown = async (writeError: unknown): Promise<never> => {
    let readError: unknown;
    const back = await verifiedRead().then(
      (r) => r.t,
      (e: unknown) => {
        if (e instanceof StationChangedError) throw e;
        readError = e;
        return undefined;
      }
    );
    throw new ClockWriteUnknownError(writeError, back, readError, unit);
  };
  // Last before the write: the memory read may have taken a late reply, and
  // a unit can change while the clock is read.
  await sameUnit(false);
  // One reading ends the first read's check and times the write: stepped
  // since the first read, `before` is against another clock.
  const start = reading(clock);
  if (!first.held(start)) before = undefined;
  const writeTrip = await writeOnce(send, lead + ahead, clock, station, start).catch(
    (e: unknown) => {
      if (e instanceof NotSentError) throw e;
      return unknown(e);
    }
  );
  // Not steady from the write on: a step would pass for the write's error.
  const { t: back, steady, end } = await readBack(start);
  const error = back.offsetMs - lead;
  // shortcut: against the reply's arrival, the error includes the reply's way
  // back, so a correction leaves the station that much ahead; fine while that
  // way stays under CORRECT_ABOVE_MS (measured coupled: some 25 ms). A USB capture
  // would show it for the direct station.
  if (
    Math.abs(error) <= CORRECT_ABOVE_MS ||
    writeTrip < 0 ||
    !steady ||
    writeTrip > LONG_READ_MS ||
    back.uncertaintyMs > LONG_READ_MS ||
    Math.abs(error) > writeTrip + back.uncertaintyMs
  )
    return { time: withBefore(back), sure: writeTrip >= 0 && steady };
  // The first write was confirmed, so a correction not confirmed (or not sent:
  // past 2099, or a step since the read-back) leaves the clock set, and the
  // read-back says how well; one another unit confirmed does not.
  const fixTrip = await writeOnce(send, lead + ahead - error, clock, station, undefined, end).catch(
    (e: unknown) => {
      if (e instanceof OtherStationError) return unknown(e);
      // Not sent past 2099 is no write left unsure; not sent for a step is.
      return e instanceof NotSentError ? 0 : -1;
    }
  );
  // Steady from the first read-back's approval: the correction's whole window.
  const final = await readBack(end);
  return { time: withBefore(final.t), sure: fixTrip >= 0 && final.steady };
}

/** Read the clock of the station in the USB port. */
export async function getStationTime(
  station: ISiStation,
  options: ClockOptions = {}
): Promise<StationTime> {
  const clock = clockOf(options);
  return oneAtATime(station, async () => {
    const { t, held } = await readQuick(await direct(station), clock);
    if (!held()) throw new Error(SETTLED);
    return t;
  });
}

/** Set the clock of the station in the USB port to `date` (normally
 * `new Date()`), read it back and return its offset from this computer, with
 * the clock as read before (`before`). Reads the clock first to time the
 * link: the time is sent ahead by the one-way delay. A write never confirmed
 * throws ClockWriteUnknownError. */
export async function setStationTime(
  station: ISiStation,
  date: Date,
  options: ClockOptions = {}
): Promise<SetStationTimeResult> {
  const clock = clockOf(options);
  const lead = leadOf(date, clock);
  return oneAtATime(
    station,
    async () => (await writeTime(await direct(station), lead, clock)).time
  );
}

/** Read the clock, serial number and mode of a station coupled on top of the
 * one in the USB port (remote mode, §2.5 retries, direct mode again
 * afterwards). Throws CoupledStationAsleepError when the coupled station
 * never answers. Reads the serial number again after the clock: another unit
 * throws StationChangedError. */
export async function getCoupledStationTime(
  station: ISiStation,
  options: CoupledClockOptions = {}
): Promise<CoupledStationTime> {
  const clock = clockOf(options);
  return withCoupledStation(station, options, async (send) => {
    const { code, ...info } = await readInfo(send);
    let s: Sample | undefined;
    let t: StationTime | undefined;
    let error: unknown = new Error(SETTLED);
    try {
      s = await quickSample(send, clock, code);
      t = decode(s, clock.offsetMin);
    } catch (e) {
      // A reply of another command gave no time, as one that does not decode.
      if (s === undefined && !(e instanceof OtherCommandError)) throw e;
      error = e;
    }
    // Checked also when the clock gave nothing: the error names the unit.
    await checkUnit(send, { code, serialNumber: info.serialNumber }, false);
    if (t !== undefined && s?.held()) return { ...t, ...info };
    throw new ClockUnreadableError(error, { stationCode: code, ...info });
  });
}

/** Set the clock of a coupled station to `date`, read it back and return its
 * offset from this computer. Reads serial number, mode and clock first, so an
 * asleep station (CoupledStationAsleepError) gets no write; a write never
 * confirmed after that throws ClockWriteUnknownError. Reads serial number and
 * code again after each read-back: another serial number throws
 * StationChangedError, another code fails the call. With `signal`, then
 * makes the station beep once (see CoupledSetResult.beep). Like
 * getCoupledStationTime otherwise. */
export async function setCoupledStationTime(
  station: ISiStation,
  date: Date,
  options: CoupledSetOptions = {}
): Promise<CoupledSetResult> {
  const clock = clockOf(options);
  const lead = leadOf(date, clock);
  const { expectSerial, signal = false, signalWithinMs } = options;
  if (typeof signal !== 'boolean') throw new TypeError('signal is true or false');
  if (signalWithinMs !== undefined && !(Number.isFinite(signalWithinMs) && signalWithinMs >= 0))
    throw new RangeError('signalWithinMs is a limit: a finite number of ms, 0 or more');
  return withCoupledStation(station, options, async (send) => {
    const { code, ...info } = await readInfo(send);
    if (expectSerial !== undefined && info.serialNumber !== expectSerial)
      throw new StationChangedError(expectSerial, info.serialNumber, false, undefined, code);
    const sameUnit = (wrote: boolean) =>
      checkUnit(send, { code, serialNumber: info.serialNumber }, wrote);
    const unit = { stationCode: code, ...info };
    const { time, sure } = await writeTime(send, lead, clock, code, sameUnit, unit);
    const result = { ...time, ...info };
    if (!signal) return result;
    const good =
      signalWithinMs === undefined ||
      Math.abs(time.offsetMs) + time.uncertaintyMs <= signalWithinMs;
    if (!sure || !good) return { ...result, beep: 'withheld' as const };
    // Once, and whatever comes of it the clock stands: no retry, no write.
    return {
      ...result,
      beep: await beep(send, 1, code).then(
        () => 'confirmed' as const,
        () => 'unconfirmed' as const
      ),
    };
  });
}
