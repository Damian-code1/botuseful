import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

const HEADER = /^# (Netscape )?HTTP Cookie File/m;

/** Same rule yt-dlp uses: a logged-in jar has LOGIN_INFO and some SAPISID cookie. */
export function isLoggedIn(jar) {
  return /\tLOGIN_INFO\t\S/.test(jar) && /\t(SAPISID|__Secure-[13]PAPISID)\t\S/.test(jar);
}

/**
 * YouTube account cookies (Netscape cookies.txt). YouTube rotates them while they are used,
 * so the jar yt-dlp writes back replaces ours; reusing the original ones gets them revoked.
 */
export class CookieJar {
  /** @type {'missing' | 'logged-out' | 'loaded' | 'expired'} */
  status = 'missing';
  text = null;

  constructor(text) {
    if (!text) return;
    this.text = text;
    this.status = isLoggedIn(text) ? 'loaded' : 'logged-out';
  }

  /** Writes a private copy for one yt-dlp run and returns its arguments. */
  argsFor(directory) {
    if (!this.text) return [];
    const file = join(directory, 'cookies.txt');
    writeFileSync(file, this.text, { mode: 0o600 });
    return ['--cookies', file];
  }

  /** Keeps the rotated cookies of a successful run, never a jar that lost the session. */
  saveFrom(directory) {
    if (!this.text) return;
    try {
      const updated = readFileSync(join(directory, 'cookies.txt'), 'utf8');
      if (!HEADER.test(updated) || !isLoggedIn(updated)) return;
      this.text = updated;
      this.status = 'loaded';
    } catch (error) {
      console.warn('No pude guardar las cookies renovadas:', error.code);
    }
  }

  /** Looks for yt-dlp's "cookies are no longer valid" warning. */
  inspect(stderr) {
    if (!/cookies are no longer valid/i.test(stderr) || this.status === 'expired') return;
    this.status = 'expired';
    console.warn('Las cookies de YouTube caducaron: hay que exportarlas de nuevo.');
  }
}

// Sources, in order: YOUTUBE_COOKIES_FILE, a Render Secret File named youtube-cookies.txt,
// or YOUTUBE_COOKIES_BASE64.
function load() {
  try {
    const file = [process.env.YOUTUBE_COOKIES_FILE?.trim(), '/etc/secrets/youtube-cookies.txt']
      .find(path => path && existsSync(path));
    const base64 = process.env.YOUTUBE_COOKIES_BASE64?.trim();
    const text = file ? readFileSync(file, 'utf8')
      : base64 ? Buffer.from(base64, 'base64').toString('utf8') : null;
    if (!text) return null;
    if (!HEADER.test(text)) {
      console.warn('Las cookies de YouTube no están en formato Netscape (cookies.txt); se ignoran.');
      return null;
    }
    console.log(`Cookies de YouTube cargadas desde ${file ?? 'YOUTUBE_COOKIES_BASE64'}.`);
    if (!isLoggedIn(text)) console.warn('Esas cookies no tienen una sesión iniciada de YouTube.');
    return text;
  } catch (error) {
    console.warn('No pude leer las cookies de YouTube:', error.message);
    return null;
  }
}

export const youtubeCookies = new CookieJar(load());
