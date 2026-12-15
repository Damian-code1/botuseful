import { ChannelType, InteractionContextType, SlashCommandBuilder } from 'discord.js';
import { entersState, getVoiceConnection, VoiceConnectionStatus } from '@discordjs/voice';
import { youtubeCookies } from './cookies.js';
import { MAX_QUEUE, musicFor } from './music.js';
import {
  addedMessage,
  emptyMessage,
  formatTime,
  LOOP_LABELS,
  nowPlayingMessage,
  parseTime,
  queueMessage,
  trackLink,
} from './music-ui.js';
import { fetchTracks, parseQuery } from './sources.js';
import { panel, respond } from './ui.js';
import { joinChannel } from './voice.js';

// ---------------------------------------------------------------------------------------
// Queue + automatic "now playing" messages in the text channel where /play was used.
// ---------------------------------------------------------------------------------------

function queueFor(connection) {
  const queue = musicFor(connection);
  if (queue.ui) return queue;
  queue.ui = { channel: null, message: null };
  queue.on('start', item => {
    // /play answers the first song itself; a looped song keeps its message.
    if (!item.quiet && !item.repeat) replaceNowPlaying(queue, () => send(queue, nowPlayingMessage(queue)));
  });
  queue.on('trackError', item => {
    if (item.quiet) return;
    send(queue, panel('error', 'No pude reproducir una canción',
      `${trackLink(item.track)}\n${explainFailure(item.error)}`, { ephemeral: false }));
  });
  queue.on('empty', item => {
    if (!item.playing) return;
    replaceNowPlaying(queue, () =>
      send(queue, emptyMessage('🎵 Cola terminada', 'Usa `/play` para seguir escuchando.')));
  });
  return queue;
}

async function send(queue, payload) {
  try {
    return await queue.ui.channel?.send(payload);
  } catch (error) {
    console.warn('No pude enviar el mensaje de música:', error.message);
  }
}

/** Keeps a single "now playing" message: posts the new one, then deletes the old one. */
async function replaceNowPlaying(queue, create) {
  const old = queue.ui.message;
  queue.ui.message = null;
  try {
    queue.ui.message = (await create()) ?? null;
  } catch (error) {
    console.warn('No pude enviar el mensaje de música:', error.message);
  }
  if (old && old.id !== queue.ui.message?.id) old.delete().catch(() => {});
}

/** Updates the existing "now playing" message (pause icon, loop, volume...). */
function refreshNowPlaying(queue) {
  if (queue.ui?.message && queue.current) {
    queue.ui.message.edit(nowPlayingMessage(queue)).catch(() => {});
  }
}

const COOKIE_HINTS = {
  missing: 'El bot no tiene cookies de YouTube: falta el Secret File `youtube-cookies.txt` en Render.',
  'logged-out': 'Las cookies del bot no tienen una sesión de YouTube iniciada. Hay que exportarlas de nuevo con la cuenta abierta.',
  expired: 'Las cookies de YouTube del bot caducaron. Hay que exportarlas de nuevo y actualizarlas en Render.',
  loaded: 'YouTube rechazó la petición aunque el bot tiene cookies. Puede que ya no valgan o que esté bloqueando la IP del servidor.',
};

export function explainFailure(error, cookieStatus = youtubeCookies.status) {
  if (/not a bot/i.test(error ?? '')) {
    return `${COOKIE_HINTS[cookieStatus]}\n-# Mientras tanto, los enlaces de SoundCloud o Bandcamp no dependen de YouTube.`;
  }
  const hint = 'El enlace puede estar restringido o no disponible. Prueba con otro.';
  return error ? `${hint}\n-# ${error.replaceAll('`', "'")}` : hint;
}

// ---------------------------------------------------------------------------------------
// Checks shared by the commands and the buttons.
// ---------------------------------------------------------------------------------------

/** The queue, if the user is in the bot's voice channel; otherwise a private warning. */
function controlledQueue(interaction, { needsTrack = true } = {}) {
  const connection = getVoiceConnection(interaction.guildId);
  if (!connection) {
    return { problem: panel('warn', 'No estoy en un canal de voz', 'Usa `/play` para poner música.') };
  }
  if (interaction.member.voice.channelId !== connection.joinConfig.channelId) {
    return {
      problem: panel('warn', 'Únete a mi canal de voz',
        `Tienes que estar en <#${connection.joinConfig.channelId}> para controlar la música.`),
    };
  }
  const queue = queueFor(connection);
  if (needsTrack && !queue.current) {
    return { problem: panel('warn', 'No hay nada sonando', 'Usa `/play` para poner música.') };
  }
  return { queue };
}

