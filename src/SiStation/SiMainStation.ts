// Ported (simplified) from allestuetsmerweh/sportident.js — packages/sportident/src/SiStation/SiMainStation.ts
// Upstream: https://github.com/allestuetsmerweh/sportident.js (MIT License)
// Local modifications:
//   - Wires the simplified (Direct-only) SiTargetMultiplexer; no SET_MS-on-every-call.
//   - readCards() performs the upstream atomic handshake: SET_MS(0x4D) ->
//     GET_SYS_VAL(0,128) -> SET_SYS_VAL diff to switch the station into Readout
//     mode. The readout-mode flags (beeps, flashes, autoSend, handshake, extProto)
//     live as BITS inside bytes 0x73 and 0x74 — see BaseSiStation.STATION_CONFIG_OFFSETS
//     for the wire layout. We do bit-aware read-modify-writes so we preserve
//     unrelated firmware bits (sprint4ms, passwordOnly, etc.).
//   - Card-insert dispatch: subscribes to multiplexer 'message'; routes SI5_DET
//     and SI8_DET through BaseSiCard.detectFromMessage, emits
//     'cardInserted', awaits card.read() (which calls back into sendMessage for
//     GET_SI5 / GET_SI8 — WAKEUP prepended by the multiplexer automatically),
//     emits 'cardRead'. SI_REM emits 'cardRemoved'.
//   - readCards() shares oneAtATime with the clock and coupled operations, so
//     its SET_MS(0x4D) cannot land inside one of them, and it writes no config
//     unless the reader echoes direct mode.
//   - Opt-in confirmReads: the ACK (the station's beep) waits for the
//     cardRead listener to call confirm, so an app can store the read first.
//   - Listeners are typed by SiMainStationEvents.
//   - Frame errors propagate through the multiplexer's 'frameError' event with
//     the typed FrameError payload unchanged.
//   - Dropped: TRANS_REC autosend listener (Phase 4), CoupledSiStation, the
//     storage-typed StationConfig wrappers (the byte-offset constants in
//     BaseSiStation.ts are sufficient for Phase 0 mode-switch).
// See NOTICE.md for cumulative attribution.

import { proto } from '../constants.ts';
import type { FrameError, SiMessage } from '../siProtocol.ts';
import { arr2cardNumber } from '../siProtocol.ts';
import { BaseSiCard } from '../SiCard/BaseSiCard.ts';
import { SIAC } from '../SiCard/types/SIAC.ts';
import { EventEmitter, type TypedEventEmitter } from '../utils/events.ts';
import type { ISerialTransport } from '../transport/ISerialTransport.ts';
import {
  BaseSiStation,
  FLAG_BITS_73,
  FLAG_BITS_74,
  STATION_CONFIG_OFFSETS,
  StationMode,
} from './BaseSiStation.ts';
import { SiTargetMultiplexer } from './SiTargetMultiplexer.ts';
import { assertMode, oneAtATime } from './readBackup.ts';
import { NakError, SendTimeoutError } from '../transport/errors.ts';
import type {
  ConnectionState,
  ISiMainStation,
  ReadCardsOptions,
  ReadoutSetup,
  SiMainStationEvents,
} from './ISiMainStation.ts';
import {
  parseStationSettings,
  readoutChanges,
  StationNeedsChangeError,
} from './stationSettings.ts';

// Side-effect imports: trigger registry population on BaseSiCard so
// detectFromMessage can dispatch SI5_DET / SI8_DET frames.
import '../SiCard/types/SiCard5.ts';
import '../SiCard/types/SiCard6.ts';
import '../SiCard/types/SiCard8.ts';
import '../SiCard/types/SiCard9.ts';
import '../SiCard/types/SiCard10.ts';
import '../SiCard/types/SiCard11.ts';
import '../SiCard/types/SIAC.ts';

/** A card command gets three tries, as SPORTident's library gives them
 * (SPORTident.Communication 2.59.0, simulated readout of fixture
 * siac-bench-001, 2026-10-18): each waits for its reply 2.5 s, 2.5 s, 2 s, and
 * a NAK is tried again 500 ms after it. */
const CARD_TRY_TIMEOUTS_MS = [2_500, 2_500, 2_000];

