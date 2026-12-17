// Authored for lool. Not ported from upstream.
//
// Replays the backup-memory extracts in tests/fixtures/backup/ through the
// backup decoder and compares with each `.expected.json`. Only facts marked
// `verified` (seen on the hardware or in a recording) can fail the test.

import { describe, test } from 'node:test';
import assert from 'node:assert/strict';
import * as fs from 'node:fs';
import * as path from 'node:path';
import * as url from 'node:url';

import { proto } from '../constants.ts';
import { parseAll } from '../siProtocol.ts';
import type { SiMessage } from '../siProtocol.ts';
import { STATION_CONFIG_OFFSETS, FLAG_BITS_73 } from './BaseSiStation.ts';
import type { ISiStation } from './ISiStation.ts';
import { parseBackupPointerFrame, readCoupledBackupMemory } from './readBackup.ts';

const HERE = path.dirname(url.fileURLToPath(import.meta.url));
const DIR = path.resolve(HERE, '..', '..', 'tests', 'fixtures', 'backup');

interface Fact<T> {
  value: T;
  status: 'verified' | 'unverified';
}

/** The station's replies in the extract, as frames `[cmd, len, ...parameters]`. */
function replies(name: string): number[][] {
  const bytes = fs
    .readFileSync(path.join(DIR, `${name}.bytes.hex`), 'utf8')
    .split('\n')
    .filter((l) => l.startsWith('in '))
    .flatMap((l) =>
      l
        .slice(3)
        .trim()
        .split(/\s+/)
        .map((h) => parseInt(h, 16))
    );
  return parseAll(bytes).messages.flatMap((m) =>
    'command' in m ? [[m.command, m.parameters.length, ...m.parameters]] : []
  );
}

/** Answers the decoder from the recorded replies. The recordings read the
 * system data in one 128-byte read (`83 00 80`), so the pointer read
 * (`83 1C 07`) is answered with bytes 0x1C-0x22 of that reply. */
function replayStation(frames: number[][]): ISiStation {
  const sys = frames.find((f) => f[0] === proto.cmd.GET_SYS_VAL)!;
  const blocks = new Map(
    frames
      .filter((f) => f[0] === proto.cmd.GET_BACKUP)
      .map((f) => [(f[4]! << 16) | (f[5]! << 8) | f[6]!, f])
  );
  return {
    sendMessage(m: SiMessage): Promise<number[][]> {
      if (!('command' in m)) return Promise.reject(new Error('expected a command'));
      const p = m.parameters;
      if (m.command === proto.cmd.SET_MS)
        return Promise.resolve([[m.command, 3, sys[2]!, sys[3]!, p[0]!]]);
      if (m.command === proto.cmd.GET_SYS_VAL && p[0] === 0x1c) {
        return Promise.resolve([
          [m.command, 10, sys[2]!, sys[3]!, 0x1c, ...sys.slice(5 + 0x1c, 5 + 0x23)],
        ]);
      }
      const block =
        m.command === proto.cmd.GET_BACKUP && blocks.get((p[0]! << 16) | (p[1]! << 8) | p[2]!);
      return block
        ? Promise.resolve([block])
        : Promise.reject(new Error(`not in the extract: ${m.command} ${p}`));
    },
  };
}

function checkFact<T>(fact: Fact<T> | undefined, actual: T, what: string): void {
  if (fact?.status === 'verified') assert.deepEqual(actual, fact.value, what);
}

const names = fs
  .readdirSync(DIR)
  .filter((f) => f.endsWith('.expected.json'))
  .map((f) => f.slice(0, -'.expected.json'.length));

describe('backup-memory extracts replay to their verified facts', () => {
  test('all six extracts are present', () => assert.equal(names.length, 6));

  for (const name of names) {
    test(name, async () => {
      const exp = JSON.parse(fs.readFileSync(path.join(DIR, `${name}.expected.json`), 'utf8'));
      const frames = replies(name);
      const sys = frames.find((f) => f[0] === proto.cmd.GET_SYS_VAL)!;
      const data = sys.slice(5);
      const station = replayStation(frames);

      checkFact(
        exp.station.serial,
        data[0]! * 2 ** 24 + (data[1]! << 16) + (data[2]! << 8) + data[3]!,
        'serial'
      );
      checkFact(exp.station.modeByte0x71, data[STATION_CONFIG_OFFSETS.MODE], 'mode byte');
      checkFact(
        exp.station.code,
        data[STATION_CONFIG_OFFSETS.CODE_LOW]! |
          ((data[STATION_CONFIG_OFFSETS.FLAG_BYTE_73]! & FLAG_BITS_73.CODE_HIGH_MASK) << 2),
        'code'
      );
      checkFact(exp.station.flags0x74, data[STATION_CONFIG_OFFSETS.FLAG_BYTE_74], 'flag byte 0x74');
      checkFact(exp.overflowFlag0x3D, data[0x3d], 'flag byte 0x3D');
      const [pointerReply] = await station.sendMessage({
        command: proto.cmd.GET_SYS_VAL,
        parameters: [0x1c, 0x07],
      });
      checkFact(exp.backupPointer, parseBackupPointerFrame(pointerReply!), 'backup pointer');

      if (exp.records.value !== null) {
        const { records } = await readCoupledBackupMemory(station, {
          sleep: () => Promise.resolve(),
        });
        // `lab` says which cards kept their real number; the decoder does not know it.
        const want = exp.records.value.map((r: Record<string, unknown>) => {
          const copy = { ...r };
          delete copy.lab;
          return copy;
        });
        checkFact(
          { ...exp.records, value: want },
          records.map((r) => ({
            card: r.cardNumber,
            year: r.year,
            month: r.month,
            day: r.day,
            halfDay: r.halfDay,
            secondsInHalfDay: r.secondsInHalfDay,
            subSecond: r.subSecond,
          })),
          'records'
        );
        checkFact(exp.configPlusRows, records.length, 'record count against Config+');
      }
    });
  }
});
