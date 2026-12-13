import {
  ChannelType,
  InteractionContextType,
  MessageFlags,
  SlashCommandBuilder,
} from 'discord.js';
import { entersState, getVoiceConnection, VoiceConnectionStatus } from '@discordjs/voice';
import { musicFor } from './music.js';
import { parseLink } from './sources.js';
import { panel } from './ui.js';
import { currentChannelId, joinChannel, leaveChannel } from './voice.js';
import { store } from './store.js';

const VOICE_CHANNEL_TYPES = [ChannelType.GuildVoice, ChannelType.GuildStageVoice];

function channelOption(description) {
  return (option) =>
    option
      .setName('channel')
      .setDescription(description)
      .addChannelTypes(...VOICE_CHANNEL_TYPES)
      .setRequired(true);
}

/** Editing a deferred ephemeral reply: it is already ephemeral, only V2 must be set. */
function asEdit(payload) {
  return { ...payload, flags: MessageFlags.IsComponentsV2 };
}

const join = {
  data: new SlashCommandBuilder()
    .setName('join')
    .setDescription('Hace que el bot entre a un canal de voz y se quede ahí')
    .setContexts(InteractionContextType.Guild)
    .addChannelOption(channelOption('Canal de voz al que entrar')),

  async execute(interaction) {
    const channel = interaction.options.getChannel('channel', true, VOICE_CHANNEL_TYPES);
    const previous = currentChannelId(interaction.guildId);

    if (previous === channel.id) {
      return interaction.reply(
        panel('info', 'Ya estoy aquí', `Ya estoy conectado en ${channel}.`),
      );
    }

    if (!channel.joinable) {
      return interaction.reply(
        panel(
          'error',
          'No puedo entrar',
          `No tengo permiso para conectarme a ${channel}, o el canal está lleno.`,
        ),
      );
    }

    await interaction.deferReply({ flags: MessageFlags.Ephemeral });

    try {
      await joinChannel(channel);
    } catch (error) {
      console.error('Error al conectar al canal de voz:', error);
      return interaction.editReply(
        asEdit(panel('error', 'Error de conexión', `No pude conectarme a ${channel}. Inténtalo de nuevo.`)),
      );
    }

    const moved = previous ? ` (me moví desde <#${previous}>)` : '';
    return interaction.editReply(
      asEdit(
        panel(
          'success',
          'Conectado',
          `Entré a ${channel}${moved}. Me quedaré aquí aunque no haya nadie, hasta que uses \`/leave\`.`,
        ),
      ),
    );
  },
};

const leave = {
  data: new SlashCommandBuilder()
    .setName('leave')
    .setDescription('Hace que el bot salga de un canal de voz')
    .setContexts(InteractionContextType.Guild)
    .addChannelOption(channelOption('Canal de voz del que salir')),

  async execute(interaction) {
    const channel = interaction.options.getChannel('channel', true, VOICE_CHANNEL_TYPES);
    // The saved channel counts too: the bot may be reconnecting to it right now.
    const savedChannelId = store.get(interaction.guildId)
      ?? getVoiceConnection(interaction.guildId)?.joinConfig.channelId;

    if (!savedChannelId) {
      return interaction.reply(
        panel('error', 'No estoy conectado', 'No estoy en ningún canal de voz de este servidor.'),
      );
    }

    if (savedChannelId !== channel.id) {
      return interaction.reply(
        panel(
          'error',
          'Canal incorrecto',
          `No estoy en ${channel}. Ahora mismo estoy en <#${savedChannelId}>.`,
        ),
      );
    }

    leaveChannel(interaction.guildId);
    return interaction.reply(panel('success', 'Desconectado', `Salí de ${channel}.`));
  },
};

function musicCommand(name, description) {
  return new SlashCommandBuilder()
    .setName(name)
    .setDescription(description)
    .setContexts(InteractionContextType.Guild);
}

function explainFailure(error) {
  const hint = /not a bot|sign in|cookies/i.test(error ?? '')
    ? 'YouTube está bloqueando la IP del servidor donde corre el bot.'
    : 'El enlace puede estar restringido o no disponible. Prueba con otro enlace público.';
  // Only the user who ran /play sees this, so the raw error helps them debug.
  return error ? `${hint}\n-# ${error.replaceAll('`', "'")}` : hint;
}

