// Authored for lool. Not ported from upstream.
//
// The real lool-readout process against a pty that plays a station (python3,
// no hardware, no serial device). Closing the pty's master side is the reader
// being unplugged: the slave gets EIO, as a USB-serial adapter does.
// Exit codes (lool-ing/sportident#43): losing the device is 3, idle or
// reading, with or without --once; Ctrl-C / SIGTERM is 0; --record files are
// complete before exit, also after an error.

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawn, spawnSync, type ChildProcessByStdio } from 'node:child_process';
import type { Readable, Writable } from 'node:stream';
import { once } from 'node:events';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';

import { render } from '../siProtocol.ts';
import { proto } from '../constants.ts';
import { StationMode, STATION_CONFIG_OFFSETS } from '../SiStation/BaseSiStation.ts';

// Answers SET_MS and GET_SYS_VAL (a station already set for readout); on a
// stdin line `det` it reports a card and then never answers its read; on
// `unplug` it closes the master side.
const STATION_PTY = `
import os, pty, select, sys, tty
m, s = pty.openpty()
tty.setraw(s)
print(os.ttyname(s), flush=True)
set_ms, sysval, det = (bytes.fromhex(a) for a in sys.argv[1:4])
mute = len(sys.argv) > 4
while True:
    r, _, _ = select.select([m, sys.stdin], [], [])
    if sys.stdin in r:
        line = sys.stdin.readline().strip()
        if line == 'det':
            os.write(m, det)
        else:
            os.close(m)
            break
    if m in r:
        data = os.read(m, 4096)
        if mute:
            pass
        elif data[2:3] == b'\\xf0':
            os.write(m, set_ms)
        elif data[2:3] == b'\\x83':
            os.write(m, sysval)
`;

const hex = (b: number[]): string => Buffer.from(b).toString('hex');

const config = new Array<number>(128).fill(0);
config[3] = 0x42;
config[STATION_CONFIG_OFFSETS.MODE] = StationMode.Readout;
config[STATION_CONFIG_OFFSETS.FLAG_BYTE_73] = 0b101; // beeps, flashes
config[STATION_CONFIG_OFFSETS.FLAG_BYTE_74] = 0b101; // extended protocol, handshake

const FRAMES = [
  render({ command: proto.cmd.SET_MS, parameters: [0x00, 0x0a, proto.P_MS_DIRECT] }),
  render({ command: proto.cmd.GET_SYS_VAL, parameters: [0x00, 0x0a, 0x00, ...config] }),
  render({ command: proto.cmd.SI5_DET, parameters: [0x00, 0x00, 0x00, 0x00, 0x30, 0x39] }),
].map(hex);

const skip =
  process.platform === 'win32'
    ? 'needs a pty'
    : spawnSync('python3', ['-V']).error
      ? 'needs python3'
      : false;

interface Run {
  readout: ChildProcessByStdio<null, Readable, Readable>;
  station: ChildProcessByStdio<Writable, Readable, null>;
  out: () => string;
  err: () => string;
  /** Resolves with the exit code once the process has ended. */
  exit: Promise<number | null>;
  waitFor: (text: string, times?: number) => Promise<void>;
}

const start = async (
  args: string[],
  t: { after: (f: () => void) => void },
  mute = false
): Promise<Run> => {
  const station = spawn('python3', ['-c', STATION_PTY, ...FRAMES, ...(mute ? ['mute'] : [])], {
    stdio: ['pipe', 'pipe', 'inherit'],
  });
  t.after(() => station.kill());
  const [line] = (await once(station.stdout, 'data')) as [Buffer];
  const readout = spawn(
    process.execPath,
    [path.resolve('src/bin/lool-readout.ts'), '--device', line.toString().trim(), ...args],
    { stdio: ['ignore', 'pipe', 'pipe'] }
  );
  t.after(() => readout.kill('SIGKILL'));
  let stdout = '';
  readout.stdout.on('data', (d: Buffer) => (stdout += d.toString()));
  let stderr = '';
  readout.stderr.on('data', (d: Buffer) => (stderr += d.toString()));
  const exit = new Promise<number | null>((resolve) => readout.on('exit', (code) => resolve(code)));
  const count = (text: string): number => stdout.split(text).length - 1;
  const waitFor = async (text: string, times = 1): Promise<void> => {
    for (let i = 0; i < 200 && count(text) < times; i++) {
      await new Promise((r) => setTimeout(r, 25));
    }
    assert.ok(count(text) >= times, `no ${text} in stdout:\n${stdout}\nstderr:\n${stderr}`);
  };
  return { readout, station, out: () => stdout, err: () => stderr, exit, waitFor };
};

const expectExit = async (r: Run, code: number): Promise<void> => {
  const got = await Promise.race([
    r.exit,
    new Promise<string>((resolve) => setTimeout(() => resolve('no exit within 10 s'), 10_000)),
  ]);
  assert.strictEqual(got, code, `stdout:\n${r.out()}\nstderr:\n${r.err()}`);
};

