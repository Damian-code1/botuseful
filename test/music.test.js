import { test } from 'node:test';
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { setImmediate } from 'node:timers/promises';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { commands } from '../src/commands.js';
import { CookieJar } from '../src/cookies.js';
import { explainFailure } from '../src/music-commands.js';
import { audioCodec, parseLink, parseQuery, resolveSource } from '../src/sources.js';
import { MusicQueue } from '../src/music.js';
import { addedMessage, formatTime, nowPlayingMessage, parseTime, queueMessage, trackLink } from '../src/music-ui.js';

test('/play has a required query and handles missing voice channel', async () => {
  const play = commands.get('play');
  const [query, next] = play.data.toJSON().options;
  assert.equal(query.name, 'cancion');
  assert.equal(query.required, true);
  assert.equal(next.name, 'siguiente');
  const response = await play.execute({ member: { voice: {} }, reply: body => body });
  assert.match(JSON.stringify(response), /Entra a un canal/);
});

test('every command definition is valid for Discord', () => {
  for (const command of commands.values()) {
    const json = command.data.toJSON();
    assert.ok(json.description.length <= 100, json.name);
  }
  assert.ok(commands.size >= 19);
});

test('normalizes YouTube and accepts public track links', () => {
  const canonical = 'https://www.youtube.com/watch?v=aqz-KE-bpKQ';
  for (const link of [canonical, 'https://youtu.be/aqz-KE-bpKQ?si=test',
    'https://music.youtube.com/watch?v=aqz-KE-bpKQ&list=test']) {
    assert.equal(parseLink(link).url, canonical);
  }
  assert.equal(parseLink('https://soundcloud.com/a/b').provider, 'SoundCloud');
  assert.equal(parseLink('https://artist.bandcamp.com/track/test').provider, 'Bandcamp');
  assert.equal(parseLink('https://open.spotify.com/intl-es/track/4cOdK2wGLETKBW3PvgPWqT?si=test').provider, 'Spotify');
  assert.equal(parseLink('https://music.apple.com/uy/album/test/123?i=456').id, '456');
  assert.equal(parseLink('https://www.deezer.com/es/track/987').id, '987');
});

test('rejects non-track, untrusted and malformed links', () => {
  for (const input of ['file:///etc/test', 'http://soundcloud.com/a/b', 'https://127.0.0.1/a',
    'https://youtube.com.example.com/abc', 'https://youtube.com@other.com/a',
    'https://www.youtube.com/playlist?list=test', 'https://soundcloud.com:8080/a/b',
    'https://open.spotify.com/playlist/1', 'ytsearch1:abc', '--ignore-config']) {
    assert.equal(parseLink(input), null, input);
  }
});

test('/play queries: plain text searches, YouTube playlists are accepted', () => {
  assert.deepEqual(parseQuery('  daft punk one more time '), { provider: 'YouTube', search: 'daft punk one more time' });
  assert.equal(parseQuery('   '), null);
  assert.equal(parseQuery('https://example.com/song'), null);
  assert.deepEqual(parseQuery('https://music.youtube.com/playlist?list=PLFgquLnL59alCl_2TQvOiD5Vgm1hCaGSI&si=x'), {
    provider: 'YouTube Music',
    playlist: 'https://www.youtube.com/playlist?list=PLFgquLnL59alCl_2TQvOiD5Vgm1hCaGSI',
  });
  assert.equal(parseQuery('https://youtu.be/aqz-KE-bpKQ').url, 'https://www.youtube.com/watch?v=aqz-KE-bpKQ');
});

test('catalogs look up the artist and title before searching YouTube', async t => {
  const entity = { title: 'Song', artists: [{ name: 'Artist' }] };
  const data = { props: { pageProps: { state: { data: { entity } } } } };
  t.mock.method(globalThis, 'fetch', async endpoint => {
    if (endpoint.includes('spotify')) return new Response('<script id="__NEXT_DATA__">' + JSON.stringify(data) + '</script>');
    if (endpoint.includes('itunes')) return Response.json({ results: [{ trackName: 'Song', artistName: 'Artist' }] });
    return Response.json({ title: 'Song', artist: { name: 'Artist' } });
  });
  for (const provider of ['Spotify', 'Apple Music', 'Deezer']) {
    const source = await resolveSource({ provider, id: '123', country: 'uy' }, new AbortController().signal);
    assert.equal(source, 'ytsearch1:Artist Song audio');
  }
});

test('time helpers', () => {
  assert.equal(formatTime(5), '0:05');
  assert.equal(formatTime(3723), '1:02:03');
  assert.equal(formatTime(null), '--:--');
  assert.equal(parseTime('1:30'), 90);
  assert.equal(parseTime('90'), 90);
  assert.equal(parseTime('1:02:03'), 3723);
  assert.equal(parseTime('abc'), null);
  assert.equal(parseTime('1:-2'), null);
});

// --- Queue -------------------------------------------------------------------------------

const track = (title, extra = {}) => ({ title, url: `https://www.youtube.com/watch?v=${title.padEnd(11, 'x')}`, duration: 60, ...extra });

