// Authored for lool. Not ported from upstream.
//
// BSF8 check-unit backup memory readout protocol.
//
// Implements readBackupMemory: reads the check-unit's backup memory by
// issuing GET_SYS_VAL to get the memory pointer, then looping GET_BACKUP
// in 128-byte blocks until the pointer is consumed.
//
// Source: pcprog5.pdf §3 + BSx7_8_readbackup.txt (backup record layout).
// Re-authored against the public spec — not ported from any prior code.
//
// STRIDE DoS threat (loop cap): MAX_ITERATIONS = 512 caps the
// loop to prevent an infinite loop on a malformed memory pointer from the
// hardware.

import { proto } from '../constants.ts';
import { arr2cardNumber } from '../siProtocol.ts';
import type { ISiStation } from './ISiStation.ts';

// ---------------------------------------------------------------------------
// Constants
// ---------------------------------------------------------------------------

/** Size of each GET_BACKUP response block in bytes. */
export const BLOCK_SIZE = 128;

/** Hard cap on GET_BACKUP iterations (DoS mitigation).
 * BSF8 has max 32 KB backup memory → 256 blocks; we cap at 2× for safety. */
export const MAX_ITERATIONS = 512;

// Backup memory address range (pcprog §3.1, BSx7/8). The lowest usable backup
// address is 0x100; the GET_SYS_VAL backup-pointer is the ABSOLUTE next-free
// address, so the data spans [0x100, pointer).
const BACKUP_BASE_ADDRESS = 0x100;

// GET_SYS_VAL backup-pointer request: address 0x1C, length 0x07 (pcprog §3.1).
// The 7 data bytes that come back are `EP3 EP2 xx xx xx EP1 EP0`; the pointer is
// the big-endian uint32 EP3 EP2 EP1 EP0.
const BACKUP_POINTER_ADDR = 0x1c;
const BACKUP_POINTER_LEN = 0x07;

// Response FRAME header lengths. station.sendMessage() returns frames shaped
// `[cmd, len, ...payload]` (the multiplexer strips STX/CRC/ETX). For both
// GET_SYS_VAL and GET_BACKUP the payload begins with a station/address header
// that must be skipped before the real data:
//   GET_SYS_VAL pointer reply payload: CN1 CN0 ADDR + 7 data bytes   → skip 3
//   GET_BACKUP  reply payload:         CN1 CN0 ADR2 ADR1 ADR0 + data → skip 5
const SYSVAL_PAYLOAD_HEADER = 3; // CN1, CN0, ADDR-echo
const BACKUP_PAYLOAD_HEADER = 5; // CN1, CN0, ADR2, ADR1, ADR0
const FRAME_HEADER = 2; // cmd, len
const HALF_DAY_SECONDS = 43200;

// Per-record layout within the backup data (8-byte records, extended protocol
// flag set, firmware 5.55+; SPORTident PC Programmer's Guide 5, backup memory
// data format; card layout hardware-verified 2026-06-01 — see
// __fixtures__/coupled-backup-golden.md):
//   bytes 0..2 : SI2 SI1 SI0, card number (decoded via arr2cardNumber)
//   bytes 3..4 : DATE1 DATE0
//                DATE1 bits 7-2: year 0-63 (2000+); bits 1-0: month bits 3-2
//                DATE0 bits 7-6: month bits 1-0; bits 5-1: day 1-31;
//                      bit 0: 1 = pm half day
//   bytes 5..6 : TH TL, seconds in the 12-hour half day (0..43199)
//   byte 7     : MS, 1/256 s
// With the extended-protocol flag off the record is 6 bytes in another order;
// that format is not supported here.

// ---------------------------------------------------------------------------
// Types
// ---------------------------------------------------------------------------

