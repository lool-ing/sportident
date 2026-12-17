# @lool-ing/sportident

Read SPORTident orienteering cards from Node.js. The library talks to a
BSM7-USB or BSM8-USB station over serial and decodes SI5, SI6, SI8,
SI9, SI10, SI11 and SIAC cards, including the SIAC reserve records
(the first start and finish punch after a clear). It can also read a
station's backup memory and listen for autosend punches from online
controls and radio gateways.

Used by [⅃ooL](https://github.com/lool-ing/lool), an orienteering
competition system.

## Install

```sh
npm install @lool-ing/sportident
```

Needs Node.js 26 or newer. Tested on Linux; the serial port comes from
[`serialport`](https://serialport.io). On Linux, add yourself to the
`dialout` group, and remove `brltty` if it grabs `/dev/ttyUSB0`.

## Use

```ts
import { SerialTransport, SiMainStation } from '@lool-ing/sportident';
import type { BaseSiCard } from '@lool-ing/sportident';

const transport = new SerialTransport({ path: '/dev/ttyUSB0', baudRate: 38400 });
const station = new SiMainStation(transport);

station.on('cardRead', (card: BaseSiCard) => {
  const { punches = [], startTime, finishTime } = card.raceResult;
  console.log(card.cardNumber, startTime, finishTime, punches);
});
station.on('error', (err: Error) => console.error(err));
transport.on('error', (err: Error) => console.error(err));

await transport.open();
await station.readCards(); // { reprogram: true } if it may change the station's settings
// later: await station.close();
```

## What the library changes on a station

`readCards()` reads the station's 128-byte configuration (after SET_MS, so
the station in the USB port, not one coupled to it) and **writes nothing
unless you pass `{ reprogram: true }`**. It resolves to `{ settings,
changes, written }`: `settings` is what the station was set to (`serial`,
`code`, `mode` as the raw byte, `beeps`, `flashes`, `extendedProtocol`,
`handshake`, `autosend`), `changes` what readout needs changed.

- Already set for readout (mode 5, beeps, flashes, extended protocol and
  handshake on, autosend off): connects, no write, `written: false`.
- Anything else, such as a station set to finish or control: rejects with
  `StationNeedsChangeError` (`settings`, `changes`), nothing written.
  `await station.close()` right in the handler: the instance goes on
  reading and ACKing cards it detects, as it does before `readCards()` is
  called. Show `err.settings` and `err.changes`; if the operator agrees,
  connect again and call `readCards({ reprogram: true })`.
- `readCards({ reprogram: true })`: writes only the bytes that differ, and
  only those settings (the other bits of bytes 0x73 and 0x74, the serial
  number and the station code are left alone). The station then stays
  changed; the library does not restore it.

Up to 0.4.0, `readCards()` always did the last. `lool-readout` has the
same switch, `--reprogram`; `lool-trainer` still reprograms. Changing the
settings was tried against simulated replies only, not yet on a BSM8.

`cardRead` fires once per insertion: one successful read per insertion
within the same connected session. The station may report the same card
again without a removal; that only gets an ACK until the card is taken
away. After a process restart or reconnect (`readCards()`) the card may be
read again. A failed read is retried on the next insertion report.

The ACK is what makes the station beep, and a runner may take the card
away at the beep. To beep only once a read is saved, construct the station
with `new SiMainStation(transport, { confirmReads: true })`: `cardRead`
then comes before the ACK, with a `confirm` function as its second
argument, and the ACK waits for `confirm()`. If `confirm()` rejects (the
ACK could not be written), it can be called again. SPORTident's programmer's
guide sets no time limit for the ACK. If `confirm` never comes, the station
does not beep and the data stays on the card, which is read again when it
goes back in. A card taken out before `confirm` gets no ACK. Not yet
checked on a real station.

A SIAC reports the battery voltage stored at its last measurement.
`new SiMainStation(transport, { measureSiacBattery: true })` (or
`lool-readout --measure-siac-battery`) has each SIAC measure first, as
SPORTident Config+ can: it writes to the card, waits 100 ms and then reads
the voltage. If the card does not answer the measurement, the stored value
is reported. Off by default and not yet tested on hardware.

Other entry points, all exported from the package root:

- `AutosendListener` emits a `punch` for each autosend record on a
  transport (online controls, radio gateways).
- `readBackupMemory(station)` and `readCoupledBackupMemory(station)`
  read a station's backup memory, directly or through a coupled
  check unit.
- `getStationTime(station)` and `setStationTime(station, date)` read and
  set the clock of the station in the USB port; `getCoupledStationTime`
  and `setCoupledStationTime` do it through a coupled station. The
  coupled calls also return the station's `serialNumber` and `mode`, read
  from its memory before the clock. `mode` is the raw byte. On the units
  seen, its low four bits followed the function (2 control, 3 start,
  4 finish, 5 readout, 7 Clear, 10 Check). Controls also had 0x30 set
  (0x32, `BeaconControl` in `StationMode`), and a BSF9 set to finish read
  0x34 (`BeaconFinish`) with AIR+ reported off: the name says nothing
  about AIR+. The radio setting moved the top two bits of a BSF9 control:
  0x32 none, 0x72 send last record, 0xB2 send all card contents, 0xF2
  send all unsent records. Other models and settings are not mapped, so a
  whole-byte match against `StationMode` can miss a unit. Every reply in
  a call must carry the code number of the first one, in a coupled call
  the memory read: another code stops the call, before the write when it
  comes first. A coupled get reads the serial number and code again after
  the clock; a coupled set right before the write, and after each
  read-back (failed or not), before a correction is written and before it
  returns: another unit, even with the same code, throws
  `StationChangedError` (`serialNumber`, `found`, `wrote`). With `wrote`,
  which one got SET_TIME is unknown; without, nothing was written. That
  check asks for 4 bytes, once, so a late reply to the first memory read
  (128 bytes) cannot pass for it. A unit put on between the last check and
  the write can still get it, and one swapped back in time goes unseen. A
  station keeps wall-clock time, read and set as this computer's local
  time; pass `{ offsetMin: 120 }` to any of the four to use UTC + 120 min
  (CEST) instead, so a competition on one fixed offset keeps it across a summer
  time switch. Both return the station's
  time and its offset from the computer when the reply arrived (stations
  read their clock as they answer), good to ± the round trip; a set reads
  it back, and returns the clock as read before the write as `before`
  (none when it cannot be decoded or timed, such as a clock never set).
  Each round trip is also timed on a clock that never steps: a read the
  computer's clock stepped during, or after until it is approved (after
  its unit check, if any), gives no offset, so a get throws (a coupled get
  `ClockUnreadableError`, with the unit's `stationCode`, `serialNumber` and
  `mode`, as for a clock never set or a reply that does not decode), and so
  does a
  set's read-back, with `ClockReadBackError`; a step before the write
  leaves out `before`. A pause of the process between reading the two
  clocks counts as a step. Tried on hardware: coupled gets and sets of a BSF9
  through a BSM8 and a BSM7, and direct sets of both, corrections
  included; an asleep coupled unit got no write. `offsetMin` and the paths
  for a swapped unit or a lost reply are tried against simulated replies
  only. On the BSM8 and BSM7 in the USB port, the SET_TIME reply took
  30-200 ms and varied between writes, so a correction can leave such a
  station further off; the result says by how much. A coupled call
  (this one or `readCoupledBackupMemory`) that cannot confirm the
  reader's direct mode afterwards throws `ReaderModeUnknownError`: its
  `operation` holds the result (the clock may be set) or the error, its
  `cause` the reason.
  SET_TIME is sent once, never retried: a retry could reach a unit put on
  the reader meanwhile. A set the station never confirms throws
  `ClockWriteUnknownError` with the clock read back afterwards
  (`readBack`), when that works: the station may have set its clock and
  lost the reply. A set the station confirmed
  but whose read-back fails throws `ClockReadBackError` (`written: true`,
  with `before`, its `cause` the reason): the clock is set. From a coupled
  set, both carry the unit as read first (`stationCode`, `serialNumber`,
  `mode`); `StationChangedError` carries the station code of each unit it
  names, when read (`stationCode`, `foundStationCode`). Any other
  error from a set, `ReaderModeUnknownError` aside and
  `StationChangedError` with `wrote` too, means nothing was written.
  `setCoupledStationTime(station, date, { expectSerial })` checks the unit
  first: another serial number on the reader throws `StationChangedError`
  with `wrote: false`, before the clock is read or set. A set
  reads the clock first, each read sent once: a read that fails or brings
  no time, or `CoupledStationAsleepError` before it, stops the set before
  the write. The time is sent ahead by half that read's round trip,
  at most 75 ms. A read over 250 ms (`LONG_READ_MS`) is redone up to 3
  times and the quickest kept; when none is quick, nothing is added. A
  read-back more than 30 ms off is corrected once, with a second write,
  when the write and the read were quick and their round trips can
  explain the error, and no step of the computer's clock was seen from the
  write until the correction is sent; a correction not confirmed
  returns its read-back, as
  the first write was. Each write's time is checked before it is sent: a
  first one past 2099 throws a `RangeError`, a correction past it is not
  sent. `setCoupledStationTime(station, date, { signal: true })` also
  makes the station beep once, in the same session: after the last
  read-back and unit check, before direct mode is restored, and only when
  every SET_TIME sent was confirmed, with no step of the computer's clock
  (nor a reading of it that failed or gave no number) from a write until
  its read-back was approved. The result's `beep` says how it went:
  `confirmed`, `unconfirmed` (SIGNAL got no valid reply; the station may
  have beeped) or `withheld` (no SIGNAL). With `signalWithinMs` it beeps
  only when `abs(offsetMs) + uncertaintyMs` is at most that, the same
  limit that makes the time good; without it the beep does not judge the
  offset. A `signalWithinMs` that is not a finite number of ms, 0 or more,
  throws a `RangeError`, and a `signal` that is not a boolean a
  `TypeError`, before anything is sent. SIGNAL is sent once; whatever comes of it, the clock result
  stands and nothing is written again. A set that throws sends no SIGNAL;
  when only restoring direct mode failed, `ReaderModeUnknownError`'s
  `operation` holds the set's result, with `beep`.
