// Authored for lool. Not ported from upstream.
//
// Reader BT client: card in/out and the minimal readout over a GATT link that
// an adapter provides (Web Bluetooth, a native BLE plugin, a test fake). The
// adapter connects, requests the MTU and finds the characteristics by UUID;
// this class only writes and listens. No Node APIs.

import {
  decodeCardState,
  decodeReadout,
  encodeMessage,
  FEEDBACK,
  isSiacNumber,
  READER_BT_MSG,
  READER_BT_UUID,
  Reassembler,
  splitMessage,
  type ReaderBtReadout,
} from './messages.ts';

/** What the client needs from a connected Reader BT. */
export interface GattLink {
  /** Write With Response to a characteristic. The client waits for each write
   * to settle before the next, so the promise must settle (reject it when the
   * link drops). */
  write(characteristic: string, bytes: Uint8Array): Promise<void>;
  /** Subscribe to notifications (not indications) of a characteristic. */
  subscribe(characteristic: string, onValue: (bytes: Uint8Array) => void): Promise<void>;
  onDisconnect(listener: () => void): void;
}

/** Plays the feedback for a read, once, while its card is still in: after the
 * card is out or the connection dropped it plays nothing. A pending or
 * successful call is shared; after a rejection (the write failed) it can be
 * called again. */
export type ConfirmRead = (type?: keyof typeof FEEDBACK) => Promise<void>;

export interface ReaderBtEvents {
  cardInserted: (cardNumber: number) => void;
  cardRead: (readout: ReaderBtReadout, confirm: ConfirmRead) => void;
  cardRemoved: (cardNumber: number) => void;
  error: (err: Error) => void;
}

type Listeners = { [E in keyof ReaderBtEvents]: Set<ReaderBtEvents[E]> };

/** The readout asked for a card: complete for a SIAC, for its battery data. */
const readoutRequest = (cardNumber: number): number =>
  isSiacNumber(cardNumber) ? READER_BT_MSG.cardReadoutComplete : READER_BT_MSG.cardReadoutMinimal;

const feedbackMessage = (type: keyof typeof FEEDBACK): Uint8Array =>
  encodeMessage(READER_BT_MSG.feedback, [FEEDBACK[type]]);

/**
 * Pull model: on a card in, request the readout (complete for a SIAC, for its
 * battery data, with the owner data zeroed; minimal otherwise); on its reply, emit
 * cardRead and play the OK feedback (in readout mode the reader plays none
 * itself). A card out before the reply drops the read: a later reply for that
 * card is ignored and gets no feedback. A request names no card and a reply
 * carries the number of the card the reader read, so a reply is used only if
 * its type is the one asked for that card. If the same card goes back in
 * before the old reply has come, that reply is used for the new insertion:
 * it holds the same card's data. One read per insertion.
 *
 * With `confirmReads`, the feedback waits until the cardRead listener calls
 * `confirm`, so an app that stores the read first beeps only once it is saved.
 * The reader sets no time limit; without a confirm it stays silent, and the
 * card is read again when it goes back in. A confirm after the card is out
 * plays nothing: the feedback carries no card number, so it would sound for
 * the next card.
 */
export class ReaderBt {
  private readonly link: GattLink;
  private readonly confirmReads: boolean;
  private readonly listeners: Listeners = {
    cardInserted: new Set(),
    cardRead: new Set(),
    cardRemoved: new Set(),
    error: new Set(),
  };
  private readonly reassembler = new Reassembler();
  /** The card in the reader, from its card in to its card out; `read` once its
   * readout came. A new object per insertion, so a late callback can tell
   * whether its insertion is still the current one. */
  private current: { cardNumber: number; read: boolean } | undefined;
  /** The last queued write: writes go one at a time, as a platform may reject
   * a GATT operation while another one is in progress. */
  private writes: Promise<unknown> = Promise.resolve();