/** A single record read from the check-unit's backup memory. */
export interface BackupRecord {
  /** SI card number (non-zero; zero-card records are skipped). Decoded with the
   * canonical arr2cardNumber so it matches the live card-read path. */
  cardNumber: number;
  /** Raw TH TL MS (bytes 5..7 of the record) as a big-endian integer, i.e.
   * `secondsInHalfDay * 256 + subSecond`. It is a 12-hour clock: it is NOT
   * monotonic and must not be used for ordering across noon or days (it jumps
   * back at 12:00). Order by `dateTime` or by date plus `secondsSinceMidnight`. */
  rawTime: number;
  /** Year (2000-2063), or null when the record's date is not a real date. */
  year: number | null;
  /** Month 1-12, or null when the date is invalid. */
  month: number | null;
  /** Day of month, or null when the date is invalid. */
  day: number | null;
  /** Which half of the day `secondsInHalfDay` counts in. */
  halfDay: 'am' | 'pm';
  /** TH TL: seconds since the last midnight or noon, 0..43199 (larger values
   * are out of range and make `dateTime` null). */
  secondsInHalfDay: number;
  /** MS: 1/256 s, 0..255. */
  subSecond: number;
  /** Seconds since midnight (`secondsInHalfDay` + 43200 if pm), or null when
   * the date or time is invalid. */
  secondsSinceMidnight: number | null;
  /** Local date and time as `YYYY-MM-DDTHH:MM:SS.mmm`, no time zone; sorts
   * lexicographically in time order. Null when the date or time is invalid.
   * Milliseconds are floor(subSecond * 1000 / 256). */
  dateTime: string | null;
}

// ---------------------------------------------------------------------------
// Frame parsers (hardware-verified — readBackupHardware.test.ts)
// ---------------------------------------------------------------------------

/**
 * Parse a GET_SYS_VAL backup-pointer response FRAME into the absolute next-free
 * backup address. Frame shape: `[cmd, len, CN1, CN0, ADDR, EP3, EP2, xx, xx,
 * xx, EP1, EP0]`. The pointer is big-endian `EP3 EP2 EP1 EP0`.
 */
export function parseBackupPointerFrame(frame: number[]): number {
  // payload = frame after [cmd, len]; data = payload after [CN1, CN0, ADDR].
  const data = frame.slice(FRAME_HEADER + SYSVAL_PAYLOAD_HEADER);
  if (data.length < 7) return 0;
  const ep3 = data[0] ?? 0;
  const ep2 = data[1] ?? 0;
  const ep1 = data[5] ?? 0;
  const ep0 = data[6] ?? 0;
  return ((ep3 << 24) | (ep2 << 16) | (ep1 << 8) | ep0) >>> 0;
}

/**
 * Parse a GET_BACKUP response FRAME into BackupRecord[]. Frame shape:
 * `[cmd, len, CN1, CN0, ADR2, ADR1, ADR0, ...data]`. The data is a run of
 * 8-byte records (see parseBackupBlock for the layout). Zero-card records (empty slots) are skipped; a trailing
 * partial record is ignored.
 */
export function parseBackupDataFrame(frame: number[]): BackupRecord[] {
  const data = frame.slice(FRAME_HEADER + BACKUP_PAYLOAD_HEADER);
  return parseBackupBlock(new Uint8Array(data), proto.REC_LEN);
}

// ---------------------------------------------------------------------------
// Pure parsing helpers (exported for unit tests)
// ---------------------------------------------------------------------------

/**
 * Parse the DATA portion of a GET_BACKUP block into BackupRecord[]. `block` is
 * the record bytes only (header already stripped by parseBackupDataFrame).
 *
 * Layout (SPORTident PC Programmer's Guide 5, backup memory data format;
 * card bytes hardware-verified 2026-06-01, BSF8 check unit — see
 * __fixtures__/coupled-backup-golden.md):
 *   bytes 0..2 : SI card number (3-byte field). Decoded with arr2cardNumber
 *     (LSB-first) so legacy SI5 numbers match the live card-read path — plain
 *     big-endian is WRONG for cards whose high byte ≤ 4 (e.g. 0x01413a is
 *     16698, not 82234).
 *   bytes 3..4 : DATE1 DATE0 (year, month, day, am/pm), see the layout above.
 *   bytes 5..7 : TH TL MS, 12-hour clock; kept as `rawTime` and decoded.
 * An impossible date (month 0 or > 12, day 0, Feb 30...) does not throw: the
 * date fields and `dateTime` are null.
 * Records with cardNumber 0 are empty slots and are skipped. A trailing partial
 * record (fewer than recLen bytes) is ignored.
 *
 * @param block  Record bytes from the GET_BACKUP response (no header).
 * @param recLen Bytes per record (proto.REC_LEN = 8).
 */