- `NdjsonEmitter` writes card events as one JSON object per line.
- `parse`, `render`, `CRC16` and `proto` for the wire protocol.
- `signal(station, count)` makes the station in the USB port beep `count`
  times (1-255); `signalCoupled(station, count)` makes a coupled station
  beep. It reads the coupled station's clock first, or with
  `{ expectSerial }` its serial number, and again right before SIGNAL:
  another unit, even one with the same code, then throws
  `StationChangedError` (`wrote: false`) and gets no SIGNAL, so the unit
  chosen is the one that beeps. Either way an asleep
  station throws `CoupledStationAsleepError` and gets no SIGNAL. SIGNAL is
  sent once, never retried: without a reply the call throws, though the
  station may have beeped. The station is expected to answer with the
  count after its code number (`F9 03 CN1 CN0 count`, as sportident.js
  reads it); any other reply throws. A coupled SIGNAL answered with another
  station code than the read throws too, but only after the SIGNAL went
  out; a unit swapped right after the check cannot be ruled out. For a beep
  after a clock set, use `signal` on `setCoupledStationTime`, above: it
  beeps in the same session once the set is checked. `expectSerial` here
  and the beep after a set are tried against simulated replies only. Seen
  on hardware: one beep from a BSM8 in the USB port and BSF9 units coupled
  (the replies only), two heard from a BSM8 in the USB port, and three
  heard with a BSF9 coupled on it (which of the two sounded was not
  certain). Other counts and models are untried.

