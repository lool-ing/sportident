// Authored for lool. Not ported from upstream.
//
// SIGNAL (0xF9): the station beeps `count` times, for example to tell the
// organiser that the next control can go on the reader. The frame is
// 02 F9 01 <count> CRC CRC 03. sportident.js expects one reply that carries
// the count after CN1 CN0: [F9, 03, CN1, CN0, count]. Seen on hardware: one
// beep from a BSM8 in the USB port and BSF9 units coupled (the replies only),
// two from a BSM8 in the USB port and three from a coupled BSF9, heard (with
// the units on top of each other, which one sounded was not certain). Other
// counts and models are untried.

import { proto } from '../constants.ts';
import type { ISiStation } from './ISiStation.ts';
import {
  oneAtATime,
  withCoupledStation,
  type CoupledReadOptions,
  type CoupledSend,
} from './readBackup.ts';
import { direct } from './stationClock.ts';

/** Throws before anything is sent when `count` does not fit the byte. */
function checkCount(count: number): void {
  if (!(Number.isInteger(count) && count >= 1 && count <= 255))
    throw new RangeError(`a station beeps 1-255 times, not ${count}`);
}

const hex = (bytes: number[]): string =>
  bytes.map((b) => b.toString(16).padStart(2, '0')).join(' ');
const codeOf = (frame: number[]): number => (frame[2]! << 8) | frame[3]!;

/** SIGNAL, once, and its reply [F9, 03, CN1, CN0, count], from station
 * `code` when given. Not retried: each attempt the station gets beeps. */
async function beep(send: CoupledSend, count: number, code?: number): Promise<void> {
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

/** Make the station in the USB port beep `count` times (1-255). */
export async function signal(station: ISiStation, count = 1): Promise<void> {
  checkCount(count);
  return oneAtATime(station, async () => beep(await direct(station), count));
}

/** Make a station coupled on top of the one in the USB port beep `count`
 * times. Its clock is read first, so an asleep station throws
 * CoupledStationAsleepError and the link is in step before SIGNAL, which is
 * sent once. A SIGNAL answered by another station than the clock read throws. */
export async function signalCoupled(
  station: ISiStation,
  count = 1,
  options: CoupledReadOptions = {}
): Promise<void> {
  checkCount(count);
  return withCoupledStation(station, options, async (send) => {
    const [time = []] = await send({ command: proto.cmd.GET_TIME, parameters: [] }, true);
    // CN1 CN0 and 7 time bytes; the time itself need not be valid.
    if (time.length !== 11 || time[1] !== 9)
      throw new Error(`GET_TIME reply is not 9 bytes: ${hex(time)}`);
    await beep(send, count, codeOf(time));
  });
}
