import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';

// Remembers which voice channel the bot should stay in, per server: { guildId: channelId }
const FILE = resolve(process.env.STATE_FILE || 'data/voice-state.json');

function load() {
  try {
    return new Map(Object.entries(JSON.parse(readFileSync(FILE, 'utf8'))));
  } catch {
    return new Map();
  }
}

const channels = load();

function save() {
  try {
    mkdirSync(dirname(FILE), { recursive: true });
    writeFileSync(FILE, JSON.stringify(Object.fromEntries(channels), null, 2));
  } catch (error) {
    console.error('No se pudo guardar el estado de voz:', error);
  }
}

export const store = {
  get: (guildId) => channels.get(guildId),
  has: (guildId) => channels.has(guildId),
  entries: () => [...channels.entries()],
  set(guildId, channelId) {
    if (channels.get(guildId) === channelId) return;
    channels.set(guildId, channelId);
    save();
  },
  delete(guildId) {
    if (channels.delete(guildId)) save();
  },
};