function currentQueue(guildId) {
  const connection = getVoiceConnection(guildId);
  return connection ? queueFor(connection) : null;
}

const done = (title, description) => panel('success', title, description);

function musicCommand(name, description) {
  return new SlashCommandBuilder()
    .setName(name)
    .setDescription(description)
    .setContexts(InteractionContextType.Guild);
}

/** A command that needs the user in the bot's channel. */
function control(data, run, options) {
  return {
    data,
    async execute(interaction) {
      const { queue, problem } = controlledQueue(interaction, options);
      if (problem) return respond(interaction, problem);
      return run(interaction, queue);
    },
  };
}

// ---------------------------------------------------------------------------------------
// /play
// ---------------------------------------------------------------------------------------

const play = {
  data: musicCommand('play', 'Reproduce una canción o la añade a la cola')
    .addStringOption(option => option.setName('cancion')
      .setDescription('Enlace (YouTube, Spotify, SoundCloud, lista de YouTube...) o nombre de la canción')
      .setRequired(true).setMaxLength(2048))
    .addBooleanOption(option => option.setName('siguiente')
      .setDescription('Ponerla la primera de la cola, para que suene después de la actual')),

  async execute(interaction) {
    const channel = interaction.member.voice.channel;
    if (channel?.type !== ChannelType.GuildVoice) {
      return respond(interaction, panel('warn', 'Entra a un canal de voz',
        'Únete a un canal de voz normal y vuelve a usar `/play`.'));
    }
    const query = parseQuery(interaction.options.getString('cancion', true));
    if (!query) {
      return respond(interaction, panel('warn', 'Enlace no compatible',
        'Usa un enlace de YouTube, Spotify, SoundCloud, Apple Music, Deezer, Bandcamp, Vimeo, Mixcloud, Dailymotion, Twitch o TikTok, una lista de YouTube, o escribe el nombre de la canción.'));
    }
    if (!channel.speakable) {
      return respond(interaction, panel('error', 'No puedo hablar', `Necesito el permiso **Hablar** en ${channel}.`));
    }
    let connection = getVoiceConnection(interaction.guildId);
    if (connection && connection.joinConfig.channelId !== channel.id) {
      return respond(interaction, panel('warn', 'Estoy en otro canal',
        `Únete a <#${connection.joinConfig.channelId}> o usa \`/join\` para moverme.`));
    }
    if (!connection && !channel.joinable) {
      return respond(interaction, panel('error', 'No puedo entrar',
        `Revisa el permiso **Conectar** y el límite de usuarios de ${channel}.`));
    }

    await interaction.deferReply();
    try {
      connection = connection
        ? await entersState(connection, VoiceConnectionStatus.Ready, 20_000)
        : await joinChannel(channel);
    } catch {
      return respond(interaction, panel('error', 'Error de conexión', `No pude conectarme a ${channel}.`));
    }
    if (connection.joinConfig.channelId !== channel.id) {
      return respond(interaction, panel('warn', 'Cambió el canal', 'Vuelve a usar `/play` en el canal del bot.'));
    }

    const queue = queueFor(connection);
    const room = MAX_QUEUE - queue.size;
    if (room <= 0) {
      return respond(interaction, panel('warn', 'Cola llena', `Ya hay ${MAX_QUEUE} canciones en la cola.`));
    }

    let result;
    try {
      result = await fetchTracks(query);
    } catch (error) {
      return respond(interaction, panel('error', 'No encontré la canción', explainFailure(error.message)));
    }

    queue.ui.channel = interaction.channel;
    const next = interaction.options.getBoolean('siguiente') ?? false;
    const tracks = result.tracks.slice(0, room);
    const { items, position } = queue.enqueue(tracks, interaction.user.id, { next });
    const cut = result.tracks.length - tracks.length;
    const playlistNote = result.playlist
      ? `📃 Añadí ${items.length} canciones de ${result.playlist.title}${cut ? ` (${cut} no cabían en la cola)` : ''}`
      : null;

    if (position > 0) {
      return respond(interaction, addedMessage(queue, items, { position, playlist: result.playlist, next }));
    }

    // Nothing was playing: this reply becomes the "now playing" message.
    const [first] = items;
    first.quiet = true;
    const status = await first.started;
    if (status === 'failed') {
      const rest = items.length > 1 ? '\nSigo con el resto de la lista.' : '';
      return respond(interaction, panel('error', 'No pude reproducir el tema',
        `${trackLink(first.track)}\n${explainFailure(first.error)}${rest}`));
    }
    if (status === 'cancelled') {
      return respond(interaction, panel('info', 'Cancelado', 'Se detuvo la música antes de empezar.'));
    }
    await replaceNowPlaying(queue, async () => {
      await respond(interaction, nowPlayingMessage(queue, { note: playlistNote }));
      return interaction.fetchReply();
    });
  },
};

