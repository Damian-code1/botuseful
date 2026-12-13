import { AudioPlayerStatus, createAudioPlayer, VoiceConnectionStatus } from '@discordjs/voice';
import { createTrackResource } from './sources.js';

const queues = new WeakMap();

export function musicFor(connection) {
  if (!connection) return;
  if (!queues.has(connection)) queues.set(connection, new MusicQueue(connection));
  return queues.get(connection);
}

// Discord has one voice connection per guild. A replacement connection starts fresh.
export class MusicQueue {
  pending = [];
  current = null;

  constructor(connection, load = createTrackResource, player = createAudioPlayer()) {
    this.load = load;
    this.player = player;
    connection.subscribe(player);
    connection.once(VoiceConnectionStatus.Destroyed, () => this.stop());
    player.on(AudioPlayerStatus.Playing, () => {
      if (!this.current) return;
      clearTimeout(this.current.timer);
      this.current.resolve('playing');
    });
    player.on(AudioPlayerStatus.Idle, () => this.finish('failed'));
    player.on('error', error => {
      console.error('Error de audio:', error.message);
      this.finish('failed');
    });
  }

  enqueue(track) {
    const position = this.current ? this.pending.length + 1 : 0;
    const entry = { track };
    const started = new Promise(resolve => {
      entry.resolve = resolve;
      this.pending.push(entry);
      if (!this.current) this.next();
    });
    return { position, started, entry };
  }

  async next() {
    const item = this.pending.shift();
    if (!item) return;
    this.current = item;
    item.controller = new AbortController();
    item.timer = setTimeout(() => this.finish('failed'), 45000);
    try {
      const resource = await this.load(item.track, item.controller.signal);
      if (this.current === item) this.player.play(resource);
    } catch (error) {
      if (this.current !== item) return;
      console.error('No se pudo cargar el tema:', error.message);
      item.error = error.message;
      this.finish('failed');
    }
  }

  finish(result) {
    if (!this.current) return;
    const item = this.current;
    // stop() may emit Idle synchronously. Detach the item before stopping.
    this.current = null;
    clearTimeout(item.timer);
    item.resolve(result);
    item.controller.abort();
    this.player.stop(true);
    this.next();
  }

  stop() {
    for (const item of this.pending.splice(0)) item.resolve('cancelled');
    this.finish('cancelled');
  }
}