export function parseBackupBlock(block: Uint8Array, recLen: number): BackupRecord[] {
  const records: BackupRecord[] = [];
  const count = Math.floor(block.length / recLen);
  for (let i = 0; i < count; i++) {
    const offset = i * recLen;
    if (offset + recLen > block.length) break;

    // Card number: 3-byte field at bytes 0..2, big-endian on the wire. The
    // canonical arr2cardNumber takes LSB-first, so reverse the three bytes.
    const b0 = block[offset]!;
    const b1 = block[offset + 1]!;
    const b2 = block[offset + 2]!;
    if (b0 === 0 && b1 === 0 && b2 === 0) continue; // empty slot
    const cardNumber = arr2cardNumber([b2, b1, b0]) ?? 0;
    if (cardNumber === 0) continue;

    const date1 = block[offset + 3]!;
    const date0 = block[offset + 4]!;
    const secondsInHalfDay = (block[offset + 5]! << 8) | block[offset + 6]!;
    const subSecond = block[offset + 7]!;
    const rawTime = ((secondsInHalfDay << 8) | subSecond) >>> 0;
    const halfDay = date0 & 1 ? 'pm' : 'am';
    const y = 2000 + (date1 >> 2);
    const m = ((date1 & 3) << 2) | (date0 >> 6);
    const d = (date0 >> 1) & 0x1f;

    // Reject impossible dates by round-tripping through Date (UTC, no zone use).
    const probe = new Date(Date.UTC(y, m - 1, d));
    const dateOk =
      m >= 1 &&
      probe.getUTCFullYear() === y &&
      probe.getUTCMonth() === m - 1 &&
      probe.getUTCDate() === d;
    const timeOk = secondsInHalfDay < HALF_DAY_SECONDS;
    const secondsSinceMidnight =
      dateOk && timeOk ? secondsInHalfDay + (halfDay === 'pm' ? HALF_DAY_SECONDS : 0) : null;
    let dateTime: string | null = null;
    if (secondsSinceMidnight !== null) {
      const t = (n: number, w = 2) => String(n).padStart(w, '0');
      dateTime =
        `${t(y, 4)}-${t(m)}-${t(d)}T${t(Math.floor(secondsSinceMidnight / 3600))}:` +
        `${t(Math.floor(secondsSinceMidnight / 60) % 60)}:${t(secondsSinceMidnight % 60)}.` +
        t(Math.floor((subSecond * 1000) / 256), 3);
    }

    records.push({
      cardNumber,
      rawTime,
      year: dateOk ? y : null,
      month: dateOk ? m : null,
      day: dateOk ? d : null,
      halfDay,
      secondsInHalfDay,
      subSecond,
      secondsSinceMidnight,
      dateTime,
    });
  }
  return records;
}

/**
 * Records of the GET_BACKUP reply for the block at `address`, decoded only from
 * the bytes before `pointer`: the rest of the last block is old data, not part
 * of the backup. The reply itself is left as it is.
 */
function recordsBeforePointer(frame: number[], address: number, pointer: number): BackupRecord[] {
  return parseBackupDataFrame(
    frame.slice(0, FRAME_HEADER + BACKUP_PAYLOAD_HEADER + pointer - address)
  );
}

// ---------------------------------------------------------------------------
// Main readout function
// ---------------------------------------------------------------------------