// ---------------------------------------------------------------------------------------
// Information
// ---------------------------------------------------------------------------------------

const nowPlaying = {
  data: musicCommand('nowplaying', 'Muestra la canción que está sonando'),
  async execute(interaction) {
    const queue = currentQueue(interaction.guildId);
    if (!queue?.current) {
      return respond(interaction, emptyMessage('No hay nada sonando', 'Usa `/play` para poner música.'));
    }
    queue.ui.channel ??= interaction.channel;
    await replaceNowPlaying(queue, async () => {
      await respond(interaction, nowPlayingMessage(queue));
      return interaction.fetchReply();
    });
  },
};

const queueCommand = {
  data: musicCommand('queue', 'Muestra la cola de reproducción')
    .addIntegerOption(option => option.setName('pagina').setDescription('Página de la cola').setMinValue(1)),
  execute(interaction) {
    const page = interaction.options.getInteger('pagina') ?? 1;
    return respond(interaction, queueMessage(currentQueue(interaction.guildId), page));
  },
};

// ---------------------------------------------------------------------------------------
// Playback controls
// ---------------------------------------------------------------------------------------

const skip = control(
  musicCommand('skip', 'Salta la canción actual'),
  (interaction, queue) => {
    const { track } = queue.current;
    queue.skip();
    return respond(interaction, done('⏭️ Canción saltada', trackLink(track)));
  });

const skipTo = control(
  musicCommand('skipto', 'Salta directamente a una canción de la cola')
    .addIntegerOption(option => option.setName('posicion').setDescription('Posición en /queue').setRequired(true).setMinValue(1)),
  (interaction, queue) => {
    const position = interaction.options.getInteger('posicion', true);
    const target = queue.pending[position - 1];
    if (!target || !queue.skipTo(position)) {
      return respond(interaction, panel('warn', 'Posición no válida', `La cola tiene ${queue.pending.length} canciones.`));
    }
    return respond(interaction, done(`⏩ Saltando a la #${position}`, trackLink(target.track)));
  },
  { needsTrack: false });

const previous = control(
  musicCommand('previous', 'Vuelve a poner la canción anterior'),
  (interaction, queue) => {
    const last = queue.history.at(-1);
    if (!last || !queue.previous()) {
      return respond(interaction, panel('warn', 'No hay canción anterior', 'Todavía no ha sonado ninguna otra canción.'));
    }
    return respond(interaction, done('⏮️ Volviendo a la anterior', trackLink(last.track)));
  },
  { needsTrack: false });

/** For commands that rebuild the stream (seek, replay, volume): they take a few seconds. */
async function restartCurrent(interaction, queue, seekMs, success) {
  await interaction.deferReply();
  try {
    if (!(await queue.restart(seekMs))) {
      return respond(interaction, panel('warn', 'La canción cambió', 'Vuelve a intentarlo con la canción actual.'));
    }
  } catch (error) {
    return respond(interaction, panel('error', 'No pude cambiar la reproducción', explainFailure(error.message)));
  }
  refreshNowPlaying(queue);
  return respond(interaction, success);
}

const replay = control(
  musicCommand('replay', 'Vuelve a empezar la canción actual'),
  (interaction, queue) => restartCurrent(interaction, queue, 0,
    done('🔄 Desde el principio', trackLink(queue.current.track))));