## Raw pages

After a successful read, `card.rawPages()` returns a copy of the blocks the
reader fetched, exactly as the station returned them:

```ts
const { cardType, layout, blocks } = card.rawPages();
// blocks: { block: number; bytes: Uint8Array /* 128 bytes */ }[]
```

`cardType` is the type the detection command chose, not a guess from the card
number. A block that is not listed was never read; a listed block is complete.
`lool-readout --include-raw-pages` adds the same data to each `card_read` line
as `raw_pages: { layout, blocks: [{ block, b64 }] }`.

`decodeRawPages(raw)` runs the same decoder on a `RawPages` (for example a
sanitised copy) and returns the card, with the card number taken from the
bytes and unlisted blocks left unread. To build a `RawPages` from a
`raw_pages` NDJSON line, take `card_type` as `cardType` and turn each
`b64` into `bytes` with `Buffer.from(b64, 'base64')`. `VERSION` is the
library version.

It throws "malformed RawPages" when the `cardType` is unknown, the `layout`
does not match it, a `block` is not a whole number within the card or is
repeated, block 0 is missing, or `bytes` is not a 128-byte `Uint8Array`. It
also throws when a block that holds one of the punch slots `punchCount` says
exist (SI6, SI8, SI9, SI10, SI11, SIAC keep punches in blocks of their own)
is not listed. If all those blocks are present it does not throw, even when
the decoder stops early at an invalid slot and returns fewer punches.

```ts
import { decodeRawPages, VERSION } from '@lool-ing/sportident';

const card = decodeRawPages(sanitised); // card.raceResult.punches, card.punchCount, ...
```

The library does not sanitise. `RAW_LAYOUTS[cardType].personal` lists the
card addresses (`block * 128 + offset`, both ends inclusive) that hold
personal data, so a consumer can blank them before storing:

