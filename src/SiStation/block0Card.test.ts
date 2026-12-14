// Authored for lool. Not ported from upstream.
// Another card swapped in between the detection and block 0: the read fails
// after block 0, with no cardRead, no further request and no ACK, for every
// card type, with or without measureSiacBattery and confirmReads. A fake
// station answers each read request from an erased image that holds only the
// other card's number. Card numbers are synthetic.
// And the same card in block 0 reads: an SI-Card 5 of each series.

import { describe, test } from 'node:test';
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';

import { render } from '../siProtocol.ts';
import { proto } from '../constants.ts';
import type { ISerialTransport } from '../transport/ISerialTransport.ts';
import { SiMainStation } from './SiMainStation.ts';

const frame = (command: number, parameters: number[]): number[] => render({ command, parameters });
const num = (n: number): number[] => [(n >> 16) & 0xff, (n >> 8) & 0xff, n & 0xff];

interface Kind {
  name: string;
  detected: number;
  inBlock0: number;
  det: number;
  /** Where block 0 keeps the card number, in that kind's byte order. */
  put: (image: number[], n: number) => void;
  first: string;
  /** The detection's last three bytes, when they are not num(detected). */
  detBytes?: number[];
}

const at = (offset: number) => (image: number[], n: number) => image.splice(offset, 3, ...num(n));
const modern = (name: string, detected: number): Kind => ({
  name,
  detected,
  inBlock0: detected + 1,
  det: proto.cmd.SI8_DET,
  put: at(0x19),
  first: 'GET p0',
});

const KINDS: Kind[] = [
  modern('SI-Card 10', 7_000_123),
  modern('SI-Card 11', 9_000_123),
  modern('SIAC', 8_000_123),
  modern('SI-Card 9', 1_000_123),
  modern('SI-Card 8', 2_000_123),
  {
    name: 'SI-Card 6',
    detected: 600_123,
    inBlock0: 600_124,
    det: proto.cmd.SI6_DET,
    put: at(0x0b),
    first: 'GET b0',
  },
  {
    // Below 65536 the series byte is 0, so the detection's bytes are num(n).
    name: 'SI-Card 5',
    detected: 12_345,
    inBlock0: 12_346,
    det: proto.cmd.SI5_DET,
    put: (image, n) => image.splice(0x04, 3, (n >> 8) & 0xff, n & 0xff, 0),
    first: 'GET si5',
  },
];

class FakeStation extends EventEmitter implements ISerialTransport {
  log: string[] = [];
  private readonly image = new Array<number>(1024).fill(0xee);
  constructor(kind: Kind) {
    super();
    kind.put(this.image, kind.inBlock0);
  }
  open(): Promise<void> {
    return Promise.resolve();
  }
  close(): Promise<void> {
    return Promise.resolve();
  }
  inject(bytes: number[]): void {
    setImmediate(() => this.emit('data', bytes));
  }
  private block(b: number): number[] {
    return this.image.slice(b * 128, b * 128 + 128);
  }
  send(bytes: number[]): Promise<void> {
    const [command, b] = [bytes[2], bytes[4]!];
    if (bytes.length === 1 && bytes[0] === proto.ACK) this.log.push('ACK');
    else if (command === proto.cmd.GET_SI8) {
      this.log.push(`GET p${b}`);
      this.inject(frame(command, [0x00, 0x0a, b, ...this.block(b)]));
    } else if (command === proto.cmd.GET_SI6) {
      this.log.push(`GET b${b}`);
      this.inject(frame(command, [0x00, 0x0a, b, ...this.block(b)]));
    } else if (command === proto.cmd.GET_SI5) {
      this.log.push('GET si5');
      this.inject(frame(command, [0x00, 0x0a, ...this.block(0)]));
    } else this.log.push(`other ${command}`);
    return Promise.resolve();
  }
}

const run = async (
  kind: Kind,
  opts: { measureSiacBattery?: boolean; confirmReads?: boolean } = {}
) => {
  const fake = new FakeStation(kind);
  const station = new SiMainStation(fake, opts);
  const read: number[] = [];
  const errors: string[] = [];
  // The read ends in cardRead or an error; after an error nothing is sent.
  const ended = new Promise<void>((resolve) => {
    station.on('cardRead', (c: { cardNumber: number }) => {
      read.push(c.cardNumber);
      resolve();
    });
    station.on('error', (e: Error) => {
      errors.push(e.message);
      resolve();
    });
  });
  fake.inject(
    frame(kind.det, [
      0,
      0,
      kind.det === proto.cmd.SI8_DET ? 0x0f : 0,
      ...(kind.detBytes ?? num(kind.detected)),
    ])
  );
  await ended;
  await station.close();
  return { read, errors, log: fake.log };
};

const assertFailed = (kind: Kind, r: Awaited<ReturnType<typeof run>>): void => {
  assert.deepEqual(r.read, []);
  assert.deepEqual(r.errors, [
    `block 0 is card ${kind.inBlock0}, not the detected ${kind.detected}`,
  ]);
  assert.deepEqual(r.log, [kind.first]);
};

describe('SiMainStation: another card answers block 0', { timeout: 5_000 }, () => {
  for (const kind of KINDS) {
    test(`${kind.name}: the read fails, no cardRead, no more pages, no ACK`, async () => {
      assertFailed(kind, await run(kind));
    });
  }

  const siac = KINDS.find((k) => k.name === 'SIAC')!;
  for (const opts of [
    { measureSiacBattery: true },
    { confirmReads: true },
    { measureSiacBattery: true, confirmReads: true },
  ]) {
    test(`SIAC with ${Object.keys(opts).join(' and ')}: the same`, async () => {
      assertFailed(siac, await run(siac, opts));
    });
  }
});

// The station's detection carries series byte 0 for series 1, whose numbers
// have no series prefix; block 0 keeps the card's series byte, 1-4.
const si5 = (series: number): Kind => {
  const [hi, lo] = [0x5b, 0xa0]; // 23456
  const n = (series === 1 ? 0 : series * 100_000) + 23_456;
  return {
    name: `SI-Card 5 series ${series}`,
    detected: n,
    inBlock0: n,
    det: proto.cmd.SI5_DET,
    detBytes: [series === 1 ? 0 : series, hi, lo],
    put: (image) => image.splice(0x04, 3, hi, lo, series),
    first: 'GET si5',
  };
};

describe('SiMainStation: SI-Card 5 of each series answers block 0', { timeout: 5_000 }, () => {
  for (const series of [1, 2, 3, 4]) {
    test(`series ${series}: block 0 is the detected card, read and ACKed`, async () => {
      const kind = si5(series);
      const r = await run(kind);
      assert.deepEqual(r.errors, []);
      assert.deepEqual(r.read, [kind.detected]);
      assert.deepEqual(r.log, ['GET si5', 'ACK']);
    });
  }
});
