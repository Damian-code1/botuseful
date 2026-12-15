import { EventEmitter } from 'node:events';
import { AudioPlayerStatus, createAudioPlayer, VoiceConnectionStatus } from '@discordjs/voice';
import { createTrackResource } from './sources.js';

export const MAX_QUEUE = 100;
const HISTORY_SIZE = 20;
const LOAD_TIMEOUT = 60_000;
// A song that stops this long before its end was cut off, not finished.
const CUT_MARGIN = 10_000;
const MAX_RESUMES = 3;

const queues = new WeakMap();

export function musicFor(connection) {
  if (!connection) return;
  if (!queues.has(connection)) queues.set(connection, new MusicQueue(connection));
  return queues.get(connection);
}

function entry(track, requester, extra = {}) {
  const item = { track, requester, ...extra };
  item.started = new Promise(resolve => { item.resolve = resolve; });
  return item;
}

/**
 * One queue per voice connection (Discord allows one per guild). A replacement connection
 * starts fresh.
 *
 * Events: 'start' (item) when a track begins playing, 'trackError' (item) when one fails,
 * 'empty' (last item) when the queue runs out on its own.
 */
export class MusicQueue extends EventEmitter {
  pending = [];
  history = [];
  current = null;
  /** @type {'off' | 'track' | 'queue'} */
  loop = 'off';
  volume = 100;

  constructor(connection, load = createTrackResource, player = createAudioPlayer()) {
    super();
    this.load = load;
    this.player = player;
    connection.subscribe?.(player);
    connection.once(VoiceConnectionStatus.Destroyed, () => this.stop());

    player.on(AudioPlayerStatus.Playing, () => {
      const item = this.current;
      // Unpausing and seeking also emit Playing: announce each item only once.
      if (!item || item.playing) return;
      item.playing = true;
      clearTimeout(item.timer);
      item.resolve('playing');
      this.emit('start', item);
    });
    player.on(AudioPlayerStatus.Idle, (oldState) => {
      // Only the resource of the current item ending means "the song finished".
      if (this.current && oldState.resource && oldState.resource === this.current.resource) {
        this.finishOrResume();
      }
    });
    player.on('error', error => {
      console.error('Error de audio:', error.message);
      if (this.current) this.current.error ??= error.message;
    });
  }

  get paused() {
    return [AudioPlayerStatus.Paused, AudioPlayerStatus.AutoPaused].includes(this.player.state.status);
  }

  /** Milliseconds played of the current track. */
  get elapsed() {
    const item = this.current;
    if (!item) return 0;
    return (item.seek ?? 0) + (item.resource?.playbackDuration ?? 0);
  }

  get size() {
    return this.pending.length + (this.current ? 1 : 0);
  }

  /**
   * Adds tracks to the end of the queue, or right after the current one with `next`.
   * @returns {{ items: object[], position: number }} position 0 = starts right now.
   */
  enqueue(tracks, requester, { next = false } = {}) {
    const items = [tracks].flat().map(track => entry(track, requester));
    const position = !this.current ? 0 : next ? 1 : this.pending.length + 1;
    if (next) this.pending.unshift(...items);
    else this.pending.push(...items);
    if (!this.current) this.next();
    return { items, position };
  }

  next() {
    if (this.current) return;
    const item = this.pending.shift();
    if (!item) return;
    this.current = item;
    item.timer = setTimeout(() => {
      if (this.current !== item) return;
      item.error ??= 'La canción tardó demasiado en cargar';
      this.advance('failed');
    }, LOAD_TIMEOUT);
    this.startItem(item);
  }

  async startItem(item) {
    const controller = new AbortController();
    item.controller = controller;
    item.seek = 0;
    try {
      const resource = await this.load(item.track, controller.signal, { volume: this.volume });
      if (this.current !== item || controller.signal.aborted) return;
      item.resource = resource;
      this.player.play(resource);
    } catch (error) {
      if (this.current !== item || controller.signal.aborted) return;
      console.error('No se pudo cargar el tema:', error.message);
      item.error = error.message;
      this.advance('failed');
    }
  }

