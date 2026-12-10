#!/usr/bin/env node
// Authored for lool. Not ported from upstream.
//
// `lool-station-clock`: show a SPORTident station's clock against this
// computer's, or set it from this computer. `--coupled` talks to a station
// lying on the reader in the USB port. It never runs the readout handshake
// and reads no cards: the station's mode and settings stay as they are.

import { fileURLToPath } from 'node:url';
import { realpathSync } from 'node:fs';

import { SerialTransport } from '../transport/SerialTransport.ts';
import { SiTargetMultiplexer } from '../SiStation/SiTargetMultiplexer.ts';
import {
  ClockWriteUnknownError,
  getCoupledStationTime,
  getStationTime,
  setCoupledStationTime,
  LONG_READ_MS,
  setStationTime,
  type StationTime,
} from '../SiStation/stationClock.ts';
import { emitDiagnostic } from '../output/diagnostics.ts';
import { ReaderModeUnknownError } from '../SiStation/readBackup.ts';
import type { ISiStation } from '../SiStation/ISiStation.ts';

export interface ClockCliOpts {
  mode: 'show' | 'set';
  coupled: boolean;
  serial: string;
}

const HELP = `lool-station-clock: show or set a SPORTident station's clock.

Usage:
  lool-station-clock --show [--coupled] [--serial <path>]
  lool-station-clock --set  [--coupled] [--serial <path>]

Options:
  --show            Print the station's time and its offset from this computer
  --set             Set the station's clock from this computer, read it back
                    and print the offset left
  --coupled         Talk to the station lying on the reader (a control or
                    finish unit), not the reader itself. Wake it with a card
                    first
  --serial <path>   Serial device of the reader (overrides $LOOL_DEVICE,
                    default /dev/ttyUSB0), at 38400 baud
  --help, -h        Show this help.

The station keeps local time: check this computer's clock and time zone first.

Exit codes:
  0   Done.
  1   Failed.
  2   Done, but not all of it confirmed: see the warning. Either the station
      did not confirm the set (its clock is read back), the reader did not
      confirm direct mode afterwards (run --show), or every read took over
      ${LONG_READ_MS} ms (a long delay: run it again).
`;

export const parseClockArgs = (argv: string[]): ClockCliOpts => {
  let mode: ClockCliOpts['mode'] | undefined;
  let modes = 0;
  let coupled = false;
  let serial = process.env.LOOL_DEVICE ?? '/dev/ttyUSB0';
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i] as string;
    if (a === '--show' || a === '--set') {
      mode = a === '--show' ? 'show' : 'set';
      modes++;
    } else if (a === '--coupled') {
      coupled = true;
    } else if (a === '--serial' || a.startsWith('--serial=')) {
      const value = a === '--serial' ? argv[++i] : a.slice('--serial='.length);
      if (!value || value.startsWith('-')) throw new Error('--serial requires a value');
      serial = value;
    } else if (a === '--help' || a === '-h') {
      process.stdout.write(HELP);
      process.exit(0);
    } else {
      throw new Error(`Unknown argument: ${a}`);
    }
  }
  if (mode === undefined || modes > 1) throw new Error('Give one of --show or --set');
  return { mode, coupled, serial };
};

const DAYS = ['Sun', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat', 'none'];
const pad = (n: number, width = 2): string => String(n).padStart(width, '0');
const local = (d: Date): string =>
  `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())} ` +
  `${pad(d.getHours())}:${pad(d.getMinutes())}:${pad(d.getSeconds())}.${pad(d.getMilliseconds(), 3)}`;
const seconds = (ms: number): string => (Math.abs(ms) / 1000).toFixed(3);

export const formatClock = (t: StationTime): string => {
  const computer = new Date(t.time.getTime() - t.offsetMs);
  const weekday =
    t.weekday === t.time.getDay() ? '' : ` (station weekday: ${DAYS[t.weekday] ?? t.weekday})`;
  const label = `station ${t.stationCode}:`;
  return (
    `${label} ${local(t.time)} ${DAYS[t.time.getDay()]}${weekday}\n` +
    `${'computer:'.padEnd(label.length)} ${local(computer)} ${DAYS[computer.getDay()]}\n` +
    `${'offset:'.padEnd(label.length)} ${t.offsetMs < 0 ? '-' : '+'}${seconds(t.offsetMs)} s ` +
    `±${seconds(t.uncertaintyMs)} s (station ${t.offsetMs < 0 ? 'behind' : 'ahead'})\n`
  );
};

/** Shows or sets the clock. `warning` when that was done but not all of it
 * confirmed: the write (with a read-back), the reader's direct mode, or the
 * time (a long delay). */
export const runClock = async (
  station: ISiStation,
  opts: ClockCliOpts
): Promise<{ out: string; warning?: string }> => {
  const run = (): Promise<StationTime> => {
    if (opts.mode === 'show') {
      return opts.coupled ? getCoupledStationTime(station) : getStationTime(station);
    }
    const now = new Date();
    return opts.coupled ? setCoupledStationTime(station, now) : setStationTime(station, now);
  };
  const head = opts.mode === 'set' ? "set from this computer's clock, read back:\n" : '';
  try {
    const t = await run();
    const out = head + formatClock(t);
    if (t.uncertaintyMs <= LONG_READ_MS) return { out };
    const ms = Math.round(t.uncertaintyMs);
    return {
      out,
      warning:
        opts.mode === 'set'
          ? `long delay: the clock may be up to ±${ms} ms off. Run --set again.`
          : `long delay: the offset is good only to ±${ms} ms. Run --show again.`,
    };
  } catch (err) {
    if (err instanceof ClockWriteUnknownError && err.readBack) {
      return {
        out: 'read back after an unconfirmed set:\n' + formatClock(err.readBack),
        warning: `${err.message}. Check the offset, or run --set again.`,
      };
    }
    if (!(err instanceof ReaderModeUnknownError && err.operation.ok)) throw err;
    return {
      out: head + formatClock(err.operation.value as StationTime),
      warning:
        `${err.message}. The reader may still pass everything to the station on it: ` +
        'run lool-station-clock --show to put it back in direct mode.',
    };
  }
};

const main = async (): Promise<void> => {
  const opts = parseClockArgs(process.argv.slice(2));
  const transport = new SerialTransport({ path: opts.serial, baudRate: 38400 });
  transport.on('error', (err: Error) => emitDiagnostic(`serial error: ${err.message}`));
  // Commands only: a SiMainStation would read (and ACK) a card put in meanwhile.
  const station = new SiTargetMultiplexer(transport);
  await transport.open();
  try {
    const { out, warning } = await runClock(station, opts);
    process.stdout.write(out);
    if (warning) {
      emitDiagnostic(`warning: ${warning}`);
      process.exitCode = 2;
    }
  } finally {
    await station.close();
  }
};

// Run main() only as the entrypoint, in the ESM and the CJS bundle alike (see
// lool-readout.ts); imported by tests it stays inert.
const isEntrypoint = ((): boolean => {
  if (!process.argv[1]) return false;
  if (typeof require !== 'undefined' && typeof module !== 'undefined' && require.main === module) {
    return true;
  }
  try {
    return realpathSync(fileURLToPath(import.meta.url)) === realpathSync(process.argv[1]);
  } catch {
    return false;
  }
})();

if (isEntrypoint)
  main().catch((err: unknown) => {
    emitDiagnostic(`fatal: ${err instanceof Error ? err.message : String(err)}`);
    process.exit(1);
  });