/**
 * Read all backup records from the check-unit's backup memory.
 *
 * Protocol (pcprog §3.1, hardware-verified):
 *   1. GET_SYS_VAL[0x1C, 0x07] → the absolute next-free backup address.
 *   2. Walk GET_BACKUP from BACKUP_BASE_ADDRESS (0x100) up to that pointer in
 *      BLOCK_SIZE (128-byte) reads, parsing 8-byte records out of each; the
 *      last block only up to the pointer, as the bytes after it are old data.
 *   3. Cap at MAX_ITERATIONS reads (DoS mitigation); set overflow if
 *      the cap is hit.
 *
 * @param station  Any ISiStation (SiMainStation or test double).
 * @returns Object with parsed records and flags.
 */
export async function readBackupMemory(station: ISiStation): Promise<{
  records: BackupRecord[];
  overflow: boolean;
}> {
  // station.sendMessage() returns each response as the full frame
  // `[cmd, len, ...payload]` (the multiplexer reconstructs it that way; see
  // BaseSiStation.readInfo which relies on the same shape). The frame parsers
  // below consume that directly.

  // Step 1: read the backup pointer (absolute next-free address).
  const ptrResponses = await station.sendMessage(
    { command: proto.cmd.GET_SYS_VAL, parameters: [BACKUP_POINTER_ADDR, BACKUP_POINTER_LEN] },
    1
  );
  const pointer = parseBackupPointerFrame(ptrResponses[0] ?? []);

  if (pointer <= BACKUP_BASE_ADDRESS) {
    // Empty backup memory (next-free address is at or below the base).
    return { records: [], overflow: false };
  }

  // Step 2: walk [BASE, pointer) in BLOCK_SIZE reads.
  const totalBytes = pointer - BACKUP_BASE_ADDRESS;
  const blocksNeeded = Math.ceil(totalBytes / BLOCK_SIZE);
  const loopCapped = blocksNeeded > MAX_ITERATIONS;
  const blockCount = loopCapped ? MAX_ITERATIONS : blocksNeeded;

  const allRecords: BackupRecord[] = [];
  for (let i = 0; i < blockCount; i++) {
    const address = BACKUP_BASE_ADDRESS + i * BLOCK_SIZE;
    const addrHi = (address >>> 16) & 0xff;
    const addrMid = (address >>> 8) & 0xff;
    const addrLo = address & 0xff;
    const backupResponses = await station.sendMessage(
      { command: proto.cmd.GET_BACKUP, parameters: [addrHi, addrMid, addrLo, BLOCK_SIZE] },
      1
    );
    allRecords.push(...recordsBeforePointer(backupResponses[0] ?? [], address, pointer));
  }

  return { records: allRecords, overflow: loopCapped };
}

// ---------------------------------------------------------------------------
// Coupled (inductive) backup readout
// ---------------------------------------------------------------------------

/**
 * Thrown when the FIRST forwarded command (the backup-pointer read) never gets
 * a reply through the inductive link. The overwhelmingly common cause is a
 * SLEEPING check unit: SI stations run on battery and sleep, and §2.5 requires
 * the slaved station to be in active mode for coupling to sync. The master
 * cannot wake it through the coil — the operator must dip a card into the check
 * unit to wake it, then retry. The route maps this to a friendly 503 so the UI
 * can prompt the operator instead of showing a raw timeout.
 */
export class CoupledStationAsleepError extends Error {
  constructor(command: number, attempts: number) {
    super(
      `coupled read: the check unit did not respond after ${attempts} attempts ` +
        `(command 0x${command.toString(16)}). The station is most likely asleep — ` +
        `dip an SI card into the check unit to wake it, then read again.`
    );
    this.name = 'CoupledStationAsleepError';
  }
}

/** What a coupled operation itself gave: its result or its error. */
export type CoupledOutcome = { ok: true; value: unknown } | { ok: false; error: unknown };

const messageOf = (err: unknown): string => (err instanceof Error ? err.message : String(err));