const seek = control(
  musicCommand('seek', 'Salta a un momento de la canción')
    .addStringOption(option => option.setName('tiempo').setDescription('Por ejemplo 1:30, 90 o 1:02:03').setRequired(true).setMaxLength(10)),
  (interaction, queue) => {
    const { track } = queue.current;
    const seconds = parseTime(interaction.options.getString('tiempo', true));
    if (track.live || !track.duration) {
      return respond(interaction, panel('warn', 'No se puede adelantar', 'Esta canción es un directo o no tiene duración conocida.'));
    }
    if (seconds == null || seconds >= track.duration) {
      return respond(interaction, panel('warn', 'Tiempo no válido',
        `Usa un formato como \`1:30\` y un tiempo menor que ${formatTime(track.duration)}.`));
    }
    return restartCurrent(interaction, queue, seconds * 1000,
      done(`⏩ Saltando a ${formatTime(seconds)}`, trackLink(track)));
  });

const pause = control(
  musicCommand('pause', 'Pausa la canción actual'),
  (interaction, queue) => {
    if (queue.paused || !queue.player.pause()) {
      return respond(interaction, panel('warn', 'Ya está en pausa', 'Usa `/resume` para seguir.'));
    }
    refreshNowPlaying(queue);
    return respond(interaction, done('⏸️ En pausa', trackLink(queue.current.track)));
  });

const resume = control(
  musicCommand('resume', 'Reanuda la canción en pausa'),
  (interaction, queue) => {
    if (!queue.paused || !queue.player.unpause()) {
      return respond(interaction, panel('warn', 'No está en pausa', 'La música ya está sonando.'));
    }
    refreshNowPlaying(queue);
    return respond(interaction, done('▶️ Reanudada', trackLink(queue.current.track)));
  });

const stop = control(
  musicCommand('stop', 'Detiene la música y vacía la cola (el bot sigue en el canal)'),
  async (interaction, queue) => {
    queue.stop();
    await replaceNowPlaying(queue, () => null);
    return respond(interaction, done('⏹️ Música detenida', 'Vacié la cola. Sigo en el canal.'));
  },
  { needsTrack: false });

const volume = control(
  musicCommand('volume', 'Cambia o muestra el volumen de la música')
    .addIntegerOption(option => option.setName('nivel').setDescription('De 0 a 200 (100 = normal)').setMinValue(0).setMaxValue(200)),
  (interaction, queue) => {
    const level = interaction.options.getInteger('nivel');
    if (level == null) return respond(interaction, panel('info', '🔊 Volumen', `Está al **${queue.volume}%**.`));
    const before = queue.volume;
    queue.volume = level;
    const success = done(level > before ? '🔊 Volumen subido' : '🔉 Volumen cambiado', `Ahora está al **${level}%**.`);
    if (!queue.current || level === before) return respond(interaction, success);
    return restartCurrent(interaction, queue, queue.elapsed, success);
  },
  { needsTrack: false });

// ---------------------------------------------------------------------------------------
// Queue management
// ---------------------------------------------------------------------------------------

const clear = control(
  musicCommand('clear', 'Vacía la cola sin parar la canción actual'),
  (interaction, queue) => {
    const removed = queue.clear();
    refreshNowPlaying(queue);
    return respond(interaction, done('🧹 Cola vaciada', `Quité ${removed} ${removed === 1 ? 'canción' : 'canciones'}.`));
  },
  { needsTrack: false });

const remove = control(
  musicCommand('remove', 'Quita una canción de la cola')
    .addIntegerOption(option => option.setName('posicion').setDescription('Posición en /queue').setRequired(true).setMinValue(1)),
  (interaction, queue) => {
    const item = queue.remove(interaction.options.getInteger('posicion', true));
    if (!item) {
      return respond(interaction, panel('warn', 'Posición no válida', `La cola tiene ${queue.pending.length} canciones.`));
    }
    refreshNowPlaying(queue);
    return respond(interaction, done('🗑️ Quitada de la cola', trackLink(item.track)));
  },
  { needsTrack: false });

