import {
  entersState,
  getVoiceConnection,
  joinVoiceChannel,
  VoiceConnectionStatus,
} from '@discordjs/voice';
import { store } from './store.js';

const RETRY_DELAY = 10_000;
const NOT_JOINABLE_DELAY = 60_000;
const GONE_ERROR_CODES = new Set([10003, 10004, 50001]); // Unknown Channel, Unknown Guild, Missing Access

const retryTimers = new Map();
const watched = new WeakSet();

/**
 * Keeps the bot in its saved channel forever: it never leaves on its own (empty channel,
 * dropped connection, being disconnected by someone). Only /leave removes the saved channel.
 */
function watch(connection, client) {
  const { guildId } = connection.joinConfig;

  connection.on(VoiceConnectionStatus.Disconnected, async () => {
    try {
      // Short drop or being moved: the library recovers by itself.
      await Promise.race([
        entersState(connection, VoiceConnectionStatus.Signalling, 5_000),
        entersState(connection, VoiceConnectionStatus.Connecting, 5_000),
      ]);
    } catch {
      if (connection.state.status === VoiceConnectionStatus.Disconnected) connection.destroy();
    }
  });

  connection.on(VoiceConnectionStatus.Destroyed, () => {
    if (store.has(guildId)) {
      console.log(`Conexión de voz perdida en ${guildId}, reconectando...`);
      scheduleRejoin(client, guildId, RETRY_DELAY);
    }
  });

  // If someone moves the bot, stay in the new channel from then on.
  connection.on(VoiceConnectionStatus.Ready, () => {
    const { channelId } = connection.joinConfig;
    if (channelId && store.has(guildId)) store.set(guildId, channelId);
  });
}

async function open(channel) {
  const connection = joinVoiceChannel({
    channelId: channel.id,
    guildId: channel.guild.id,
    adapterCreator: channel.guild.voiceAdapterCreator,
    selfDeaf: true,
  });

  if (!watched.has(connection)) {
    watched.add(connection);
    watch(connection, channel.client);
  }

  await entersState(connection, VoiceConnectionStatus.Ready, 20_000);
  return connection;
}

/** Joins (or moves to) a channel and remembers it. Throws if the connection fails. */
export async function joinChannel(channel) {
  store.set(channel.guild.id, channel.id);
  try {
    return await open(channel);
  } catch (error) {
    // A failed /join should not keep retrying in the background.
    store.delete(channel.guild.id);
    getVoiceConnection(channel.guild.id)?.destroy();
    throw error;
  }
}

/** Leaves the voice channel for good (until the next /join). */
export function leaveChannel(guildId) {
  store.delete(guildId);
  clearTimeout(retryTimers.get(guildId));
  retryTimers.delete(guildId);
  getVoiceConnection(guildId)?.destroy();
}

export function currentChannelId(guildId) {
  const connection = getVoiceConnection(guildId);
  return connection?.state.status === VoiceConnectionStatus.Ready
    ? connection.joinConfig.channelId
    : null;
}

function scheduleRejoin(client, guildId, delay) {
  if (retryTimers.has(guildId)) return;

  const timer = setTimeout(async () => {
    retryTimers.delete(guildId);
    const channelId = store.get(guildId);
    if (!channelId || getVoiceConnection(guildId)) return;

    let channel;
    try {
      channel = await client.channels.fetch(channelId);
    } catch (error) {
      if (GONE_ERROR_CODES.has(error.code)) {
        console.log(`El canal ${channelId} ya no existe o no tengo acceso; dejo de reconectar.`);
        store.delete(guildId);
      } else {
        scheduleRejoin(client, guildId, RETRY_DELAY);
      }
      return;
    }

    if (!channel?.isVoiceBased()) {
      store.delete(guildId);
      return;
    }

    if (!channel.joinable) {
      console.log(`No puedo entrar a ${channel.name} ahora mismo (permisos o lleno); reintento en 1 min.`);
      scheduleRejoin(client, guildId, NOT_JOINABLE_DELAY);
      return;
    }

    try {
      await open(channel);
      console.log(`Conectado a ${channel.name} (${channel.guild.name})`);
    } catch (error) {
      console.error(`No pude reconectar a ${channel.name}:`, error.message);
      // destroy() triggers the Destroyed handler, which schedules the next attempt.
      getVoiceConnection(guildId)?.destroy();
    }
  }, delay);

  retryTimers.set(guildId, timer);
}

/** On startup: rejoin every saved channel (plus VOICE_CHANNEL_ID from the env, if set). */
export async function restoreChannels(client) {
  const envChannelId = process.env.VOICE_CHANNEL_ID?.trim();
  if (envChannelId) {
    try {
      const channel = await client.channels.fetch(envChannelId);
      if (channel?.isVoiceBased() && !store.has(channel.guild.id)) {
        store.set(channel.guild.id, channel.id);
      }
    } catch (error) {
      console.error(`VOICE_CHANNEL_ID (${envChannelId}) no es válido:`, error.message);
    }
  }

  for (const [guildId] of store.entries()) {
    scheduleRejoin(client, guildId, 0);
  }
}