/**
 * The reader's direct mode could not be confirmed after a coupled operation:
 * it may still forward every command, card reads too, to the coupled station.
 * `operation` says what the operation itself did (a clock may well be set);
 * `cause` is why direct mode was not confirmed.
 */
export class ReaderModeUnknownError extends Error {
  readonly operation: CoupledOutcome;
  constructor(operation: CoupledOutcome, restoreError: unknown) {
    super(
      `${operation.ok ? 'the coupled operation succeeded' : `the coupled operation failed: ${messageOf(operation.error)}`}; ` +
        `then the reader's direct mode could not be confirmed: ${messageOf(restoreError)}`,
      { cause: restoreError }
    );
    this.name = 'ReaderModeUnknownError';
    this.operation = operation;
  }
}

/** Options for readCoupledBackupMemory (all optional; defaults match §2.5). */
export interface CoupledReadOptions {
  /** Max attempts per forwarded command before giving up (§2.5: "Repeat
   * number should be 3...5"). Default 5. */
  maxRetries?: number;
  /** Base inter-attempt delay in ms; the actual delay grows per attempt
   * (§2.5: "delay time should vary in steps of some 10 ms"). Default 15. */
  retryDelayMs?: number;
  /** Per-attempt response timeout in ms passed to sendMessage. Kept short so a
   * command the coupled station never answers fails fast and the retry loop
   * can re-issue. Default 1500. */
  attemptTimeoutMs?: number;
  /** Injectable sleep (tests pass a no-op). Default: real setTimeout. */
  sleep?: (ms: number) => Promise<void>;
}

const defaultSleep = (ms: number): Promise<void> =>
  new Promise((resolve) => setTimeout(resolve, ms));

/** A command forwarded to the coupled station. */
type Forwarded = { command: number; parameters: number[] };

/**
 * Forwards one command to the coupled station with the §2.5 retry loop. Pass
 * a function to build the message anew for each attempt (eg a time to set).
 * `asleepOnExhaustion`: for the FIRST forwarded command, where no reply ≈ an
 * asleep station, an exhausted retry budget throws CoupledStationAsleepError.
 * `once`: one attempt, for a command not to repeat (a beep).
 */
export type CoupledSend = (
  message: Forwarded | (() => Forwarded),
  asleepOnExhaustion?: boolean,
  once?: boolean
) => Promise<number[][]>;

/**
 * Send a forwarded command with the §2.5 retry-on-failure loop.
 *
 * The first instruction forwarded to a freshly-coupled station starts the
 * inductive synchronisation and frequently NAKs or simply doesn't answer.
 * A NAK rejects the command, silence surfaces as a SendTimeoutError. Both
 * are treated identically: wait a short, growing delay and retry, up to
 * maxRetries attempts.
 */
async function sendWithRetry(
  station: ISiStation,
  message: Forwarded | (() => Forwarded),
  opts: Required<Pick<CoupledReadOptions, 'maxRetries' | 'retryDelayMs' | 'attemptTimeoutMs'>> & {
    sleep: (ms: number) => Promise<void>;
  },
  asleepOnExhaustion = false
): Promise<number[][]> {
  let lastErr: unknown;
  let command = typeof message === 'function' ? 0 : message.command;
  for (let attempt = 0; attempt < opts.maxRetries; attempt++) {
    if (attempt > 0) {
      // Growing delay in ~10ms steps (§2.5).
      await opts.sleep(opts.retryDelayMs * attempt);
    }
    const m = typeof message === 'function' ? message() : message;
    command = m.command;
    try {
      return await station.sendMessage(m, 1, opts.attemptTimeoutMs);
    } catch (err) {
      lastErr = err;
    }
  }
  if (asleepOnExhaustion) {
    throw new CoupledStationAsleepError(command, opts.maxRetries);
  }
  throw new Error(
    `coupled read: command 0x${command.toString(16)} failed after ${opts.maxRetries} attempts ` +
      `(transparent-mode sync to the coupled station never completed): ${
        lastErr instanceof Error ? lastErr.message : String(lastErr)
      }`
  );
}