const play = {
  data: musicCommand('play', 'Reproduce una canción o la añade a la cola de tu canal de voz')
    .addStringOption(option => option.setName('link')
      .setDescription('Enlace HTTPS de YouTube, Spotify, SoundCloud, Apple Music, Deezer u otra fuente compatible')
      .setRequired(true).setMaxLength(2048)),

  async execute(interaction) {
    const channel = interaction.member.voice.channel;
    if (channel?.type !== ChannelType.GuildVoice) {
      return interaction.reply(panel('info', 'Entra a un canal de voz', 'Únete a un canal de voz normal y vuelve a usar `/play`.'));
    }
    const track = parseLink(interaction.options.getString('link', true));
    if (!track) {
      return interaction.reply(panel('error', 'Enlace no compatible',
        'Usa el enlace HTTPS de una canción individual de YouTube, Spotify, SoundCloud, Apple Music, Deezer, Bandcamp, Vimeo, Mixcloud, Dailymotion, Twitch o TikTok.'));
    }
    if (!channel.speakable) {
      return interaction.reply(panel('error', 'No puedo hablar', `Necesito el permiso **Hablar** en ${channel}.`));
    }

    await interaction.deferReply({ flags: MessageFlags.Ephemeral });
    const reply = (...args) => interaction.editReply(asEdit(panel(...args)));
    let connection = getVoiceConnection(interaction.guildId);
    if (connection && connection.joinConfig.channelId !== channel.id) {
      return reply('info', 'Estoy en otro canal', `Únete a <#${connection.joinConfig.channelId}> o usa \`/join\` para moverme.`);
    }
    if (!connection && !channel.joinable) {
      return reply('error', 'No puedo entrar', `Revisa el permiso **Conectar** y el límite de usuarios de ${channel}.`);
    }
    try {
      connection = connection
        ? await entersState(connection, VoiceConnectionStatus.Ready, 20000)
        : await joinChannel(channel);
    } catch {
      return reply('error', 'Error de conexión', `No pude conectarme a ${channel}.`);
    }
    if (connection.joinConfig.channelId !== channel.id || connection.state.status !== VoiceConnectionStatus.Ready) {
      return reply('error', 'Cambió el canal', 'Vuelve a usar `/play` en el canal del bot.');
    }
    const queue = musicFor(connection);
    if (queue.pending.length >= 30) return reply('info', 'Cola llena', 'Ya hay 30 canciones en espera.');
    const { position, started, entry } = queue.enqueue(track);
    const source = track.id ? `Búsqueda en YouTube a partir de ${track.provider}` : track.provider;
    if (position) {
      await reply('success', 'En cola', `${source} · Posición **${position}** en ${channel}.`);
    }
    const status = await started;
    if (position && status !== 'failed') return;
    if (status === 'cancelled') return reply('info', 'Cancelado', 'Se canceló la reproducción.');
    if (status === 'failed') {
      // Queued tracks may start after Discord expires the interaction.
      return reply('error', 'No pude reproducir el tema', `${source}. ${explainFailure(entry.error)}`)
        .catch(error => console.warn('No pude actualizar /play:', error.message));
    }
    return reply('success', 'Reproduciendo', `${source} en ${channel}. Usa \`/skip\` para saltar o \`/stop\` para vaciar la cola.`);
  },
};

function control(name, description, action) {
  return {
    data: musicCommand(name, description),
    execute(interaction) {
      const connection = getVoiceConnection(interaction.guildId);
      if (!connection || interaction.member.voice.channelId !== connection.joinConfig.channelId) {
        return interaction.reply(panel('info', 'Canal de voz', 'Debes estar en el mismo canal de voz que el bot.'));
      }
      const queue = musicFor(connection);
      if (!queue.current) return interaction.reply(panel('info', 'Cola vacía', 'Usa `/play` para poner música.'));
      return interaction.reply(panel('info', 'Música', action(queue)));
    },
  };
}

const controls = [
  control('skip', 'Salta la canción actual', queue => {
    queue.finish('cancelled');
    return 'Salté la canción.';
  }),
  control('stop', 'Detiene la música y vacía la cola', queue => {
    queue.stop();
    return 'Detuve la música y vacié la cola. Sigo en el canal.';
  }),
  control('pause', 'Pausa la canción actual', queue =>
    queue.player.pause() ? 'Música en pausa.' : 'No hay una canción sonando ahora.'),
  control('resume', 'Reanuda la canción en pausa', queue =>
    queue.player.unpause() ? 'Reproducción reanudada.' : 'La música no está en pausa.'),
];

export const commands = new Map([join, leave, play, ...controls].map(command => [command.data.name, command]));
