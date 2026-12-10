# Changelog

All notable changes to this project are documented in this file.

The format is based on [Keep a Changelog](https://keepachangelog.com/en/1.1.0/),
and this project adheres to [Semantic Versioning](https://semver.org/spec/v2.0.0.html).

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

[0.2.0]: https://github.com/lool-ing/sportident/compare/v0.1.0...v0.2.0
[0.1.0]: https://github.com/lool-ing/sportident/releases/tag/v0.1.0
