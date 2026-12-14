# Changelog

All notable changes to this project are documented in this file.

The format is based on [Keep a Changelog](https://keepachangelog.com/en/1.1.0/),
and this project adheres to [Semantic Versioning](https://semver.org/spec/v2.0.0.html).

## [0.4.0] - 2026-12-14

A confirmation beep after a checked clock set, a serial number check
before a beep, and backups without old records past the pointer.

SPORTident's configuration software was seen on hardware sending SIGNAL
right after a confirmed SET_TIME and before restoring direct mode; the beep
after a set keeps that order, with the library's read-back and unit check
in between. Tried with Node 26 on a BSF9 coupled through a BSM8 (not a
BSM7): the beep after a set (one F9 after the last unit check, one beep
heard), `signalWithinMs: 0` (withheld, silent) and `signalCoupled` with a
wrong `expectSerial` (`StationChangedError`, silent). The backup fix
was checked against four recorded station reads (three BSF8, one BSF9),
whose records match those SPORTident's configuration software showed.

### Added

- `setCoupledStationTime(station, date, { signal: true })` makes the unit
  beep once (SIGNAL `F9 01`) in the same session, after the last read-back
  and unit check and before direct mode returns. No beep when a SET_TIME,
  the correction included, was unconfirmed, when a step of the computer's
  clock was seen from a write until its read-back was approved, or when the
  set throws before SIGNAL. If only restoring direct mode fails afterwards,
  `ReaderModeUnknownError.operation.value` holds the set's result, `beep`
  included: the clock is set, and the unit may have beeped. The result, a
  `CoupledSetResult` (exported), has `beep`: `confirmed`, `unconfirmed`
  (SIGNAL got no valid reply; the station may have beeped) or `withheld`. SIGNAL is sent once, and nothing
  is written again whatever comes of it. A `signal` that is not a boolean
  throws a `TypeError` before anything is sent.
- `signalWithinMs`: beep only when `abs(offsetMs) + uncertaintyMs` is at
  most this, the same limit that makes the time good. Without it the beep
  does not judge the offset. A value that is not a finite number of ms, 0
  or more, throws a `RangeError` before anything is sent.
- `signalCoupled(station, count, { expectSerial })` reads the unit's serial
  number first and again right before SIGNAL: another unit found there,
  even with the same station code, throws `StationChangedError` with
  `wrote: false` and gets no SIGNAL. A unit swapped right after the last
  check cannot be ruled out. A very late reply to the first memory read
  can make the call fail without a beep; it can be made again.

### Changed

- A clock reply, kept or not, must answer its own command (GET_TIME or
  SET_TIME), and the unit check rejects a reply to another command and
  checks its length byte. This matters for station adapters that do not
  match replies by command; the default multiplexer already does. A coupled
  get that gets another command's reply still checks the unit, and throws
  `ClockUnreadableError` with it, or `StationChangedError`.
- A clock reading that throws or is not a number counts as a step of the
  computer's clock, in every clock call.

### Fixed

- `readBackupMemory` and `readCoupledBackupMemory` no longer return old
  records stored after the backup pointer. Backups read before 0.4.0 may
  include such records from earlier events. Full or wrapped backup memory
  is not tried.

## [0.3.0] - 2026-12-14

Coupled clock sets that check which unit is on the reader and say what
happened when something goes wrong, a beep on request, and SI-Card 5 of
series 1 read again.

Tried on hardware with Node 26: coupled gets and sets of a BSF9 through a
BSM8 and a BSM7, direct sets on both readers, corrections included, and
`signal` and `signalCoupled` on a BSM8 with BSF9 units. `expectSerial` was
tried through a BSM8 only: a wrong serial number stopped the set before
any write. `offsetMin`, a swapped unit and lost replies were tried against
simulated replies only.

### Added

- Coupled clock calls return the unit's `serialNumber` and `mode` (the raw
  mode byte); `StationMode` is exported.
- `setCoupledStationTime(station, date, { expectSerial })` checks the unit
  before the first write: another serial number throws
  `StationChangedError` with `wrote: false`, nothing written. Later unit
  checks find a swap too, with `wrote: true`: a write was attempted, and a
  unit may have taken it.
  A unit swapped out and back between two checks can go unnoticed.
- Sets return `before`, the clock as read before the write, when it could
  be read and timed.
- `elapsed` option on the clock calls: a clock that never steps, to time
  round trips (default `performance.now`). Who passes their own `now`
  should pass `elapsed` too; with `now` alone, steps are not surely seen.
- `offsetMin` on all four clock calls keeps a station at UTC plus a fixed
  offset, so a competition keeps it across a summer time switch. Simulated
  only.
- `StationChangedError` when another unit is found on the reader:
  `serialNumber` expected, `found`, `wrote`, and the station code of each,
  when read (`stationCode`, `foundStationCode`).
- `ClockReadBackError` when a set was confirmed but its read-back failed
  (the clock is set), and `ClockUnreadableError` when a coupled get finds
  no clock to read or time, such as one never set. From a coupled call,
  these and `ClockWriteUnknownError` carry the unit: `stationCode`,
  `serialNumber` and `mode`.
- `signal(station, count)` makes the station in the USB port beep;
  `signalCoupled(station, count)` a coupled one. `signalCoupled` detects
  another unit only by a different station code, and only after the SIGNAL
  was sent: it is no check that the unit just set is the one that beeped.

### Changed

- Each SET_TIME is sent once, never retried: a retry could reach a unit
  put on the reader meanwhile. A correction can still give a second write,
  when the read-back is more than 30 ms off and the round trips can explain
  it. A first write the station never confirms throws
  `ClockWriteUnknownError`. A correction it does not confirm no longer
  throws when the read-back and unit check after it pass: the set returns
  that read-back, so check `offsetMs` and `uncertaintyMs`. That alone no
  longer makes `lool-station-clock --set` exit 2; a long read-back or an
  unconfirmed direct mode still does.
- Clock calls, direct ones too, check the station code of every clock
  reply matched to its request against the first one (coupled calls:
  against the first memory read). Replies match their request by command
  only, so a late reply can be taken for the next one of that command. A
  correction answered by another code throws
  `ClockWriteUnknownError`, even when the read-back after it looks right.
  When a unit check after a write finds another unit, `StationChangedError`
  with `wrote: true` comes first, after either write.
- A set writes only after reads that all worked. Coupled calls read the
  unit's memory first, and only that read reports
  `CoupledStationAsleepError`. The clock reads before the first write and
  the unit checks are sent once, without a retry; one that fails before
  the write stops the set, nothing written. Coupled calls check the
  unit's serial number and code before the write, after each read-back and
  after a get's read.
- Round trips are also timed on a clock that never steps (`elapsed`). A
  read during which the computer's clock stepped by more than 10 ms, until
  it was approved, gives no offset; so does a pause of more than 10 ms
  between reading the two clocks. Smaller steps are tolerated. A correction is sent only if no step was seen since the first
  write. No time past 2099 is sent.
- Direct sets: when the USB reply time varies between the two SET_TIMEs,
  the correction can leave the station further off; the result says by
  how much. In the hardware runs described in
  [#29](https://github.com/lool-ing/sportident/issues/29), two of six
  direct sets on a BSM7 and a BSM8 ended outside ±50 ms. 0.2.0 behaves the
  same.

### Fixed

- SI-Card 5 of series 1 is read again, as its printed number (0.2.0
  stopped the read: no `card_read`, no beep). Backup and autosend records
  with series byte 1 now also decode without the 100000 prefix. Earlier
  versions could give such a card as 100000 + its number, for example
  116698 for 16698: in a direct read in 0.1.0, from `decodeRawPages`, and
  in backup and autosend records. Decode stored raw pages, backup records
  and autosend frames again from their raw bytes.

### Security

- `SECURITY.md` says how to report a vulnerability privately.

## [0.2.0] - 2026-12-10

Set a station's clock, let the app decide when the station beeps, and fixes
for slow serial replies on Node 26 and for a card swapped before it is read.

### Added

- Station clock: `getStationTime` and `setStationTime`, and for a station
  coupled on top of the reader `getCoupledStationTime` and
  `setCoupledStationTime`. Command line:
  `lool-station-clock --show|--set [--coupled]`. A set sends the time
  slightly ahead, reads it back and corrects once if it is more than 30 ms
  off. Tried on a BSM8 and a coupled
  BSF9 before that correction was added.
- `confirmReads` option on `SiMainStation`: `cardRead` comes with a
  `confirm` function, and the station beeps only when the app calls it, so a
  read the app could not store is never acknowledged.
- `measureSiacBattery` option (`lool-readout --measure-siac-battery`):
  measures a SIAC's battery before block 3 is read. Off by default, as it
  writes to the card.
- Reader BT client in `@lool-ing/sportident/reader-bt`, for browsers. Built
  from SPORTident's published protocol; not yet tested on a real reader.

### Fixed

- On Node 26.4 and later every serial reply waited for the next timer in the
  process, up to a second per request. Replies now arrive at once (Linux;
  not yet tried against a station).
- A card swapped for another before block 0 is read is no longer read and
  acknowledged as the first card: the read fails with an error. All card
  types.
- `readCards()` and coupled backup reads go on only when the reader echoes
  the mode asked for.

## [0.1.0] - 2026-10-19

First release. The readout changes (retries, pulled and swapped cards,
repeated detections, resync after line noise) are tested against recorded and
synthetic station traffic but not yet against a real station; do not rely on
this version at a competition before that.

### Added

- Card readout from a BSM7-USB or BSM8-USB station over serial: SI5, SI6,
  SI8, SI9, SI10, SI11 and SIAC, including the SIAC reserve records (the
  first start and finish punch after a clear). SIAC always reads block 1.
- `SiMainStation` with events `cardInserted`, `cardRead`, `cardRemoved`,
  `cardUnsupported`, `frameError` and `connectionChanged`. One successful
  read per insertion within the same connected session: the station
  reporting the same card again before it is removed gets only an ACK; after
  a reconnect (`readCards()`) or a process restart the card may be read
  again.
- Robust readout: a card pulled or swapped mid-read sends nothing more and is
  never reported with the next card's data; NAK and no reply are retried
  (three tries, 2.5 s / 2.5 s / 2 s, 500 ms after a NAK); line noise and
  unfinished frames are dropped after 1 s and the receiver resyncs on the
  next whole, CRC-checked frame.
- Backup memory, read directly (`readBackupMemory`) or through a coupled
  check unit (`readCoupledBackupMemory`), with each record's date, half day,
  time and 1/256 s decoded.
- `AutosendListener` for autosend punches from online controls and radio
  gateways.
- The punch day of week (`weekdayRaw`, 0-7) on modern cards and SI6, and
  `dayOfWeekFromRaw`.
- Raw pages of each read (`card.rawPages()`) and the card address ranges that
  hold personal data (`RAW_LAYOUTS`), for every card type including SI6 (its
  owner's programmed start number counts as personal data).
- `decodeRawPages(raw)` decodes stored raw pages again with the same decoder,
  and rejects a malformed `RawPages`. `VERSION` is the package version, to
  store with each read.
- `NdjsonEmitter`: one JSON object per line for `connection_changed`,
  `card_inserted`, `card_read`, `card_removed`, `card_unsupported` and
  `frame_error`. A punch with a code but no valid time has
  `seconds_in_half_day` and `half_day` `null`; `weekday` is 0-6 or `null`,
  with the raw 0-7 in `weekday_raw`.
- Command line: `lool-readout` (NDJSON or `--pretty`, `--record` and
  `--replay` of wire transcripts, `--include-raw-pages`) and `lool-trainer`
  (checks each card against a course); both take `--device` and
  `--baud 38400|4800|auto`.
- Wire protocol helpers `parse`, `render`, `CRC16` and `proto` (extended
  protocol only).

[0.4.0]: https://github.com/lool-ing/sportident/compare/v0.3.0...v0.4.0
[0.3.0]: https://github.com/lool-ing/sportident/compare/v0.2.0...v0.3.0
[0.2.0]: https://github.com/lool-ing/sportident/compare/v0.1.0...v0.2.0
[0.1.0]: https://github.com/lool-ing/sportident/releases/tag/v0.1.0
