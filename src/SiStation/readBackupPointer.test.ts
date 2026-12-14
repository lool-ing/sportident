// Authored for lool. Not ported from upstream.
//
// The backup pointer is the next free address: the bytes of the last block
// from the pointer on are old data, not part of the backup. Both read paths
// must stop there. Synthetic memory only: every slot holds a valid record, so
// reading past the pointer shows up as extra records.

import { describe, test } from 'node:test';
import assert from 'node:assert/strict';

import { proto } from '../constants.ts';
import { cardNumber2arr } from '../siProtocol.ts';
import { readBackupMemory, readCoupledBackupMemory, BLOCK_SIZE } from './readBackup.ts';
import type { ISiStation } from './ISiStation.ts';

const BASE = 0x100;
const SLOTS = 80; // 0x100..0x37F, five blocks
const card = (slot: number) => 2_000_000 + slot;
const oldCard = (slot: number) => 3_000_000 + slot;

/** DATE1 DATE0 for a date in the pm half. */
function date(y: number, m: number, d: number): [number, number] {
  return [((y - 2000) << 2) | (m >> 2), ((m & 3) << 6) | (d << 1) | 1];
}

/** An 8-byte record: card (big-endian), DATE1 DATE0, TH TL MS. */
function record(cn: number, [d1, d0]: [number, number], seconds: number): number[] {
  const [b0, b1, b2] = cardNumber2arr(cn);
  return [b2!, b1!, b0!, d1, d0, seconds >> 8, seconds & 0xff, 0x40];
}

/** Every slot a valid record of 2026-03-05, card 2_000_000 + slot. */
function fullMemory(): number[] {
  const memory: number[] = [];
  for (let slot = 0; slot < SLOTS; slot++)
    memory.push(...record(card(slot), date(2026, 3, 5), 3600 + slot));
  return memory;
}

/** A station that answers from `memory` (starting at 0x100) by requested
 * address, and echoes SET_MS so the coupled path works too. */
function memoryStation(pointer: number, memory: number[]) {
  const lengths: number[] = [];
  const station: ISiStation = {
    sendMessage(message) {
      if (!('command' in message)) return Promise.reject(new Error('mode message'));
      const p = message.parameters;
      if (message.command === proto.cmd.SET_MS) {
        return Promise.resolve([[proto.cmd.SET_MS, 3, 0x00, 0x01, p[0]!]]);
      }
      if (message.command === proto.cmd.GET_SYS_VAL) {
        const data = [
          pointer >>> 24,
          (pointer >>> 16) & 0xff,
          0,
          0,
          0,
          (pointer >>> 8) & 0xff,
          pointer & 0xff,
        ];
        return Promise.resolve([[proto.cmd.GET_SYS_VAL, 10, 0x00, 0x02, 0x1c, ...data]]);
      }
      if (message.command === proto.cmd.GET_BACKUP) {
        const address = (p[0]! << 16) | (p[1]! << 8) | p[2]!;
        lengths.push(p[3]!);
        const data = Array.from({ length: BLOCK_SIZE }, (_, i) => memory[address - BASE + i] ?? 0);
        const payload = [0x00, 0x02, p[0]!, p[1]!, p[2]!, ...data];
        return Promise.resolve([[proto.cmd.GET_BACKUP, payload.length, ...payload]]);
      }
      return Promise.reject(new Error(`unexpected command 0x${message.command.toString(16)}`));
    },
  };
  return { station, lengths };
}

const readPaths = [
  ['readBackupMemory', (s: ISiStation) => readBackupMemory(s)],
  [
    'readCoupledBackupMemory',
    (s: ISiStation) => readCoupledBackupMemory(s, { sleep: () => Promise.resolve() }),
  ],
] as const;

for (const [name, read] of readPaths) {
  describe(`${name}: stops at the backup pointer`, () => {
    test('pointer 0x348: 73 records, the last with an unknown time, none of the old ones after it', async () => {
      const memory = fullMemory();
      // 0x340: an active record whose time is out of range (TH TL > 43199).
      memory.splice(0x340 - BASE, 8, ...record(card(72), date(2026, 3, 5), 0xfc00));
      // 0x348..0x37F: seven old, plausible records from an earlier event.
      for (let slot = 73; slot < SLOTS; slot++)
        memory.splice(slot * 8, 8, ...record(oldCard(slot), date(2025, 6, 10), 3600 + slot));

      const { station, lengths } = memoryStation(0x348, memory);
      const { records, overflow } = await read(station);

      assert.equal(overflow, false);
      assert.deepEqual(
        records.map((r) => r.cardNumber),
        Array.from({ length: 73 }, (_, slot) => card(slot))
      );
      assert.equal(records.at(-1)!.dateTime, null);
      assert.ok(!records.some((r) => r.cardNumber >= 3_000_000), 'no record from 0x348 on');
      assert.deepEqual(lengths, [BLOCK_SIZE, BLOCK_SIZE, BLOCK_SIZE, BLOCK_SIZE, BLOCK_SIZE]);
    });

    for (const [pointer, count] of [
      [0x100, 0],
      [0x108, 1],
      [0x178, 15],
      [0x180, 16],
      [0x188, 17],
      [0x190, 18],
      [0x200, 32],
    ] as const) {
      test(`pointer 0x${pointer.toString(16)}: ${count} records`, async () => {
        const { station } = memoryStation(pointer, fullMemory());
        const { records } = await read(station);
        assert.deepEqual(
          records.map((r) => r.cardNumber),
          Array.from({ length: count }, (_, slot) => card(slot))
        );
      });
    }

    test('an empty slot before the pointer is skipped, the old record after it is not counted', async () => {
      const memory = fullMemory();
      memory.fill(0, 8, 16); // slot 1 (0x108) empty
      const { station } = memoryStation(0x118, memory);
      const { records } = await read(station);
      assert.deepEqual(
        records.map((r) => r.cardNumber),
        [card(0), card(2)]
      );
    });
  });
}
