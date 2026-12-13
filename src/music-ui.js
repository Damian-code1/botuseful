import {
  ActionRowBuilder,
  ButtonBuilder,
  ButtonStyle,
  ContainerBuilder,
  escapeMarkdown,
  SectionBuilder,
  SeparatorBuilder,
  SeparatorSpacingSize,
  TextDisplayBuilder,
  ThumbnailBuilder,
} from 'discord.js';
import { message } from './ui.js';

const MUSIC_COLOR = 0x1db954;
const PAGE_SIZE = 10;

export const LOOP_LABELS = { off: 'Desactivado', track: 'Canción', queue: 'Cola' };

const text = content => new TextDisplayBuilder().setContent(content);
const separator = () => new SeparatorBuilder().setDivider(true).setSpacing(SeparatorSpacingSize.Small);

export function formatTime(seconds) {
  if (seconds == null || !Number.isFinite(seconds)) return '--:--';
  const total = Math.max(0, Math.floor(seconds));
  const h = Math.floor(total / 3600);
  const m = Math.floor((total % 3600) / 60);
  const s = String(total % 60).padStart(2, '0');
  return h ? `${h}:${String(m).padStart(2, '0')}:${s}` : `${m}:${s}`;
}

/** "1:23", "83" or "1:02:03" → seconds; null if invalid. */
export function parseTime(input) {
  const parts = input.trim().split(':');
  if (parts.length > 3 || parts.some(part => !/^\d{1,4}$/.test(part))) return null;
  return parts.reduce((total, part) => total * 60 + Number(part), 0);
}

function clip(value, max) {
  return value.length > max ? value.slice(0, max - 1) + '…' : value;
}

/** Safe markdown link: brackets in titles would break the link syntax. */
export function trackLink(track, max = 70) {
  const title = escapeMarkdown(clip(track.title, max)).replace(/[[\]]/g, match => (match === '[' ? '(' : ')'));
  return track.url ? `[${title}](${track.url})` : title;
}

function trackDuration(track) {
  return track.live ? '🔴 En vivo' : formatTime(track.duration);
}

function progressBar(elapsedSeconds, track, size = 16) {
  if (track.live || !track.duration) return `🔴 En vivo · \`${formatTime(elapsedSeconds)}\``;
  const ratio = Math.min(1, elapsedSeconds / track.duration);
  const position = Math.min(size - 1, Math.floor(ratio * size));
  const bar = '▬'.repeat(position) + '🔘' + '▬'.repeat(size - position - 1);
  return `\`${formatTime(elapsedSeconds)}\` ${bar} \`${formatTime(track.duration)}\``;
}

/** Text with the cover on the right (or plain text when there is no cover). */
function withCover(container, track, contents) {
  if (track.thumbnail) {
    container.addSectionComponents(
      new SectionBuilder()
        .addTextDisplayComponents(...contents.map(text))
        .setThumbnailAccessory(new ThumbnailBuilder().setURL(track.thumbnail).setDescription(clip(track.title, 100))),
    );
  } else {
    container.addTextDisplayComponents(...contents.map(text));
  }
}

function sourceLabel(track) {
  return track.provider && !track.url?.includes(track.provider.toLowerCase().replace(/\s.*/, ''))
    ? ` · vía ${track.provider}`
    : '';
}

export function controls(queue, { disabled = false } = {}) {
  const button = (id, emoji, style = ButtonStyle.Secondary) =>
    new ButtonBuilder().setCustomId(`music:${id}`).setEmoji(emoji).setStyle(style).setDisabled(disabled);
  return new ActionRowBuilder().addComponents(
    button('toggle', queue.paused ? '▶️' : '⏸️', ButtonStyle.Primary),
    button('skip', '⏭️'),
    button('stop', '⏹️', ButtonStyle.Danger),
    button('loop', queue.loop === 'track' ? '🔂' : '🔁', queue.loop === 'off' ? ButtonStyle.Secondary : ButtonStyle.Success),
    button('queue:1', '📜'),
  );
}

/** Panel for the song that is playing, with progress and controls. */
export function nowPlayingMessage(queue, { heading = 'Reproduciendo ahora', note } = {}) {
  const item = queue.current;
  if (!item) return emptyMessage('No hay nada sonando', 'Usa `/play` para poner música.');
  const { track } = item;
  const container = new ContainerBuilder().setAccentColor(MUSIC_COLOR);
  withCover(container, track, [
    `### ${queue.paused ? '⏸️ En pausa' : `🎶 ${heading}`}`,
    `**${trackLink(track)}**\n${track.author ? escapeMarkdown(clip(track.author, 60)) : ''}${sourceLabel(track)}`,
    progressBar(queue.elapsed / 1000, track),
  ]);
  const upcoming = queue.pending[0];
  container
    .addSeparatorComponents(separator())
    .addTextDisplayComponents(text([
      `-# Pedida por <@${item.requester}> · 🔊 ${queue.volume}% · 🔁 ${LOOP_LABELS[queue.loop]} · 📜 ${queue.pending.length} en cola`,
      upcoming ? `-# Siguiente: ${trackLink(upcoming.track, 50)}` : null,
      note ? `-# ${note}` : null,
    ].filter(Boolean).join('\n')))
    .addActionRowComponents(controls(queue));
  return message([container]);
}