const unplug = (r: Run): void => void r.station.stdin.write('unplug\n');

const opts = { skip, timeout: 20_000 };

test('unplugged while idle: exit 3, not 0', opts, async (t) => {
  const r = await start([], t);
  await r.waitFor('"state":"open"');
  unplug(r);
  await expectExit(r, 3);
});

test('unplugged while a card is being read: exit 3', opts, async (t) => {
  const r = await start([], t);
  await r.waitFor('"state":"open"');
  r.station.stdin.write('det\n');
  await r.waitFor('"event":"card_inserted"');
  unplug(r);
  await expectExit(r, 3);
});

test('--once, unplugged before any card: exit 3', opts, async (t) => {
  const r = await start(['--once'], t);
  await r.waitFor('"state":"open"');
  unplug(r);
  await expectExit(r, 3);
});

test('SIGINT while idle: exit 0', opts, async (t) => {
  const r = await start([], t);
  await r.waitFor('"state":"open"');
  r.readout.kill('SIGINT');
  await expectExit(r, 0);
});

test('SIGTERM while idle: exit 0', opts, async (t) => {
  const r = await start([], t);
  await r.waitFor('"state":"open"');
  r.readout.kill('SIGTERM');
  await expectExit(r, 0);
});

test(
  '--record: both files are complete when the process exits 3 after an unplug',
  opts,
  async (t) => {
    const dir = mkdtempSync(path.join(tmpdir(), 'readout-rec-'));
    t.after(() => rmSync(dir, { recursive: true, force: true }));
    const base = path.join(dir, 'rec');
    const r = await start(['--record', base], t);
    await r.waitFor('"state":"open"');
    unplug(r);
    await expectExit(r, 3);
    const expected = readFileSync(`${base}.expected.json`, 'utf8').trimEnd().split('\n');
    const states = expected.map((l) => (JSON.parse(l) as { state?: string }).state);
    assert.deepStrictEqual(states.slice(-1), ['closed'], expected.join('\n'));
    assert.ok(states.includes('open'));
    const bytes = readFileSync(`${base}.bytes.hex`, 'utf8');
    assert.match(bytes, /^out FF 02 F0 /m);
    assert.match(bytes, /^in 02 F0 /m);
    assert.ok(bytes.endsWith('\n'));
  }
);

test(
  '--record: a card read cut off by an unplug leaves the whole stdout in the recording (exit 3)',
  opts,
  async (t) => {
    const dir = mkdtempSync(path.join(tmpdir(), 'readout-rec-'));
    t.after(() => rmSync(dir, { recursive: true, force: true }));
    const base = path.join(dir, 'rec');
    const r = await start(['--record', base], t);
    await r.waitFor('"state":"open"');
    r.station.stdin.write('det\n');
    await r.waitFor('"event":"card_inserted"');
    unplug(r);
    await expectExit(r, 3);
    const recorded = readFileSync(`${base}.expected.json`, 'utf8');
    assert.strictEqual(recorded, r.out());
    assert.match(recorded, /"state":"error".*transport closed/);
  }
);

test('--record: a startup failure is in the recording too (exit 1)', opts, async (t) => {
  const dir = mkdtempSync(path.join(tmpdir(), 'readout-rec-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const base = path.join(dir, 'rec');
  const child = spawn(
    process.execPath,
    [
      path.resolve('src/bin/lool-readout.ts'),
      '--device',
      path.join(dir, 'no-such-device'),
      '--record',
      base,
    ],
    { stdio: ['ignore', 'pipe', 'ignore'] }
  );
  let stdout = '';
  child.stdout.on('data', (d: Buffer) => (stdout += d.toString()));
  const [code] = (await once(child, 'exit')) as [number | null];
  assert.strictEqual(code, 1);
  const recorded = readFileSync(`${base}.expected.json`, 'utf8');
  assert.strictEqual(recorded, stdout);
  assert.deepStrictEqual(
    recorded
      .trimEnd()
      .split('\n')
      .map((l) => (JSON.parse(l) as { state?: string }).state),
    ['opening', 'error', 'closed']
  );
});

for (const record of [false, true]) {
  const extra = (dir: string): string[] => (record ? ['--record', path.join(dir, 'rec')] : []);
  test(
    `SIGTERM while the station is not answering the handshake: exit 0 (record: ${record})`,
    opts,
    async (t) => {
      const dir = mkdtempSync(path.join(tmpdir(), 'readout-rec-'));
      t.after(() => rmSync(dir, { recursive: true, force: true }));
      const r = await start(extra(dir), t, true);
      await r.waitFor('"state":"opening"', 2);
      r.readout.kill('SIGTERM');
      await expectExit(r, 0);
    }
  );
}
