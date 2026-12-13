// Authored for lool. Not ported from upstream.
//
// SIGNAL (0xF9): the station beeps `count` times, for example to tell the
// organiser that the next control can go on the reader. The frame is
// 02 F9 01 <count> CRC CRC 03. sportident.js expects one reply that carries
// the count after CN1 CN0: [F9, 03, CN1, CN0, count]. Not yet seen on
// hardware.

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

async function beep(send: CoupledSend, count: number): Promise<void> {
  const [reply = []] = await send({ command: proto.cmd.SIGNAL, parameters: [count] });
  if (reply[0] !== proto.cmd.SIGNAL || reply[4] !== count) {
    const got = reply.map((b) => b.toString(16).padStart(2, '0')).join(' ');
    throw new Error(`the SIGNAL reply does not carry the count ${count}: ${got}`);
  }
}

/** Make the station in the USB port beep `count` times (1-255). */
export async function signal(station: ISiStation, count = 1): Promise<void> {
  checkCount(count);
  return oneAtATime(station, async () => beep(await direct(station), count));
}

/** Make a station coupled on top of the one in the USB port beep `count`
 * times. Its clock is read first, so an asleep station throws
 * CoupledStationAsleepError and the link is in step before SIGNAL is sent:
 * a SIGNAL retried after a lost reply beeps again. */
export async function signalCoupled(
  station: ISiStation,
  count = 1,
  options: CoupledReadOptions = {}
): Promise<void> {
  checkCount(count);
  return withCoupledStation(station, options, async (send) => {
    await send({ command: proto.cmd.GET_TIME, parameters: [] }, true);
    await beep(send, count);
  });
}