/**
 * Throws unless `frame` is a SET_MS reply, `[cmd, 3, CN1, CN0, M/S]`, that
 * reports `mode`: a reader still in the other mode would get the commands
 * meant for the station it should talk to.
 */
export function assertMode(frame: number[] | undefined, mode: number): void {
  if (
    frame?.[0] !== proto.cmd.SET_MS ||
    frame[1] !== 3 ||
    frame.length !== 5 ||
    frame[4] !== mode
  ) {
    const got = (frame ?? []).map((b) => b.toString(16).padStart(2, '0')).join(' ');
    throw new Error(`the reader did not report mode 0x${mode.toString(16)} (SET_MS reply: ${got})`);
  }
}

// The reader's direct/remote mode is shared state: one operation that
// switches it at a time per station.
const running = new WeakMap<ISiStation, Promise<unknown>>();

/** Runs `fn` once every operation started earlier through here on `station`
 * has settled, failed or not. */
export function oneAtATime<T>(station: ISiStation, fn: () => Promise<T>): Promise<T> {
  const run = (running.get(station) ?? Promise.resolve()).then(fn, fn);
  running.set(
    station,
    run.catch(() => undefined)
  );
  return run;
}

/**
 * Talk to the station INDUCTIVELY COUPLED on top of `station` (a BSMx master,
 * the "mini reader"), per PC Programmer's Guide v5 §2.5, after any other
 * operation on the reader started through oneAtATime:
 *   1. SET_MS(P_MS_REMOTE = 0x53) — switch the master into transparent mode so
 *      all subsequent commands are forwarded to the coupled station.
 *   2. `fn(send)`: each command it sends is forwarded with the §2.5 retry loop,
 *      because inductive sync is flaky on the first forwarded instructions.
 *   3. SET_MS(P_MS_DIRECT = 0x4D) — ALWAYS restore the master to direct mode
 *      so the next live card read works, even if step 1 or `fn` throws.
 *      When the echo does not confirm direct mode, throws
 *      ReaderModeUnknownError, which carries `fn`'s result or error.
 */
export function withCoupledStation<T>(
  station: ISiStation,
  options: CoupledReadOptions,
  fn: (send: CoupledSend) => Promise<T>
): Promise<T> {
  return oneAtATime(station, () => remoteMode(station, options, fn));
}

async function remoteMode<T>(
  station: ISiStation,
  options: CoupledReadOptions,
  fn: (send: CoupledSend) => Promise<T>
): Promise<T> {
  const retryOpts = {
    maxRetries: options.maxRetries ?? 6,
    retryDelayMs: options.retryDelayMs ?? 20,
    attemptTimeoutMs: options.attemptTimeoutMs ?? 1200,
    sleep: options.sleep ?? defaultSleep,
  };

  let operation: CoupledOutcome;
  try {
    // Step 1: switch master → transparent/slave mode. This itself can need a
    // retry; the master echoes the M/S byte back. Inside the try: the switch
    // may have happened even when no reply, or a wrong one, came back.
    const [reply] = await sendWithRetry(
      station,
      { command: proto.cmd.SET_MS, parameters: [proto.P_MS_REMOTE] },
      retryOpts
    );
    assertMode(reply, proto.P_MS_REMOTE);
    operation = {
      ok: true,
      value: await fn((message, asleepOnExhaustion, once) =>
        sendWithRetry(
          station,
          message,
          once ? { ...retryOpts, maxRetries: 1 } : retryOpts,
          asleepOnExhaustion
        )
      ),
    };
  } catch (error) {
    operation = { ok: false, error };
  }

  // Step 3: ALWAYS restore direct/master mode so live card reads resume, and
  // confirm it from the echo. If that fails the caller must know, with what
  // the operation itself did.
  try {
    const [reply] = await sendWithRetry(
      station,
      { command: proto.cmd.SET_MS, parameters: [proto.P_MS_DIRECT] },
      retryOpts
    );
    assertMode(reply, proto.P_MS_DIRECT);
  } catch (restoreError) {
    throw new ReaderModeUnknownError(operation, restoreError);
  }
  if (!operation.ok) throw operation.error;
  return operation.value as T;
}

