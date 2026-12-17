// Ported from allestuetsmerweh/sportident.js — packages/sportident/src/SiStation/ISiMainStation.ts
// Upstream: https://github.com/allestuetsmerweh/sportident.js (MIT License)
// Local modifications: trimmed to the Phase 0 surface — readCards() + close()
// + the SiMainStation event surface (cardInserted/cardRead/cardRemoved/
// frameError/connectionChanged), cardRead with a confirm. Dropped CoupledSiStation / autosend hooks.
// See NOTICE.md for cumulative attribution.

import type { BaseSiCard } from '../SiCard/BaseSiCard.ts';
import type { FrameError } from '../siProtocol.ts';
import type { ISiStation } from './ISiStation.ts';
import type { ReadoutSettingName, StationSettings } from './stationSettings.ts';

export type ConnectionState = 'opening' | 'open' | 'closed' | 'error';

/** A card detection whose number no supported card type covers. Not read, not
 * ACKed; `seriesByte` is SI8_DET's params[2]. */
export interface UnsupportedCard {
  cardNumber: number;
  command: number;
  seriesByte?: number;
}

/** The card events are methods, so a listener for a card subclass still fits. */
export type SiMainStationEvents = {
  cardInserted(card: BaseSiCard): void;
  /** `confirm` sends the ACK (the station's beep), once; if it rejects (the
   * write failed) it can be called again. With confirmReads the read waits
   * for it, otherwise it is already sent. */
  cardRead(card: BaseSiCard, confirm: () => Promise<void>): void;
  cardRemoved: (cardNumber: number) => void;
  cardUnsupported: (card: UnsupportedCard) => void;
  frameError: (err: FrameError) => void;
  connectionChanged: (state: ConnectionState) => void;
  error: (err: Error) => void;
};

export interface ReadCardsOptions {
  /** Let readCards change the station's settings to what readout needs. Off by
   * default: a station that cannot read out as it is makes readCards reject
   * with StationNeedsChangeError and nothing is written. */
  reprogram?: boolean;
}

/** What readCards found and did. `changes` is what readout needed changed. */
export interface ReadoutSetup {
  /** The station's settings as read, before any change. */
  settings: StationSettings;
  changes: ReadoutSettingName[];
  /** Whether settings were written (only with `reprogram`, and only if `changes` is not empty). */
  written: boolean;
}

export interface ISiMainStation extends ISiStation {
  readCards(opts?: ReadCardsOptions): Promise<ReadoutSetup>;
  close(): Promise<void>;
}
