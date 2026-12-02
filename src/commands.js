import {
  ChannelType,
  InteractionContextType,
  MessageFlags,
  SlashCommandBuilder,
} from 'discord.js';
import {
  entersState,
  getVoiceConnection,
  joinVoiceChannel,
  VoiceConnectionStatus,
} from '@discordjs/voice';
import { panel } from './ui.js';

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

/** Reconnects on short drops; tears the connection down if it is really gone. */
function watchConnection(connection) {
  connection.on(VoiceConnectionStatus.Disconnected, async () => {
    try {
      await Promise.race([
        entersState(connection, VoiceConnectionStatus.Signalling, 5_000),
        entersState(connection, VoiceConnectionStatus.Connecting, 5_000),
      ]);
    } catch {
      connection.destroy();
    }
  });
}

const join = {
  data: new SlashCommandBuilder()
    .setName('join')
    .setDescription('Hace que el bot entre a un canal de voz')
    .setContexts(InteractionContextType.Guild)
    .addChannelOption(channelOption('Canal de voz al que entrar')),

  async execute(interaction) {
    const channel = interaction.options.getChannel('channel', true, VOICE_CHANNEL_TYPES);
    const current = getVoiceConnection(interaction.guildId);

    if (current?.joinConfig.channelId === channel.id) {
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

    const connection = joinVoiceChannel({
      channelId: channel.id,
      guildId: channel.guild.id,
      adapterCreator: channel.guild.voiceAdapterCreator,
      selfDeaf: true,
    });

    try {
      await entersState(connection, VoiceConnectionStatus.Ready, 20_000);
    } catch (error) {
      console.error('Error al conectar al canal de voz:', error);
      connection.destroy();
      return interaction.editReply(
        asEdit(panel('error', 'Error de conexión', `No pude conectarme a ${channel}. Inténtalo de nuevo.`)),
      );
    }

    if (connection.listenerCount(VoiceConnectionStatus.Disconnected) === 0) {
      watchConnection(connection);
    }

    const moved = current ? ' (me moví desde otro canal)' : '';
    return interaction.editReply(
      asEdit(panel('success', 'Conectado', `Entré a ${channel}${moved}.`)),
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
    const connection = getVoiceConnection(interaction.guildId);

    if (!connection) {
      return interaction.reply(
        panel('error', 'No estoy conectado', 'No estoy en ningún canal de voz de este servidor.'),
      );
    }

    if (connection.joinConfig.channelId !== channel.id) {
      return interaction.reply(
        panel(
          'error',
          'Canal incorrecto',
          `No estoy en ${channel}. Ahora mismo estoy en <#${connection.joinConfig.channelId}>.`,
        ),
      );
    }

    connection.destroy();
    return interaction.reply(panel('success', 'Desconectado', `Salí de ${channel}.`));
  },
};

export const commands = new Map([join, leave].map((command) => [command.data.name, command]));