  /** The audio ran out: the song finished, or the download was cut and continues from there. */
  async finishOrResume() {
    const item = this.current;
    const { duration, live } = item.track;
    const position = this.elapsed;
    item.resumes ??= 0;
    if (live || !duration || position >= duration * 1000 - CUT_MARGIN || item.resumes >= MAX_RESUMES) {
      this.advance('ended');
      return;
    }
    item.resumes++;
    console.warn(`"${item.track.title}" se cortó en ${Math.round(position / 1000)}s de ${duration}s; la retomo.`);
    item.track.info = null; // Look up a new stream URL.
    try {
      await this.restart(position);
    } catch (error) {
      if (this.current !== item) return;
      item.error = error.message;
      this.advance('failed');
    }
  }

  /**
   * Ends the current track and moves on.
   * @param {'ended' | 'skipped' | 'failed' | 'cancelled'} result
   */
  advance(result, { quiet = false } = {}) {
    const item = this.current;
    if (!item) return;
    this.current = null;
    clearTimeout(item.timer);
    // No-op if it already started ('playing'); a track skipped while loading never played.
    item.resolve(result === 'failed' ? 'failed' : 'cancelled');
    item.controller?.abort();
    item.resource = null;
    this.player.stop(true);

    if (result === 'failed') this.emit('trackError', item);
    if (result === 'ended' || result === 'skipped') {
      this.history.push(item);
      if (this.history.length > HISTORY_SIZE) this.history.shift();
      if (result === 'ended' && this.loop === 'track') {
        // Same song again: keep the existing "now playing" message.
        this.pending.unshift(entry(item.track, item.requester, { repeat: true }));
      } else if (this.loop === 'queue') {
        this.pending.push(entry(item.track, item.requester));
      }
    }

    if (!this.pending.length && !quiet && result !== 'cancelled') this.emit('empty', item);
    this.next();
  }

  /** Re-creates the current stream at another position or volume without a gap. */
  async restart(seek = this.elapsed) {
    const item = this.current;
    if (!item?.resource) return false;
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(new Error('La canción tardó demasiado en cargar')), LOAD_TIMEOUT);
    try {
      const resource = await this.load(item.track, controller.signal, { seek, volume: this.volume });
      if (this.current !== item) {
        controller.abort();
        return false;
      }
      const old = item.controller;
      item.controller = controller;
      item.resource = resource;
      item.seek = seek;
      const wasPaused = this.paused;
      this.player.play(resource);
      if (wasPaused) this.player.pause();
      old?.abort();
      return true;
    } finally {
      clearTimeout(timer);
    }
  }

  skip() {
    if (!this.current) return false;
    this.advance('skipped');
    return true;
  }

  /** Jumps to a 1-based queue position. */
  skipTo(position) {
    if (position < 1 || position > this.pending.length) return false;
    const skipped = this.pending.splice(0, position - 1);
    if (this.loop === 'queue') this.pending.push(...skipped.map(item => entry(item.track, item.requester)));
    else for (const item of skipped) item.resolve('cancelled');
    if (this.current) this.advance('skipped');
    else this.next();
    return true;
  }

  /** Plays the previous track again; the current one goes back to the front of the queue. */
  previous() {
    const last = this.history.pop();
    if (!last) return false;
    const current = this.current;
    if (current) this.pending.unshift(entry(current.track, current.requester));
    this.pending.unshift(entry(last.track, last.requester));
    if (current) this.advance('cancelled', { quiet: true });
    else this.next();
    return true;
  }

  stop() {
    for (const item of this.pending.splice(0)) item.resolve('cancelled');
    this.advance('cancelled');
  }

  clear() {
    const removed = this.pending.splice(0);
    for (const item of removed) item.resolve('cancelled');
    return removed.length;
  }

  /** Removes a 1-based queue position and returns the removed item. */
  remove(position) {
    if (position < 1 || position > this.pending.length) return null;
    const [item] = this.pending.splice(position - 1, 1);
    item.resolve('cancelled');
    return item;
  }

  move(from, to) {
    const length = this.pending.length;
    if (from < 1 || from > length || to < 1 || to > length) return null;
    const [item] = this.pending.splice(from - 1, 1);
    this.pending.splice(to - 1, 0, item);
    return item;
  }

  shuffle() {
    const items = this.pending;
    for (let i = items.length - 1; i > 0; i--) {
      const j = Math.floor(Math.random() * (i + 1));
      [items[i], items[j]] = [items[j], items[i]];
    }
    return items.length;
  }
}
