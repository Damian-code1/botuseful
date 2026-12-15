import { spawn } from 'node:child_process';
import { mkdtempSync, writeFileSync } from 'node:fs';
import { rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { PassThrough } from 'node:stream';
import { fileURLToPath } from 'node:url';
import ffmpeg from '@ffmpeg-installer/ffmpeg';
import { createAudioResource, StreamType } from '@discordjs/voice';
import { youtubeCookies } from './cookies.js';

const pythonPath = fileURLToPath(new URL('../.python', import.meta.url));

const providers = new Map([
  ['youtube.com', 'YouTube'], ['music.youtube.com', 'YouTube Music'],
  ['m.youtube.com', 'YouTube'], ['youtu.be', 'YouTube'],
  ['soundcloud.com', 'SoundCloud'], ['m.soundcloud.com', 'SoundCloud'],
  ['on.soundcloud.com', 'SoundCloud'], ['vimeo.com', 'Vimeo'],
  ['mixcloud.com', 'Mixcloud'], ['dailymotion.com', 'Dailymotion'],
  ['tiktok.com', 'TikTok'], ['vm.tiktok.com', 'TikTok'],
  ['twitch.tv', 'Twitch'],
]);

// Accept individual public links only. Never forward arbitrary hosts or search syntax.
export function parseLink(input) {
  let url;
  try {
    url = new URL(input.trim().replace(/^<(.+)>$/, '$1'));
  } catch {
    return null;
  }
  if (url.protocol !== 'https:' || url.port || url.username || url.password) return null;
  const host = url.hostname.replace(/^www\./, '');
  const path = url.pathname;
  if (host === 'open.spotify.com') {
    const id = path.match(/^\/(?:intl-[\w-]+\/)?track\/([a-zA-Z0-9]{22})\/?$/)?.[1];
    return id ? { provider: 'Spotify', id } : null;
  }
  if (host === 'music.apple.com') {
    const country = path.match(/^\/([a-z]{2})\/(?:album|song)\//)?.[1];
    const id = url.searchParams.get('i') || path.match(/^\/\w+\/song\/.*?(\d+)\/?$/)?.[1];
    return country && /^\d+$/.test(id) ? { provider: 'Apple Music', id, country } : null;
  }
  if (host === 'deezer.com') {
    const id = path.match(/^\/(?:[a-z]{2}\/)?track\/(\d+)\/?$/)?.[1];
    return id ? { provider: 'Deezer', id } : null;
  }
  const provider = /^[a-z0-9-]+\.bandcamp\.com$/.test(host) ? 'Bandcamp' : providers.get(host);
  if (!provider || path === '/' || path === '/playlist') return null;
  if (provider.startsWith('YouTube')) {
    const id = host === 'youtu.be' ? path.slice(1)
      : path === '/watch' ? url.searchParams.get('v')
      : path.match(/^\/(?:shorts|live|embed)\/([\w-]+)/)?.[1];
    if (!id || !/^[\w-]{11}$/.test(id)) return null;
    return { provider, url: 'https://www.youtube.com/watch?v=' + id };
  }
  return { provider, url: url.href };
}

export async function resolveSource(track, signal) {
  if (track.url) return track.url;
  const { id, provider, country } = track;
  const endpoint = {
    Spotify: 'https://open.spotify.com/embed/track/' + id,
    Deezer: 'https://api.deezer.com/track/' + id,
    'Apple Music': 'https://itunes.apple.com/lookup?id=' + id + '&country=' + country,
  }[provider];
  const response = await fetch(endpoint, { signal: AbortSignal.any([signal, AbortSignal.timeout(10000)]) });
  if (!response.ok) throw new Error('No se pudo consultar ' + provider);
  let title, artist;
  if (provider === 'Spotify') {
    const html = await response.text();
    const json = html.match(/<script id="__NEXT_DATA__"[^>]*>(.*?)<\/script>/s)?.[1];
    const entity = JSON.parse(json).props.pageProps.state.data.entity;
    title = entity.title;
    artist = entity.artists?.map(a => a.name).join(' ');
  } else if (provider === 'Apple Music') {
    const song = (await response.json()).results[0];
    title = song?.trackName;
    artist = song?.artistName;
  } else {
    const song = await response.json();
    title = song.title;
    artist = song.artist?.name;
  }
  if (!title || !artist) throw new Error('No se encontró el tema en ' + provider);
  return 'ytsearch1:' + artist + ' ' + title + ' audio';
}

const python = process.platform === 'win32' ? 'python' : 'python3';
export const MAX_PLAYLIST = 50;
// YouTube stream URLs expire after ~6 h; past this age, extract the track again.
const INFO_TTL = 2 * 60 * 60 * 1000;
// Room for over an hour of audio, so a song downloads at full speed instead of at playback speed.
const DOWNLOAD_BUFFER = 64 * 1024 * 1024;

/** What /play accepts: a supported link, a YouTube playlist, or plain text to search on YouTube. */
export function parseQuery(input) {
  const text = input.trim();
  if (!text) return null;
  if (!/^<?https?:\/\//i.test(text)) return { provider: 'YouTube', search: text.slice(0, 200) };
  return parsePlaylist(text) ?? parseLink(text);
}

function parsePlaylist(input) {
  let url;
  try {
    url = new URL(input.replace(/^<(.+)>$/, '$1'));
  } catch {
    return null;
  }
  const host = url.hostname.replace(/^www\./, '');
  const list = url.searchParams.get('list') ?? '';
  if (url.protocol !== 'https:' || url.port || url.username || url.password) return null;
  if (!['youtube.com', 'm.youtube.com', 'music.youtube.com'].includes(host)) return null;
  if (url.pathname !== '/playlist' || !/^[\w-]{10,64}$/.test(list)) return null;
  return {
    provider: host === 'music.youtube.com' ? 'YouTube Music' : 'YouTube',
    playlist: 'https://www.youtube.com/playlist?list=' + list,
  };
}

const isYoutube = source => /^ytsearch|^https:\/\/www\.youtube\.com\//.test(source);
const httpsOrNull = url => (typeof url === 'string' && url.startsWith('https://') ? url : null);
const firstError = text => text.match(/ERROR: (?:\[[^\]]+\] )?(.+)/)?.[1]?.slice(0, 300) ?? '';

const childEnv = { ...process.env, PYTHONPATH: pythonPath, PYTHONUTF8: '1' };
for (const secret of ['DISCORD_TOKEN', 'CLIENT_SECRET', 'YOUTUBE_COOKIES_BASE64']) delete childEnv[secret];

/** Common yt-dlp arguments. Warnings stay on: they tell when the cookies expired. */
function ytdlpArgs(source, directory) {
  const args = [
    '-m', 'yt_dlp', '--ignore-config', '--no-plugin-dirs', '--no-cache-dir',
    '--js-runtimes', 'node:' + process.execPath, '--use-extractors', 'default,-generic',
    '--no-progress', '--quiet',
    '--socket-timeout', '12', '--retries', '2', '--extractor-retries', '1',
  ];
  // YouTube asks most cloud IPs to "confirm you're not a bot" unless an account is used.
  if (isYoutube(source)) args.push(...youtubeCookies.argsFor(directory));
  return args;
}

const removeDirectory = directory => rm(directory, { recursive: true, force: true, maxRetries: 3 })
  .catch(error => console.warn('No pude limpiar la carpeta temporal:', error.code));

/** Runs yt-dlp and parses its JSON output (metadata only, nothing is downloaded). */
async function ytdlpJson(args, source, signal) {
  const directory = mkdtempSync(join(tmpdir(), 'botuseful-'));
  const abort = AbortSignal.any([signal, AbortSignal.timeout(60_000)]);
  try {
    const child = spawn(python, [...ytdlpArgs(source, directory), ...args, '--', source], {
      cwd: directory, windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'], env: childEnv,
    });
    const kill = () => child.kill();
    abort.addEventListener('abort', kill, { once: true });
    const output = [];
    let stderr = '';
    child.stdout.on('data', chunk => output.push(chunk));
    child.stderr.on('data', chunk => { stderr += chunk; });
    const code = await new Promise((resolve, reject) => {
      child.once('error', reject);
      child.once('close', resolve);
    });
    abort.removeEventListener('abort', kill);
    if (abort.aborted) throw new Error(signal.aborted ? 'Cancelado' : 'YouTube tardó demasiado en responder');
    if (stderr.trim()) console.warn('yt-dlp:', stderr.trim().slice(0, 600));
    if (isYoutube(source)) {
      if (code === 0) youtubeCookies.saveFrom(directory);
      youtubeCookies.inspect(stderr);
    }
    if (code !== 0) throw new Error(firstError(stderr) || `yt-dlp terminó con código ${code}`);
    return JSON.parse(Buffer.concat(output).toString('utf8'));
  } finally {
    await removeDirectory(directory);
  }
}

/** Keeps only what --load-info-json needs to download the chosen format (~8 KB instead of ~90 KB). */
function trimInfo(info) {
  const formats = (info.formats ?? []).filter(format => format.format_id === info.format_id);
  if (!formats.length) return null;
  const copy = { ...info, formats };
  for (const key of ['thumbnails', 'subtitles', 'automatic_captions', 'heatmap',
    'requested_subtitles', 'requested_formats', 'description']) delete copy[key];
  return JSON.stringify(copy);
}

function toTrack(info, provider, full) {
  const url = httpsOrNull(info.webpage_url) ?? httpsOrNull(info.url)
    ?? (info.id && /^[\w-]{11}$/.test(info.id) ? 'https://www.youtube.com/watch?v=' + info.id : null);
  const youtubeId = url?.startsWith('https://www.youtube.com/') ? info.id : null;
  return {
    provider,
    title: info.track ?? info.title ?? 'Sin título',
    author: info.artist ?? info.creator ?? info.uploader ?? info.channel ?? null,
    duration: Number.isFinite(info.duration) ? Math.round(info.duration) : null,
    live: Boolean(info.is_live),
    thumbnail: youtubeId ? `https://i.ytimg.com/vi/${youtubeId}/hqdefault.jpg`
      : httpsOrNull(info.thumbnail) ?? httpsOrNull(info.thumbnails?.at(-1)?.url),
    url,
    info: full ? trimInfo(info) : null,
    infoAt: full ? Date.now() : 0,
  };
}

/**
 * Looks up title, author, duration and thumbnail before queueing.
 * @returns {Promise<{ tracks: object[], playlist?: { title: string, url: string } }>}
 */
export async function fetchTracks(query, signal = new AbortController().signal) {
  if (query.playlist) {
    const info = await ytdlpJson(
      ['-J', '--flat-playlist', '--playlist-end', String(MAX_PLAYLIST)], query.playlist, signal);
    const tracks = (info.entries ?? [])
      .filter(entry => entry?.id && entry.title && !/^\[(Private|Deleted) video\]$/.test(entry.title))
      .map(entry => toTrack(entry, query.provider, false))
      .filter(track => track.url);
    if (!tracks.length) throw new Error('La lista está vacía o es privada');
    return { tracks, playlist: { title: info.title ?? 'Lista de reproducción', url: query.playlist } };
  }
  const source = query.search ? 'ytsearch1:' + query.search : await resolveSource(query, signal);
  let info = await ytdlpJson(['-J', '--no-playlist', '-f', 'bestaudio/best'], source, signal);
  if (info._type === 'playlist') info = info.entries?.[0];
  if (!info) throw new Error('No encontré resultados para esa búsqueda');
  const track = toTrack(info, query.provider, true);
  if (!track.url) throw new Error('No encontré un enlace reproducible');
  return { tracks: [track] };
}

/** Resolves once the stream has real audio bytes; rejects if it ends empty. */
function waitForAudio(stream, signal, reason) {
  return new Promise((resolve, reject) => {
    const done = error => {
      stream.off('readable', onReadable);
      stream.off('end', onEnd);
      stream.off('error', onEnd);
      signal.removeEventListener('abort', onAbort);
      if (error) reject(error);
      else resolve();
    };
    const onReadable = () => {
      if (stream.readableLength > 0) done();
      else stream.read(); // At EOF: lets 'end' fire.
    };
    const onEnd = () => done(new Error(reason() || 'La fuente no devolvió audio'));
    const onAbort = () => done(signal.reason);
    stream.on('readable', onReadable);
    stream.once('end', onEnd);
    stream.once('error', onEnd);
    signal.addEventListener('abort', onAbort, { once: true });
  });
}

/** FFmpeg output options. YouTube's Opus is already what Discord plays: copying it saves most CPU. */
export function audioCodec(track, volume) {
  const codec = track.info ? JSON.parse(track.info).acodec : null;
  if (codec === 'opus' && volume === 100 && isYoutube(track.url)) return ['-c:a', 'copy'];
  return ['-ac', '2', '-ar', '48000', '-c:a', 'libopus', '-b:a', '96k', '-frame_duration', '20'];
}

/**
 * Streams a track: yt-dlp downloads it and FFmpeg encodes Opus from a pipe
 * (FFmpeg never receives the URL). `seek` is in ms, `volume` in percent.
 */
export async function createTrackResource(track, signal, { seek = 0, volume = 100 } = {}) {
  signal.throwIfAborted();
  // Playlist entries have no stream data yet, and old stream URLs expire.
  if (!track.info || Date.now() - track.infoAt >= INFO_TTL) {
    const { tracks: [updated] } = await fetchTracks({ provider: track.provider, url: track.url }, signal);
    track.info = updated.info;
    track.infoAt = updated.infoAt;
    signal.throwIfAborted();
  }
  const children = [];
  const cleanup = () => {
    for (const child of children) {
      if (child.exitCode === null && !child.killed) child.kill();
    }
  };
  signal.addEventListener('abort', cleanup, { once: true });
  let reason = '';
  function run(binary, args, stdin, cwd) {
    const child = spawn(binary, args, { cwd, windowsHide: true, stdio: [stdin, 'pipe', 'pipe'], env: childEnv });
    children.push(child);
    child.on('error', error => {
      console.error('Error al iniciar audio:', error.code);
      cleanup();
    });
    child.stderr.on('data', chunk => {
      const text = String(chunk).trim();
      if (signal.aborted || !text) return;
      console.warn(track.provider, text.slice(0, 300));
      // Keep yt-dlp's first error so /play can say why nothing played.
      reason ||= firstError(text);
    });
    return child;
  }
  // yt-dlp can stage HLS fragments even when streaming to stdout.
  const directory = mkdtempSync(join(tmpdir(), 'botuseful-'));
  try {
    // Reuse the metadata lookup: no second request to YouTube.
    let input = ['--', track.url];
    if (track.info) {
      const infoFile = join(directory, 'info.json');
      writeFileSync(infoFile, track.info);
      input = ['--load-info-json', infoFile];
    }
    const media = run(python, [
      ...ytdlpArgs(track.url, directory), '--no-playlist', '--playlist-end', '1',
      '--downloader', 'native', '--fixup', 'never', '-f', 'bestaudio/best', '-o', '-', ...input,
    ], 'ignore', directory);
    media.once('close', () => removeDirectory(directory));
    const filters = [];
    if (seek > 0) filters.push('-ss', (seek / 1000).toFixed(3));
    if (volume !== 100) filters.push('-af', `volume=${(volume / 100).toFixed(2)}`);
    const encoder = run(ffmpeg.path, [
      '-loglevel', 'error', '-protocol_whitelist', 'pipe', '-i', 'pipe:0', ...filters,
      '-vn', ...audioCodec(track, volume), '-f', 'ogg', 'pipe:1',
    ], 'pipe');
    encoder.stdin.on('error', cleanup);
    media.stdout.on('error', cleanup);
    // Without this buffer the connection to YouTube idles for the whole song and may be dropped.
    media.stdout.pipe(new PassThrough({ highWaterMark: DOWNLOAD_BUFFER })).pipe(encoder.stdin);
    // An empty stream still emits 'readable' at its end, which the player treats as Playing.
    await waitForAudio(encoder.stdout, signal, () => reason);
    return createAudioResource(encoder.stdout, { inputType: StreamType.OggOpus });
  } catch (error) {
    if (!children.length) await removeDirectory(directory);
    cleanup();
    throw error;
  }
}
