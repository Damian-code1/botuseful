import {
  ChannelType,
  InteractionContextType,
  MessageFlags,
  SlashCommandBuilder,
} from 'discord.js';
import { getVoiceConnection } from '@discordjs/voice';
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

export const commands = new Map([join, leave].map((command) => [command.data.name, command]));