/** GET_SI8 / GET_SI6: the reply echoes the page or block asked for. */
const isPagedRead = (m: SiMessage): m is SiMessage & { command: number; parameters: number[] } =>
  m.mode === undefined && (m.command === proto.cmd.GET_SI8 || m.command === proto.cmd.GET_SI6);

/** A paged reply for another page than the one asked for. */
class StaleReplyError extends Error {
  constructor(asked: number, got: number | undefined) {
    super(`reply for page ${got} (asked for ${asked})`);
    this.name = 'StaleReplyError';
  }
}
const NAK_RETRY_MS = 500;

// Without EventEmitter's own on/once/off/emit, which take any listener.
export class SiMainStation
  extends (EventEmitter as new () => TypedEventEmitter<SiMainStationEvents> &
    Omit<EventEmitter, 'on' | 'once' | 'off' | 'emit'>)
  implements ISiMainStation
{
  private multiplexer: SiTargetMultiplexer;
  private station: BaseSiStation;
  private isClosed = false;
  /** From the start of readCards until the station is approved, and after one that
   * answered but was not approved: card detections are ignored. */
  private refused = false;
  /** The card whose read is in flight, if any. */
  private readingCard: BaseSiCard | undefined;
  /** The card read but not yet ACKed (with confirmReads: until confirm). A
   * new session (readCards) drops it: its confirm then sends nothing. */
  private unackedCard: BaseSiCard | undefined;
  /** One successful read per insertion within the same connected session;
   * after a process restart or reconnect (readCards) the card may be read
   * again. So a new detect of the card last read and ACKed only gets an ACK,
   * no read and no events, until SI_REM or another card; one of the card
   * being read is ignored. */
  private ackedCardNumber: number | undefined;
  /** Ends the wait before a NAK retry at once (the card left). */
  private cancelNakWait: (() => void) | undefined;

  private readonly confirmReads: boolean;
  /** Measure a SIAC's battery before reading its voltage. Off by default, as in
   * SPORTident Config+ (CONFIG-290) and MeOS: it writes to the card. */
  private readonly measureSiacBattery: boolean;

  constructor(
    transport: ISerialTransport,
    opts: { confirmReads?: boolean; measureSiacBattery?: boolean } = {}
  ) {
    super();
    this.confirmReads = opts.confirmReads ?? false;
    this.measureSiacBattery = opts.measureSiacBattery ?? false;
    this.multiplexer = new SiTargetMultiplexer(transport);
    this.station = new BaseSiStation({
      sendMessage: (msg, expected, timeout) => this.multiplexer.sendMessage(msg, expected, timeout),
    });
    this.multiplexer.on('message', (msg: SiMessage) => this._dispatchMessage(msg));
    this.multiplexer.on('frameError', (err: FrameError) => this.emit('frameError', err));
    this.multiplexer.on('close', () => {
      if (this.isClosed) return;
      this.isClosed = true;
      this._emitState('closed');
    });
  }

  /**
   * sendMessage passthrough (implements ISiStation) so callers / decoders that
   * hold an ISiStation reference can drive command-response without needing
   * the underlying multiplexer.
   */
  sendMessage(message: SiMessage, expectedResponses = 1, timeoutMs?: number): Promise<number[][]> {
    return this.multiplexer.sendMessage(message, expectedResponses, timeoutMs);
  }

  /**
   * Perform the BSM7/8 handshake and put the station into Readout mode.
   *
   * Step 1: SET_MS(0x4D) — claim Master mode. The multiplexer prepends WAKEUP
   * automatically.
   * Step 2: readInfo() — fetch 128-byte config blob via GET_SYS_VAL(0, 128).
   * Step 3: bit-aware merge into the in-memory config:
   *   - byte 0x71 (whole byte) = StationMode.Readout
   *   - byte 0x73: set BEEPS (bit 2) + FLASHES (bit 0). All other bits preserved.
   *   - The station code (0x72 + 0x73 bits 6:7) is left alone: readout doesn't
   *     need it, and it is persistent config the operator set.
   *   - byte 0x74: set EXT_PROTO (bit 0) + HANDSHAKE (bit 2); clear AUTO_SEND
   *     (bit 1). Other bits (sprint4ms, passwordOnly, stopOnFullBackup,
   *     autoReadout) are preserved so we don't silently change unrelated
   *     station behaviour.
   * Step 4: writeDiff(old, new) — send SET_SYS_VAL for each contiguous dirty
   * range. The station echoes the first byte of each write.
   *
   * Steps 3 and 4 only run with `{ reprogram: true }`. Without it, a station
   * that already reads out as above gets no write, and one that does not
   * rejects with StationNeedsChangeError (carrying its settings), unchanged.
   *
   * After this resolves, the station spontaneously emits SI5_DET / SI8_DET /
   * SI_REM frames; subscribers to 'cardInserted' / 'cardRead' / 'cardRemoved'
   * see them via the multiplexer's 'message' event path.
   *
   * Runs through oneAtATime, so it never switches the reader to direct mode in
   * the middle of a clock or coupled operation on this station.
   */
  readCards(opts: ReadCardsOptions = {}): Promise<ReadoutSetup> {
    // Read now: the call may wait in the queue, and the caller may reuse opts.
    const reprogram = opts.reprogram === true;
    return oneAtATime(this, () => this._readCards(reprogram));
  }

  private async _readCards(reprogram: boolean): Promise<ReadoutSetup> {
    this.ackedCardNumber = undefined;
    this.unackedCard = undefined;
    // No card handling until the station is approved: a read started during
    // the handshake could be reported or ACKed for a station that is then refused.
    this.refused = true;
    let answered = false;
    this._emitState('opening');
    try {
      // Step 1: SET_MS(0x4D) — Master mode handshake.
      const setMsResponses = await this.multiplexer.sendMessage({
        command: proto.cmd.SET_MS,
        parameters: [proto.P_MS_DIRECT],
      });
      // A reader that does not echo direct mode would pass the config writes
      // below to a station coupled on top of it.
      assertMode(setMsResponses[0], proto.P_MS_DIRECT);

      // Step 2: read 128-byte config blob.
      const oldConfig = await this.station.readInfo();
      answered = true;

      // Reading is free; a station that would need a change keeps its settings
      // unless the caller asked for the change.
      // A short answer would read as zeros and then be written over the station.
      if (oldConfig.length < 128) {
        throw new Error(
          `the station's configuration answer was ${oldConfig.length} bytes, not 128`
        );
      }
      const settings = parseStationSettings(oldConfig);
      const changes = readoutChanges(settings);
      if (changes.length > 0 && !reprogram) {
        throw new StationNeedsChangeError(settings, changes);
      }
      if (changes.length === 0) {
        this.refused = false;
        this._emitState('open');
        return { settings, changes, written: false };
      }

      // Step 3: build the new config (mutate copy in place). Bit-aware writes —
      // see BaseSiStation.STATION_CONFIG_OFFSETS for the wire layout rationale.
      const newConfig = oldConfig.slice();

      // MODE = Readout (0x05) → byte 0x71 (whole byte).
      newConfig[STATION_CONFIG_OFFSETS.MODE] = StationMode.Readout;

      // Byte 0x73: set BEEPS (bit 2) + FLASHES (bit 0); the code-high-bits stay.
      newConfig[STATION_CONFIG_OFFSETS.FLAG_BYTE_73] =
        newConfig[STATION_CONFIG_OFFSETS.FLAG_BYTE_73]! | FLAG_BITS_73.BEEPS | FLAG_BITS_73.FLASHES;

      // Byte 0x74: set EXT_PROTO (bit 0) + HANDSHAKE (bit 2); clear AUTO_SEND
      // (bit 1). All other bits preserved.
      newConfig[STATION_CONFIG_OFFSETS.FLAG_BYTE_74] =
        (newConfig[STATION_CONFIG_OFFSETS.FLAG_BYTE_74]! & ~FLAG_BITS_74.AUTO_SEND) |
        FLAG_BITS_74.EXT_PROTO |
        FLAG_BITS_74.HANDSHAKE;

      // Step 4: writeDiff — one SET_SYS_VAL per contiguous dirty range.
      await this.station.writeDiff(oldConfig, newConfig);

      this.refused = false;
      this._emitState('open');
      return { settings, changes, written: true };
    } catch (err) {
      // A station that never answered is as before; one that answered and was
      // not approved stays blocked until a call succeeds.
      if (!answered) this.refused = false;
      this._emitState('error');
      throw err;
    }
  }

  async close(): Promise<void> {
    if (this.isClosed) return;
    this.isClosed = true;
    try {
      await this.multiplexer.close();
    } finally {
      this._emitState('closed');
    }
  }

  // --- Message dispatch ----------------------------------------------------

  private _dispatchMessage(message: SiMessage): void {
    if (message.mode !== undefined) return;
    // A station not (yet) approved for readout is not read from or ACKed.
    if (this.refused) return;
    // SI_REM: card removed.
    if (message.command === proto.cmd.SI_REM) {
      this.ackedCardNumber = undefined;
      this.unackedCard = undefined;
      this._abortRead();
      // params layout matches SI5_DET / SI8_DET — bytes 3..5 carry the card number.
      const card = BaseSiCard.detectFromMessage({
        // Repackage SI_REM as if it were the matching detection command so we
        // can reuse arr2cardNumber via detectFromMessage. Easier: build the
        // card-number inline.
        command: proto.cmd.SI_REM,
        parameters: message.parameters,
      });
      // detectFromMessage returns undefined for SI_REM (only SI5_DET/SI8_DET
      // route through it), so fall through to a direct cardNumber decode.
      void card;
      const params = message.parameters;
      if (params.length >= 6) {
        // arr2cardNumber expects LSB-first; SI_REM params carry the card number
        // in params[3..5] as [high, mid, low].
        const cardnum = arr2cardNumber([params[5], params[4], params[3]]);
        if (cardnum !== undefined) {
          this.emit('cardRemoved', cardnum);
        }
      }
      return;
    }
    // SI5_DET / SI6_DET / SI8_DET: card inserted -> dispatch + read.
    if (
      message.command === proto.cmd.SI5_DET ||
      message.command === proto.cmd.SI6_DET ||
      message.command === proto.cmd.SI8_DET
    ) {
      const card = BaseSiCard.detectFromMessage(message);
      if (card && card.cardNumber === this.ackedCardNumber) {
        this.multiplexer
          .sendBareAck(() => this.ackedCardNumber === card.cardNumber)
          .catch((err: Error) => this.emit('error', err));
        return;
      }
      // Restarting would only lose the replies already on their way, or a
      // read already reported.
      if (
        card &&
        (card.cardNumber === this.readingCard?.cardNumber ||
          card.cardNumber === this.unackedCard?.cardNumber)
      ) {
        return;
      }
      this.ackedCardNumber = undefined;
      this.unackedCard = undefined;
      this._abortRead();
      if (!card) {
        this._emitUnsupported(message);
        return;
      }
      card.mainStation = {
        sendMessage: (msg, expected, timeout) => this._sendForCard(card, msg, expected, timeout),
      };
      if (this.measureSiacBattery && card instanceof SIAC) card.measureBattery = true;
      this.emit('cardInserted', card);
      this.readingCard = card;
      // Drive the typeSpecificRead chain; emit cardRead on success.
      //
      //
      // after a successful read we send a bare ACK (0x06) so the BSx reader
      // beeps and stops re-reporting the card. The ACK is fire-and-forget
      // via the multiplexer's no-response API — it does NOT travel through
      // sendMessage() because there's no expected response and we don't want
      // a timeout on it. We emit cardRead AFTER the ACK send promise
      // resolves so subscribers see the events in causal order
      // (cardInserted -> [card data on wire] -> [ACK on wire] -> cardRead).
      // With confirmReads, cardRead comes first and the ACK waits for confirm.
      // Once read, the card is unacked until the ACK is out: SI_REM or another
      // card drops it without failing other commands, as no card I/O is left.
      const ack = async (): Promise<void> => {
        // All pages came before the card left: report it, but no ACK, since
        // the station may already hold the next card.
        if (this.unackedCard !== card) return;
        // Checked again when the ACK's turn comes: it may wait behind a
        // draining write while the card leaves and the next one comes in.
        const sent = await this.multiplexer.sendBareAck(() => this.unackedCard === card);
        if (!sent || this.unackedCard !== card) return;
        this.unackedCard = undefined;
        this.ackedCardNumber = card.cardNumber;
      };
      let confirmed: Promise<void> | undefined;
      // A failed write may be tried again: the read is already reported. In
      // the default mode it is not, so the catch below drops the lock and the
      // next detect reads the card again.
      const confirm = (): Promise<void> =>
        (confirmed ??= ack().catch((err: Error) => {
          confirmed = undefined;
          throw err;
        }));
      card
        .read()
        .then(() => {
          if (this.readingCard !== card) return;
          this.readingCard = undefined;
          this.unackedCard = card;
        })
        .then(() => (this.confirmReads ? undefined : confirm()))
        .then(() => this.emit('cardRead', card, confirm))
        .catch((err: Error) => {
          if (this.readingCard === card) this.readingCard = undefined;
          if (this.unackedCard === card) this.unackedCard = undefined;
          // Forward as a frameError so subscribers see the failure.
          const fe: FrameError = {
            error_code: 'crc_mismatch',
            raw_bytes: [],
            bytes_consumed: 0,
          };
          void fe;
          // The NDJSON layer will translate read-failures into a typed
          // 'card_read_error' event; Phase 0 multiplexer just emits the underlying
          // Error so logs stay diagnostic.
          this.emit('error', err);
        });
      return;
    }
    // Other free-floating commands (autosend etc.) — Phase 4 territory.
  }

  /** A detection no registry takes: report it, send nothing. The number is
   * decoded as detectFromMessage does; the series byte is SI8_DET's only. */
  private _emitUnsupported(message: SiMessage): void {
    if (message.mode !== undefined || message.parameters.length < 6) return;
    const p = message.parameters;
    const cardNumber = arr2cardNumber([p[5], p[4], p[3]]);
    if (cardNumber === undefined) return;
    const seriesByte = message.command === proto.cmd.SI8_DET ? p[2] : undefined;
    this.emit('cardUnsupported', {
      cardNumber,
      command: message.command,
      ...(seriesByte !== undefined ? { seriesByte } : {}),
    });
  }

  /** A command of `card`'s read. A card that left the station sends nothing
   * more; a NAK or no reply while it is still there is tried again. */
  private async _sendForCard(
    card: BaseSiCard,
    message: SiMessage,
    expectedResponses?: number,
    timeoutMs?: number,
    attempt = 0
  ): Promise<number[][]> {
    if (this.readingCard !== card) throw new Error('card removed during read');
    try {
      const frames = await this.multiplexer.sendMessage(
        message,
        expectedResponses,
        timeoutMs ?? CARD_TRY_TIMEOUTS_MS[attempt]
      );
      // A late reply to an earlier, timed-out try pairs with this request but
      // carries another page/block ([cmd, len, cn1, cn0, page, ...]): ask again.
      if (isPagedRead(message) && frames[0]?.[4] !== message.parameters[0]) {
        throw new StaleReplyError(message.parameters[0]!, frames[0]?.[4]);
      }
      return frames;
    } catch (err) {
      // A write to the card (the battery measurement) is not repeated.
      const again =
        !(message.mode === undefined && message.command === proto.cmd.SET_SI8) &&
        (err instanceof NakError ||
          err instanceof SendTimeoutError ||
          err instanceof StaleReplyError);
      if (!again || attempt + 1 >= CARD_TRY_TIMEOUTS_MS.length || this.readingCard !== card) {
        throw err;
      }
      // The timeout already waited; a NAK came at once, so wait before trying.
      if (err instanceof NakError) await this._nakWait();
      return this._sendForCard(card, message, expectedResponses, timeoutMs, attempt + 1);
    }
  }

  /** NAK_RETRY_MS, ended early by SI_REM or another card. */
  private async _nakWait(): Promise<void> {
    await new Promise<void>((resolve) => {
      const timer = setTimeout(resolve, NAK_RETRY_MS);
      this.cancelNakWait = () => {
        clearTimeout(timer);
        resolve();
      };
    });
    this.cancelNakWait = undefined;
  }

  /** The card being read left the station (SI_REM, or a new card's DET): fail
   * its read now, so no reply meant for the next card is taken as its data. */
  private _abortRead(): void {
    if (this.readingCard) {
      this.readingCard = undefined;
      this.cancelNakWait?.();
      this.multiplexer._abortAllPendingSends('', new Error('card removed during read'));
    }
  }

  private _emitState(state: ConnectionState): void {
    this.emit('connectionChanged', state);
  }
}
