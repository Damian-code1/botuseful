import { spawn } from 'node:child_process';
import { existsSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import ffmpeg from '@ffmpeg-installer/ffmpeg';
import { createAudioResource, StreamType } from '@discordjs/voice';

const pythonPath = fileURLToPath(new URL('../.python', import.meta.url));

// YouTube blocks most cloud IPs ("Sign in to confirm you're not a bot") unless yt-dlp sends
// an account's cookies (Netscape cookies.txt). Sources, in order: YOUTUBE_COOKIES_FILE,
// a Render Secret File named youtube-cookies.txt, or YOUTUBE_COOKIES_BASE64.
function loadYoutubeCookies() {
  try {
    const file = [process.env.YOUTUBE_COOKIES_FILE?.trim(), '/etc/secrets/youtube-cookies.txt']
      .find(path => path && existsSync(path));
    const base64 = process.env.YOUTUBE_COOKIES_BASE64?.trim();
    const text = file ? readFileSync(file, 'utf8')
      : base64 ? Buffer.from(base64, 'base64').toString('utf8') : null;
    if (!text) return null;
    if (!/^# (Netscape )?HTTP Cookie File/m.test(text)) {
      console.warn('Las cookies de YouTube no están en formato Netscape (cookies.txt); se ignoran.');
      return null;
    }
    console.log(`Cookies de YouTube cargadas desde ${file ?? 'YOUTUBE_COOKIES_BASE64'}.`);
    return text;
  } catch (error) {
    console.warn('No pude leer las cookies de YouTube:', error.message);
    return null;
  }
}

const youtubeCookies = loadYoutubeCookies();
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

// FFmpeg reads bytes from a pipe and never receives the user's URL.
export async function createTrackResource(track, signal) {
  const source = await resolveSource(track, signal);
  signal.throwIfAborted();
  const python = process.platform === 'win32' ? 'python' : 'python3';
  const children = [];
  const cleanup = () => {
    for (const child of children) {
      if (child.exitCode === null && !child.killed) child.kill();
    }
  };
  signal.addEventListener('abort', cleanup, { once: true });
  let reason = '';
  const env = { ...process.env, PYTHONPATH: pythonPath, PYTHONUTF8: '1' };
  delete env.DISCORD_TOKEN;
  delete env.CLIENT_SECRET;
  delete env.YOUTUBE_COOKIES_BASE64;
  function run(binary, args, stdin, cwd) {
    const child = spawn(binary, args, {
      cwd,
      windowsHide: true,
      stdio: [stdin, 'pipe', 'pipe'],
      env,
    });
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
      reason ||= text.match(/ERROR: (?:\[[^\]]+\] )?(.+)/)?.[1]?.slice(0, 300) ?? '';
    });
    return child;
  }
  // yt-dlp can stage HLS fragments even when streaming to stdout.
  const directory = mkdtempSync(join(tmpdir(), 'botuseful-'));
  const removeFragments = () => rm(directory, { recursive: true, force: true, maxRetries: 3 })
    .catch(error => console.warn('No pude limpiar los fragmentos:', error.code));
  try {
    const cookieArgs = [];
    if (youtubeCookies && /^ytsearch|^https:\/\/www\.youtube\.com\//.test(source)) {
      // A private copy: yt-dlp rewrites the jar, and Render secret files are read-only.
      const cookieFile = join(directory, 'cookies.txt');
      writeFileSync(cookieFile, youtubeCookies, { mode: 0o600 });
      cookieArgs.push('--cookies', cookieFile);
    }
    const media = run(python, [
      '-m', 'yt_dlp', '--ignore-config', '--no-plugin-dirs', '--no-cache-dir', ...cookieArgs,
      '--js-runtimes', 'node:' + process.execPath, '--no-playlist', '--playlist-end', '1',
      '--use-extractors', 'default,-generic', '--no-progress', '--quiet', '--no-warnings',
      '--socket-timeout', '12', '--retries', '2', '--extractor-retries', '1',
      '--downloader', 'native', '--fixup', 'never', '-f', 'bestaudio/best', '-o', '-', '--', source,
    ], 'ignore', directory);
    media.once('close', removeFragments);
    const encoder = run(ffmpeg.path, [
      '-loglevel', 'error', '-protocol_whitelist', 'pipe', '-i', 'pipe:0',
      '-vn', '-ac', '2', '-ar', '48000', '-c:a', 'libopus', '-b:a', '96k',
      '-frame_duration', '20', '-f', 'ogg', 'pipe:1',
    ], 'pipe');
    encoder.stdin.on('error', cleanup);
    media.stdout.on('error', cleanup);
    media.stdout.pipe(encoder.stdin);
    // An empty stream still emits 'readable' at its end, which the player treats as Playing.
    await waitForAudio(encoder.stdout, signal, () => reason);
    return createAudioResource(encoder.stdout, { inputType: StreamType.OggOpus });
  } catch (error) {
    if (!children.length) await removeFragments();
    cleanup();
    throw error;
  }
}
