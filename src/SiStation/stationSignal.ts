// Authored for lool. Not ported from upstream.
//
// SIGNAL (0xF9): the station beeps `count` times, for example to tell the
// organiser that the next control can go on the reader. The frame is
// 02 F9 01 <count> CRC CRC 03. sportident.js expects one reply that carries
// the count after CN1 CN0: [F9, 03, CN1, CN0, count]. Seen on hardware: one
// beep from a BSM8 in the USB port and BSF9 units coupled (the replies only);
// two heard from a BSM8 in the USB port; three heard with a BSF9 coupled on
// it (which of the two sounded was not certain). Other counts and models are
// untried.

import { proto } from '../constants.ts';
import type { ISiStation } from './ISiStation.ts';
import { direct, oneAtATime, withCoupledStation, type CoupledReadOptions } from './readBackup.ts';
import { beep, checkUnit, readInfo, StationChangedError } from './stationClock.ts';

/** Throws before anything is sent when `count` does not fit the byte. */
function checkCount(count: number): void {
  if (!(Number.isInteger(count) && count >= 1 && count <= 255))
    throw new RangeError(`a station beeps 1-255 times, not ${count}`);
}

const hex = (bytes: number[]): string =>
  bytes.map((b) => b.toString(16).padStart(2, '0')).join(' ');
const codeOf = (frame: number[]): number => (frame[2]! << 8) | frame[3]!;

/** Make the station in the USB port beep `count` times (1-255). */
export async function signal(station: ISiStation, count = 1): Promise<void> {
  checkCount(count);
  return oneAtATime(station, async () => beep(await direct(station), count));
}

/** Make a station coupled on top of the one in the USB port beep `count`
 * times. With `expectSerial`, its serial number is read first: another unit,
 * even with the same code, throws StationChangedError (wrote: false) and gets
 * no SIGNAL. Without, its clock is read first. Either way an asleep station
 * throws CoupledStationAsleepError, and SIGNAL is sent once; one answered by
 * another station code than the read throws, after the SIGNAL went out. */
export async function signalCoupled(
  station: ISiStation,
  count = 1,
  options: CoupledReadOptions & { expectSerial?: number } = {}
): Promise<void> {
  checkCount(count);
  const { expectSerial } = options;
  return withCoupledStation(station, options, async (send) => {
    if (expectSerial !== undefined) {
      const { code, serialNumber } = await readInfo(send);
      if (serialNumber !== expectSerial)
        throw new StationChangedError(expectSerial, serialNumber, false, undefined, code);
      // Again, on its own read sent once: a late reply to a retried first
      // read can come from a unit taken off the reader since.
      await checkUnit(send, { code, serialNumber }, false);
      return beep(send, count, code);
    }
    const [time = []] = await send({ command: proto.cmd.GET_TIME, parameters: [] }, true);
    // CN1 CN0 and 7 time bytes; the time itself need not be valid.
    if (time[0] !== proto.cmd.GET_TIME || time.length !== 11 || time[1] !== 9)
      throw new Error(`no 9-byte GET_TIME reply: ${hex(time)}`);
    await beep(send, count, codeOf(time));
  });
}