/**
 * Read backup memory from a BSFx check unit that is INDUCTIVELY COUPLED on top
 * of a BSMx master station ("mini reader"), per PC Programmer's Guide v5 §2.5.
 *
 * Sequence:
 *   1. SET_MS(P_MS_REMOTE = 0x53) — switch the master into transparent mode so
 *      all subsequent commands are forwarded to the coupled station.
 *   2. GET_SYS_VAL + GET_BACKUP loop (identical to direct readBackupMemory),
 *      each wrapped in the §2.5 retry-on-NAK loop because inductive sync is
 *      flaky on the first forwarded instructions.
 *   3. SET_MS(P_MS_DIRECT = 0x4D) — ALWAYS restore the master to direct mode
 *      so the next live card read works, even if the backup read throws.
 *      Unconfirmed: ReaderModeUnknownError, with the records or the error.
 *
 * @param station  The master station (SiMainStation) the check unit sits on.
 * @param options  Retry/timing knobs (see CoupledReadOptions).
 */
export async function readCoupledBackupMemory(
  station: ISiStation,
  options: CoupledReadOptions = {}
): Promise<{ records: BackupRecord[]; overflow: boolean }> {
  return withCoupledStation(station, options, async (send) => {
    // Read the backup pointer (absolute next-free address), forwarded to the
    // coupled station. GET_SYS_VAL[0x1C, 0x07] per pcprog §3.1. This is the
    // FIRST command that actually reaches the coupled station — if it never
    // answers, the unit is asleep, so surface the typed asleep error for a
    // friendly "dip a card to wake it" prompt.
    const ptrResponses = await send(
      { command: proto.cmd.GET_SYS_VAL, parameters: [BACKUP_POINTER_ADDR, BACKUP_POINTER_LEN] },
      true // asleepOnExhaustion
    );
    const pointer = parseBackupPointerFrame(ptrResponses[0] ?? []);

    if (pointer <= BACKUP_BASE_ADDRESS) {
      return { records: [], overflow: false };
    }

    // Walk [BASE, pointer) in BLOCK_SIZE reads.
    const totalBytes = pointer - BACKUP_BASE_ADDRESS;
    const blocksNeeded = Math.ceil(totalBytes / BLOCK_SIZE);
    const loopCapped = blocksNeeded > MAX_ITERATIONS;
    const blockCount = loopCapped ? MAX_ITERATIONS : blocksNeeded;

    const allRecords: BackupRecord[] = [];
    for (let i = 0; i < blockCount; i++) {
      const address = BACKUP_BASE_ADDRESS + i * BLOCK_SIZE;
      const addrHi = (address >>> 16) & 0xff;
      const addrMid = (address >>> 8) & 0xff;
      const addrLo = address & 0xff;
      const backupResponses = await send({
        command: proto.cmd.GET_BACKUP,
        parameters: [addrHi, addrMid, addrLo, BLOCK_SIZE],
      });
      allRecords.push(...recordsBeforePointer(backupResponses[0] ?? [], address, pointer));
    }

    return { records: allRecords, overflow: loopCapped };
  });
}

/** Sends to the station in the USB port, after claiming direct mode (as
 * readCards does) so the answer cannot come from a coupled station. Callers
 * run inside oneAtATime, so no coupled operation switches the mode between. */
export async function direct(station: ISiStation): Promise<CoupledSend> {
  const [reply] = await station.sendMessage({
    command: proto.cmd.SET_MS,
    parameters: [proto.P_MS_DIRECT],
  });
  assertMode(reply, proto.P_MS_DIRECT);
  return (message) => station.sendMessage(typeof message === 'function' ? message() : message);
}
