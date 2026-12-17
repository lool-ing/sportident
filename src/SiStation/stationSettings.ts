// Authored for lool. Not ported from upstream.
// What a station is set to, read from its 128-byte config, and what readout
// would change. Reading changes nothing: SiMainStation.readCards writes only
// when the caller asks (see its `reprogram` option).

import {
  FLAG_BITS_73,
  FLAG_BITS_74,
  STATION_CONFIG_OFFSETS,
  StationMode,
} from './BaseSiStation.ts';

/** A station's current settings. `mode` is the raw byte 0x71 (see StationMode). */
export interface StationSettings {
  serial: number;
  code: number;
  mode: number;
  beeps: boolean;
  flashes: boolean;
  extendedProtocol: boolean;
  handshake: boolean;
  autosend: boolean;
}

/** The settings readout wants; a station that differs in one of these has to be changed. */
export const READOUT_SETTINGS = {
  mode: StationMode.Readout,
  beeps: true,
  flashes: true,
  extendedProtocol: true,
  handshake: true,
  autosend: false,
} as const;

export type ReadoutSettingName = keyof typeof READOUT_SETTINGS;

export const parseStationSettings = (config: number[]): StationSettings => {
  const b = (offset: number): number => config[offset] ?? 0;
  const { offset } = STATION_CONFIG_OFFSETS.SERIAL_NUMBER;
  const flags73 = b(STATION_CONFIG_OFFSETS.FLAG_BYTE_73);
  const flags74 = b(STATION_CONFIG_OFFSETS.FLAG_BYTE_74);
  return {
    serial:
      ((b(offset) << 24) | (b(offset + 1) << 16) | (b(offset + 2) << 8) | b(offset + 3)) >>> 0,
    code:
      b(STATION_CONFIG_OFFSETS.CODE_LOW) | (((flags73 & FLAG_BITS_73.CODE_HIGH_MASK) >> 6) << 8),
    mode: b(STATION_CONFIG_OFFSETS.MODE),
    beeps: (flags73 & FLAG_BITS_73.BEEPS) !== 0,
    flashes: (flags73 & FLAG_BITS_73.FLASHES) !== 0,
    extendedProtocol: (flags74 & FLAG_BITS_74.EXT_PROTO) !== 0,
    handshake: (flags74 & FLAG_BITS_74.HANDSHAKE) !== 0,
    autosend: (flags74 & FLAG_BITS_74.AUTO_SEND) !== 0,
  };
};

/** The settings readout would change, in a fixed order; empty for a station already set for readout. */
export const readoutChanges = (settings: StationSettings): ReadoutSettingName[] =>
  (Object.keys(READOUT_SETTINGS) as ReadoutSettingName[]).filter(
    (name) => settings[name] !== READOUT_SETTINGS[name]
  );

/** The station cannot read out as it is set, and the caller did not ask for it to be changed. */
export class StationNeedsChangeError extends Error {
  readonly settings: StationSettings;
  readonly changes: ReadoutSettingName[];
  constructor(settings: StationSettings, changes: ReadoutSettingName[]) {
    super(
      `station ${settings.serial} (mode 0x${settings.mode.toString(16).padStart(2, '0')}) ` +
        `cannot read out without a change to: ${changes.join(', ')}. ` +
        'Nothing was written; ask for the change with { reprogram: true } (lool-readout --reprogram).'
    );
    this.settings = settings;
    this.changes = changes;
    this.name = 'StationNeedsChangeError';
  }
}