/** Panel for songs added to the queue (one song or a whole playlist). */
export function addedMessage(queue, items, { position, playlist, next }) {
  const [first] = items;
  const container = new ContainerBuilder().setAccentColor(MUSIC_COLOR);
  if (playlist) {
    const total = items.reduce((sum, item) => sum + (item.track.duration ?? 0), 0);
    withCover(container, first.track, [
      '### 📃 Lista añadida a la cola',
      `**[${escapeMarkdown(clip(playlist.title, 70))}](${playlist.url})**`,
      `${items.length} canciones · ${formatTime(total)}`,
    ]);
  } else {
    const wait = timeUntil(queue, position);
    withCover(container, first.track, [
      `### ➕ Añadida a la cola${next ? ' (siguiente)' : ''}`,
      `**${trackLink(first.track)}**\n${first.track.author ? escapeMarkdown(clip(first.track.author, 60)) : ''}${sourceLabel(first.track)}`,
      `⏱️ ${trackDuration(first.track)} · Posición **#${position}**${wait != null ? ` · Suena en ~${formatTime(wait)}` : ''}`,
    ]);
  }
  container.addSeparatorComponents(separator())
    .addTextDisplayComponents(text(`-# Pedida por <@${first.requester}> · ${queue.pending.length} en cola`));
  return message([container]);
}

/** Seconds until the item at a 1-based queue position starts, or null if unknown. */
function timeUntil(queue, position) {
  const current = queue.current?.track;
  if (!current?.duration) return null;
  let wait = current.duration - queue.elapsed / 1000;
  for (const item of queue.pending.slice(0, position - 1)) {
    if (!item.track.duration) return null;
    wait += item.track.duration;
  }
  return Math.max(0, wait);
}

export function queueMessage(queue, page = 1, options = {}) {
  if (!queue?.current && !queue?.pending.length) {
    return emptyMessage('La cola está vacía', 'Usa `/play` para añadir canciones.', options);
  }
  const pages = Math.max(1, Math.ceil(queue.pending.length / PAGE_SIZE));
  page = Math.min(Math.max(1, page), pages);
  const start = (page - 1) * PAGE_SIZE;
  const lines = queue.pending.slice(start, start + PAGE_SIZE).map((item, index) =>
    `\`${start + index + 1}.\` ${trackLink(item.track, 55)} · \`${trackDuration(item.track)}\` · <@${item.requester}>`);
  const total = queue.pending.reduce((sum, item) => sum + (item.track.duration ?? 0), 0);

  const container = new ContainerBuilder().setAccentColor(MUSIC_COLOR)
    .addTextDisplayComponents(text('### 📜 Cola de reproducción'));
  if (queue.current) {
    container.addTextDisplayComponents(text(
      `**Sonando:** ${trackLink(queue.current.track, 60)}\n${progressBar(queue.elapsed / 1000, queue.current.track, 12)}`));
  }
  container
    .addSeparatorComponents(separator())
    .addTextDisplayComponents(text(lines.length ? lines.join('\n') : '*No hay más canciones en espera.*'))
    .addSeparatorComponents(separator())
    .addTextDisplayComponents(text(
      `-# Página ${page}/${pages} · ${queue.pending.length} en espera · Duración ${formatTime(total)} · 🔁 ${LOOP_LABELS[queue.loop]}`));
  if (pages > 1) {
    container.addActionRowComponents(new ActionRowBuilder().addComponents(
      new ButtonBuilder().setCustomId(`music:page:${page - 1}`).setEmoji('◀️')
        .setStyle(ButtonStyle.Secondary).setDisabled(page === 1),
      new ButtonBuilder().setCustomId(`music:page:${page + 1}`).setEmoji('▶️')
        .setStyle(ButtonStyle.Secondary).setDisabled(page === pages),
    ));
  }
  return message([container], options);
}

export function emptyMessage(title, description, options = {}) {
  return message([
    new ContainerBuilder().setAccentColor(MUSIC_COLOR)
      .addTextDisplayComponents(text(`### ${title}`), text(description)),
  ], options);
}
