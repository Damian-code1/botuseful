import { test } from 'node:test';
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { setImmediate } from 'node:timers/promises';
import { commands } from '../src/commands.js';
import { parseLink, resolveSource } from '../src/sources.js';
import { MusicQueue } from '../src/music.js';

test('/play has a required link and handles missing voice channel', async () => {
  const play = commands.get('play');
  const [link] = play.data.toJSON().options;
  assert.equal(link.name, 'link');
  assert.equal(link.required, true);
  const response = await play.execute({ member: { voice: {} }, reply: body => body });
  assert.match(JSON.stringify(response), /Entra a un canal/);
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

test('rejects non-track, untrusted and malformed input', () => {
  for (const input of ['file:///etc/test', 'http://soundcloud.com/a/b', 'https://127.0.0.1/a',
    'https://youtube.com.example.com/abc', 'https://youtube.com@other.com/a',
    'https://www.youtube.com/playlist?list=test', 'https://soundcloud.com:8080/a/b',
    'https://open.spotify.com/playlist/1', 'ytsearch1:abc', '--ignore-config']) {
    assert.equal(parseLink(input), null, input);
  }
});

test('catalogs look up the artist and title before searching YouTube', async t => {
  const entity = { title: 'Song', artists: [{ name: 'Artist' }] };
  const data = { props: { pageProps: { state: { data: { entity } } } } };
  t.mock.method(globalThis, 'fetch', async endpoint => {
    if (endpoint.includes('spotify')) return new Response('<script id="__NEXT_DATA__">' + JSON.stringify(data) + '</script>');
    if (endpoint.includes('itunes')) return Response.json({results: [{trackName: 'Song', artistName: 'Artist'}]});
    return Response.json({title: 'Song', artist: {name: 'Artist'}});
  });
  for (const provider of ['Spotify', 'Apple Music', 'Deezer']) {
    const source = await resolveSource({ provider, id: '123', country: 'uy' }, new AbortController().signal);
    assert.equal(source, 'ytsearch1:Artist Song audio');
  }
});

function setup() {
  const connection = new EventEmitter();
  connection.subscribe = () => {};
  const player = new EventEmitter();
  player.stop = () => player.emit('idle');
  player.play = track => player.emit(track === 'broken' ? 'idle' : 'playing');
  const signals = [];
  const queue = new MusicQueue(connection, async (track, signal) => {
    signals.push(signal);
    if (track === 'loading') await setImmediate();
    return track;
  }, player);
  return { queue, player, connection, signals };
}

test('advances once on idle, skips a broken item and cleans up on leave', async () => {
  const { queue, player, connection, signals } = setup();
  assert.equal(await queue.enqueue('first').started, 'playing');
  const broken = queue.enqueue('broken');
  const last = queue.enqueue('last');
  assert.equal(last.position, 2);
  player.emit('idle');
  assert.equal(await broken.started, 'failed');
  assert.equal(await last.started, 'playing');
  const pending = queue.enqueue('pending');
  connection.emit('destroyed');
  assert.equal(await pending.started, 'cancelled');
  assert.equal(queue.current, null);
  assert.equal(signals.length, 3);
  assert.ok(signals.every(signal => signal.aborted));
});

test('skipping a loading track and stopping never restarts it or affects another guild', async () => {
  const { queue } = setup();
  const other = setup().queue;
  const first = queue.enqueue('loading');
  const next = queue.enqueue('next');
  other.enqueue('separate');
  queue.finish('cancelled');
  assert.equal(await first.started, 'cancelled');
  assert.equal(await next.started, 'playing');
  queue.stop();
  await setImmediate();
  assert.equal(queue.current, null);
  assert.equal(other.current.track, 'separate');
  other.stop();
});