function setup() {
  const connection = new EventEmitter();
  const player = new EventEmitter();
  player.state = { status: 'idle' };
  player.play = resource => {
    player.resource = resource;
    player.state = { status: 'playing' };
    player.emit('playing');
  };
  player.stop = () => {
    const resource = player.resource;
    player.resource = null;
    player.state = { status: 'idle' };
    if (resource) player.emit('idle', { resource });
  };
  // The song finishing on its own.
  player.end = () => player.stop();
  const signals = [];
  const queue = new MusicQueue(connection, async (item, signal) => {
    signals.push(signal);
    if (item.title === 'loading') await setImmediate();
    if (item.title === 'broken') throw new Error('no audio');
    // By default a song plays to its end; `cutAt` simulates a dropped download.
    return { title: item.title, playbackDuration: item.cutAt ?? item.duration * 1000 };
  }, player);
  return { queue, player, connection, signals };
}

const titles = queue => queue.pending.map(item => item.track.title);

test('advances on end, reports failures and cleans up on leave', async () => {
  const { queue, player, connection, signals } = setup();
  const failures = [];
  queue.on('trackError', item => failures.push(item.error));
  const [first] = queue.enqueue(track('first'), 'u').items;
  assert.equal(await first.started, 'playing');
  const { items: [broken] } = queue.enqueue(track('broken'), 'u');
  const { items: [last], position } = queue.enqueue(track('last'), 'u');
  assert.equal(position, 2);
  player.end();
  assert.equal(await broken.started, 'failed');
  assert.deepEqual(failures, ['no audio']);
  assert.equal(await last.started, 'playing');
  const { items: [pending] } = queue.enqueue(track('pending'), 'u');
  connection.emit('destroyed');
  assert.equal(await pending.started, 'cancelled');
  assert.equal(queue.current, null);
  assert.ok(signals.every(signal => signal.aborted));
});

test('skipping a loading track never marks it as played or affects another guild', async () => {
  const { queue } = setup();
  const other = setup().queue;
  const [first] = queue.enqueue(track('loading'), 'u').items;
  const [next] = queue.enqueue(track('next'), 'u').items;
  other.enqueue(track('separate'), 'u');
  queue.skip();
  assert.equal(await first.started, 'cancelled');
  assert.equal(await next.started, 'playing');
  queue.stop();
  await setImmediate();
  assert.equal(queue.current, null);
  assert.equal(other.current.track.title, 'separate');
});

test('loop track repeats quietly, loop queue rotates', async () => {
  const { queue, player } = setup();
  const started = [];
  queue.on('start', item => started.push(`${item.track.title}${item.repeat ? '(repeat)' : ''}`));
  queue.enqueue([track('a'), track('b')], 'u');
  await setImmediate();
  queue.loop = 'track';
  player.end();
  await setImmediate();
  assert.equal(queue.current.track.title, 'a');
  queue.loop = 'queue';
  player.end();
  await setImmediate();
  assert.equal(queue.current.track.title, 'b');
  assert.deepEqual(titles(queue), ['a']);
  assert.deepEqual(started, ['a', 'a(repeat)', 'b']);
});

test('play next, skipto, previous, remove, move, shuffle, clear', async () => {
  const { queue } = setup();
  queue.enqueue([track('a'), track('b'), track('c'), track('d')], 'u');
  const { position } = queue.enqueue(track('z'), 'u', { next: true });
  assert.equal(position, 1);
  assert.deepEqual(titles(queue), ['z', 'b', 'c', 'd']);

  assert.equal(queue.skipTo(3), true); // -> c
  await setImmediate();
  assert.equal(queue.current.track.title, 'c');
  assert.deepEqual(titles(queue), ['d']);
  assert.equal(queue.skipTo(5), false);

  assert.equal(queue.previous(), true); // back to a (z and b were skipped over, a ended by skip)
  await setImmediate();
  assert.equal(queue.current.track.title, 'a');
  assert.deepEqual(titles(queue), ['c', 'd']);

  queue.enqueue([track('e'), track('f')], 'u');
  assert.equal(queue.remove(2).track.title, 'd');
  assert.equal(queue.remove(9), null);
  assert.equal(queue.move(3, 1).track.title, 'f');
  assert.deepEqual(titles(queue), ['f', 'c', 'e']);
  assert.equal(queue.shuffle(), 3);
  assert.deepEqual(titles(queue).sort(), ['c', 'e', 'f']);
  assert.equal(queue.clear(), 3);
  assert.deepEqual(titles(queue), []);
  assert.equal(queue.current.track.title, 'a');
});

test('empty fires only when the queue runs out on its own', async () => {
  const { queue, player } = setup();
  let empty = 0;
  queue.on('empty', () => empty++);
  queue.enqueue(track('a'), 'u');
  await setImmediate();
  player.end();
  assert.equal(empty, 1);
  queue.enqueue(track('b'), 'u');
  await setImmediate();
  queue.stop();
  assert.equal(empty, 1);
});