| Card             | Holder               | UID       |
| ---------------- | -------------------- | --------- |
| SI5              | 0x01-0x03            |           |
| SI6, SI6*        | 0x28-0x7F, 0x80-0xFB |           |
| SI8              | 0x20-0x87            | 0x00-0x03 |
| SI9              | 0x20-0x37            | 0x00-0x03 |
| SI10, SI11, SIAC | 0x20-0x9F            | 0x00-0x03 |

SI6 keeps the owner's programmed start number, name, country and club in
block 0 and the rest (phone, e-mail, address, birth date) in block 1, which
the reader never fetches; both ranges are listed. SI6 has no chip serial. A
personal range can cover a block the reader did not fetch (SI8 0x80-0x87 is
in block 1, which a card without punches never reads), so consumers blank
only the bytes of blocks they have. The ranges are tested not to overlap any decoded race field (times, codes, punches,
subseconds, SIAC reserve records and block-1 codes).

## Reader BT (Bluetooth)

`@lool-ing/sportident/reader-bt` reads cards from a SPORTident Reader BT
over Bluetooth Low Energy. It has no Node APIs, so it runs in a browser.
The Reader BT reads SIAC, SI-Card 8–11, SI-pCard and ComCard; SI-Card 5 and
6 need a USB reader. Not yet tested on a real reader; see
[docs/reader-bt.md](docs/reader-bt.md) for what it relies on and the open
questions.

`ReaderBt` takes a `GattLink`: an adapter that has connected, found the
characteristics by UUID (`READER_BT_UUID`) and can write and subscribe.
On a card in it asks for the minimal readout, emits `cardRead` once per
insertion and plays the reader's OK feedback. A card out before the reply
drops the read. The readout carries decoded punches, not raw pages; store
`readout.bytes` and decode them again with `decodeReadout`. `toRaceResult`
gives the same fields as a serial card's `raceResult`. For a SIAC the client
asks for the complete readout to get its battery voltage, versions and
battery date (`readout.battery`); the owner data in it is zeroed in
`readout.bytes` and never decoded, but it still crosses the air: the
Reader BT is not paired, so the link is not encrypted.

To beep only once a read is saved, construct it with
`{ confirmReads: true }`: `cardRead` then gets a `confirm` function as its
second argument, and the feedback waits for `confirm()` (or
`confirm('error')`). If `confirm()` rejects (the feedback could not be
written), it can be called again. The reader sets no time limit. If `confirm` never
comes, it stays silent; the read is not lost from the card, and it is read
again when the card goes back in. A `confirm` after the card is out plays
nothing, so the next runner does not hear a beep meant for the previous
card.

## Command line

- `lool-readout` prints every card read as NDJSON on stdout.
  `--device <path>` (or `LOOL_DEVICE`, default `/dev/ttyUSB0`),
  `--baud <38400|4800|auto>` (or `LOOL_BAUD`, default `38400`; some
  stations only answer at 4800, `auto` tries 38400 then 4800),
  `--pretty`, `--once`. `--record <name>` saves a wire transcript and
  `--replay <name>` checks the decoder against one. A card number outside
  the supported ranges is not read: it gives a `card_unsupported` event
  (`card_number`, `detect_command`, `card_series_byte?`) and a stderr line.
- `lool-trainer --course 31,32,33` checks each card against a course,
  for training without a competition system. Takes `--device` and
  `--baud` too.
- `lool-station-clock --show` prints a station's time and its offset
  from the computer; `--set` sets the clock from the computer, reads it
  back and prints the offset left. `--coupled` does it for a control or
  finish unit lying on the reader (wake it with a card first), and
  `--serial <path>` picks the port (or `LOOL_DEVICE`). It leaves the
  station's mode and settings alone. The station keeps local time. Exit
  code 2: done, but not all of it confirmed (the set, the reader's direct
  mode afterwards, or the time, when no read came back within 250 ms); the
  warning says which.

All three print `--help`.

## Develop

```sh
pnpm install
pnpm lint && pnpm typecheck && pnpm build && pnpm test
```

Tests run without hardware: they replay recorded transcripts from
`tests/fixtures/`. `scripts/hardware-smoke.sh` records new ones from a
real station. Read [AGENTS.md](AGENTS.md) before you send a pull
request.

## Licence

MIT, see [LICENSE](LICENSE). Much of the code is ported from
[sportident.js](https://github.com/allestuetsmerweh/sportident.js)
(MIT); [NOTICE.md](NOTICE.md) lists what came from where.
SPORTident's own documentation, which SPORTident gives out on request,
was used for facts and is not redistributed here.

SPORTident is a trademark of SPORTident GmbH. This is an independent
project, not affiliated with or endorsed by SPORTident.