const move = control(
  musicCommand('move', 'Cambia de posición una canción de la cola')
    .addIntegerOption(option => option.setName('desde').setDescription('Posición actual').setRequired(true).setMinValue(1))
    .addIntegerOption(option => option.setName('hasta').setDescription('Nueva posición').setRequired(true).setMinValue(1)),
  (interaction, queue) => {
    const to = interaction.options.getInteger('hasta', true);
    const item = queue.move(interaction.options.getInteger('desde', true), to);
    if (!item) {
      return respond(interaction, panel('warn', 'Posición no válida', `La cola tiene ${queue.pending.length} canciones.`));
    }
    refreshNowPlaying(queue);
    return respond(interaction, done(`↕️ Movida a la #${to}`, trackLink(item.track)));
  },
  { needsTrack: false });

const shuffle = control(
  musicCommand('shuffle', 'Mezcla las canciones de la cola'),
  (interaction, queue) => {
    if (queue.pending.length < 2) {
      return respond(interaction, panel('warn', 'Nada que mezclar', 'Hacen falta al menos 2 canciones en la cola.'));
    }
    const count = queue.shuffle();
    refreshNowPlaying(queue);
    return respond(interaction, done('🔀 Cola mezclada', `Mezclé ${count} canciones.`));
  },
  { needsTrack: false });

const loop = control(
  musicCommand('loop', 'Repite la canción actual o toda la cola')
    .addStringOption(option => option.setName('modo').setDescription('Qué repetir').setRequired(true)
      .addChoices(
        { name: 'Desactivado', value: 'off' },
        { name: 'Canción actual', value: 'track' },
        { name: 'Toda la cola', value: 'queue' },
      )),
  (interaction, queue) => {
    queue.loop = interaction.options.getString('modo', true);
    refreshNowPlaying(queue);
    const icon = { off: '➡️', track: '🔂', queue: '🔁' }[queue.loop];
    return respond(interaction, done(`${icon} Repetición: ${LOOP_LABELS[queue.loop]}`,
      { off: 'La cola sigue normal.', track: 'La canción actual se repetirá.', queue: 'Al terminar la cola, vuelve a empezar.' }[queue.loop]));
  },
  { needsTrack: false });

export const musicCommands = [
  play, nowPlaying, queueCommand, skip, skipTo, previous, replay, seek,
  pause, resume, stop, volume, clear, remove, move, shuffle, loop,
];

// ---------------------------------------------------------------------------------------
// Buttons on the "now playing" and queue messages (custom ids "music:<action>[:<arg>]").
// ---------------------------------------------------------------------------------------

const NEXT_LOOP = { off: 'queue', queue: 'track', track: 'off' };

export async function handleMusicButton(interaction) {
  const [, action, arg] = interaction.customId.split(':');

  // Reading the queue does not require being in the voice channel.
  if (action === 'queue') {
    return interaction.reply(queueMessage(currentQueue(interaction.guildId), 1, { ephemeral: true }));
  }
  if (action === 'page') {
    return interaction.update(queueMessage(currentQueue(interaction.guildId), Number(arg) || 1,
      { ephemeral: interaction.message.flags.has('Ephemeral') }));
  }

  const { queue, problem } = controlledQueue(interaction, { needsTrack: false });
  if (problem) return interaction.reply(problem);
  if (!queue.current) {
    return interaction.update(emptyMessage('No hay nada sonando', 'Usa `/play` para poner música.'));
  }
  const user = `<@${interaction.user.id}>`;

  switch (action) {
    case 'toggle': {
      const paused = queue.paused ? !queue.player.unpause() : queue.player.pause();
      return interaction.update(nowPlayingMessage(queue, {
        note: paused ? `⏸️ Pausada por ${user}` : `▶️ Reanudada por ${user}`,
      }));
    }
    case 'skip':
      // The next song posts a new "now playing" message and removes this one.
      await interaction.deferUpdate();
      queue.skip();
      return;
    case 'stop':
      queue.stop();
      if (queue.ui.message?.id === interaction.message.id) queue.ui.message = null;
      return interaction.update(emptyMessage('⏹️ Música detenida', `${user} detuvo la música y vació la cola.`));
    case 'loop':
      queue.loop = NEXT_LOOP[queue.loop];
      return interaction.update(nowPlayingMessage(queue, {
        note: `🔁 ${user} cambió la repetición a: ${LOOP_LABELS[queue.loop]}`,
      }));
    default:
      return interaction.deferUpdate();
  }
}