  constructor(link: GattLink, opts: { confirmReads?: boolean } = {}) {
    this.link = link;
    this.confirmReads = opts.confirmReads ?? false;
  }

  async start(): Promise<void> {
    this.link.onDisconnect(() => this.reset());
    // Card data first: a card in requests a readout at once, and its reply needs a listener.
    await this.link.subscribe(READER_BT_UUID.cardData, (b) => this.onCardData(b));
    await this.link.subscribe(READER_BT_UUID.cardState, (b) => this.onCardState(b));
  }

  on<E extends keyof ReaderBtEvents>(event: E, listener: ReaderBtEvents[E]): this {
    this.listeners[event].add(listener);
    return this;
  }

  off<E extends keyof ReaderBtEvents>(event: E, listener: ReaderBtEvents[E]): this {
    this.listeners[event].delete(listener);
    return this;
  }

  /** Flash and beep: ok (two short) or error (four short). */
  feedback(type: keyof typeof FEEDBACK): Promise<void> {
    return this.send(feedbackMessage(type));
  }

  /** Queues a write to card data; skipped if `wanted` is false when its turn comes. */
  private send(bytes: Uint8Array, wanted = () => true): Promise<void> {
    const turn = this.writes.then(() =>
      wanted() ? this.link.write(READER_BT_UUID.cardData, bytes) : undefined
    );
    this.writes = turn.catch(() => undefined);
    return turn;
  }

  private emit<E extends keyof ReaderBtEvents>(event: E, ...args: Parameters<ReaderBtEvents[E]>) {
    for (const l of this.listeners[event]) (l as (...a: typeof args) => void)(...args);
  }

  private reset(): void {
    this.reassembler.reset();
    this.current = undefined;
    this.writes = Promise.resolve();
  }

  private onCardState(bytes: Uint8Array): void {
    let state;
    try {
      const { id, payload } = splitMessage(bytes);
      if (id !== READER_BT_MSG.cardStateChange) return;
      state = decodeCardState(payload);
    } catch (err) {
      this.emit('error', err as Error);
      return;
    }
    const { cardNumber, inserted } = state;
    if (!inserted) {
      if (this.current?.cardNumber === cardNumber) this.current = undefined;
      this.emit('cardRemoved', cardNumber);
      return;
    }
    if (this.current?.cardNumber === cardNumber) return;
    const insertion = (this.current = { cardNumber, read: false });
    this.emit('cardInserted', cardNumber);
    // Not sent once the card is out: the request names no card, so the reader
    // would read the next one.
    this.send(encodeMessage(readoutRequest(cardNumber)), () => this.current === insertion).catch(
      (err: Error) => {
        if (this.current === insertion) this.current = undefined;
        this.emit('error', err);
      }
    );
  }

  private onCardData(bytes: Uint8Array): void {
    const result = this.reassembler.push(bytes);
    if (result === null) return;
    if ('error' in result) {
      this.emit('error', new Error(`Reader BT: ${result.error}`));
      return;
    }
    let readout: ReaderBtReadout;
    try {
      readout = decodeReadout(result.message);
    } catch (err) {
      this.emit('error', err as Error);
      return;
    }
    // A reply for a card that was pulled, or never requested, is not used; nor
    // one of another type: it answers an earlier card's request, read from this card.
    const insertion = this.current;
    if (insertion?.cardNumber !== readout.cardNumber || insertion.read) return;
    if (splitMessage(result.message).id !== readoutRequest(readout.cardNumber)) return;
    insertion.read = true;
    let sent: Promise<void> | undefined;
    const confirm: ConfirmRead = (type = 'ok') =>
      (sent ??= this.send(feedbackMessage(type), () => this.current === insertion).catch(
        (err: Error) => {
          sent = undefined;
          throw err;
        }
      ));
    this.emit('cardRead', readout, confirm);
    if (!this.confirmReads) confirm().catch((err: Error) => this.emit('error', err));
  }
}