test('restart swaps the stream at a new position without advancing', async () => {
  const { queue, signals } = setup();
  queue.enqueue([track('a'), track('b')], 'u');
  await setImmediate();
  const first = queue.current;
  assert.equal(await queue.restart(30_000), true);
  assert.equal(queue.current, first);
  assert.equal(queue.current.seek, 30_000);
  assert.ok(signals[0].aborted, 'old stream is closed');
  assert.deepEqual(titles(queue), ['b']);
});

test('a song cut off midway resumes where it stopped, with a limit', async () => {
  const { queue, player } = setup();
  queue.enqueue([track('cut', { duration: 200, cutAt: 40_000 }), track('b')], 'u');
  await setImmediate();
  const item = queue.current;
  for (const position of [40_000, 80_000, 120_000]) {
    player.end();
    await setImmediate();
    assert.equal(queue.current, item);
    assert.equal(item.seek, position);
  }
  player.end();
  await setImmediate();
  assert.equal(queue.current.track.title, 'b');
});

test('copies YouTube Opus, re-encodes everything else', () => {
  const opus = { url: 'https://www.youtube.com/watch?v=x', info: '{"acodec":"opus"}' };
  assert.deepEqual(audioCodec(opus, 100), ['-c:a', 'copy']);
  assert.ok(audioCodec(opus, 50).includes('libopus'));
  assert.ok(audioCodec({ ...opus, info: '{"acodec":"mp4a.40.2"}' }, 100).includes('libopus'));
  assert.ok(audioCodec({ ...opus, url: 'https://soundcloud.com/a/b' }, 100).includes('libopus'));
});

// --- Panels -------------------------------------------------------------------------------

test('music panels build valid Components V2 payloads', async () => {
  const { queue } = setup();
  assert.match(JSON.stringify(queueMessage(queue)), /La cola está vacía/);
  queue.enqueue(track('[Official] *song*', { author: 'Artist', thumbnail: 'https://i.ytimg.com/vi/x/hqdefault.jpg' }), '1');
  queue.enqueue(Array.from({ length: 23 }, (_, i) => track(`song${i}`, { duration: null, live: i === 0 })), '2');
  await setImmediate();

  const payloads = [
    nowPlayingMessage(queue, { note: 'nota' }),
    addedMessage(queue, queue.pending.slice(0, 1), { position: 1 }),
    addedMessage(queue, queue.pending, { position: 1, playlist: { title: 'Lista', url: 'https://www.youtube.com/playlist?list=x' } }),
    queueMessage(queue, 1),
    queueMessage(queue, 99),
  ];
  for (const payload of payloads) {
    const json = payload.components.map(component => component.toJSON());
    assert.ok(JSON.stringify(json).length < 4000);
    assert.deepEqual(payload.allowedMentions, { parse: [] });
  }
  const nowPlaying = JSON.stringify(payloads[0].components.map(c => c.toJSON()));
  assert.match(nowPlaying, /hqdefault/, 'shows the cover');
  assert.match(nowPlaying, /Artist/);
  assert.match(JSON.stringify(payloads[4].components.map(c => c.toJSON())), /Página 3\/3/);
  assert.equal(trackLink({ title: '[x]', url: 'https://a.b' }), '[\\(x\\)](https://a.b)'.replace(/\\/g, ''));
});

// --- YouTube cookies ----------------------------------------------------------------------

test('cookies: keeps rotated ones, never a logged-out jar, and reports expiry', () => {
  const line = (name, value) => `.youtube.com\tTRUE\t/\tTRUE\t0\t${name}\t${value}\n`;
  const jarText = (token, login = true) => '# Netscape HTTP Cookie File\n' + line('SAPISID', 'a')
    + line('__Secure-1PSIDTS', token) + (login ? line('LOGIN_INFO', 'b') : '');
  const directory = mkdtempSync(join(tmpdir(), 'botuseful-test-'));
  const file = join(directory, 'cookies.txt');
  try {
    assert.deepEqual(new CookieJar(null).argsFor(directory), []);
    assert.equal(new CookieJar(null).status, 'missing');
    assert.equal(new CookieJar(jarText('old', false)).status, 'logged-out');

    const jar = new CookieJar(jarText('old'));
    assert.deepEqual(jar.argsFor(directory), ['--cookies', file]);
    writeFileSync(file, jarText('new'));
    jar.saveFrom(directory);
    jar.argsFor(directory);
    assert.match(readFileSync(file, 'utf8'), /1PSIDTS\tnew/);

    writeFileSync(file, jarText('bad', false));
    jar.saveFrom(directory);
    assert.match(jar.text, /1PSIDTS\tnew/);

    jar.inspect('WARNING: something else');
    assert.equal(jar.status, 'loaded');
    jar.inspect('WARNING: [youtube] The provided YouTube account cookies are no longer valid. They have');
    assert.equal(jar.status, 'expired');
  } finally {
    rmSync(directory, { recursive: true, force: true });
  }
});

test('the bot check error says what is wrong with the cookies', () => {
  const error = "abc: Sign in to confirm you\u2019re not a bot. Use --cookies";
  assert.match(explainFailure(error, 'missing'), /Secret File/);
  assert.match(explainFailure(error, 'expired'), /caducaron/);
  assert.match(explainFailure('Video unavailable', 'loaded'), /Video unavailable/);
});
