# botuseful

Entra a un canal de voz de Discord y usa `/play link:https://youtu.be/aqz-KE-bpKQ`. Si hay música sonando, el bot añade el tema a la cola del servidor. No necesitas usar `/join` primero.

| Comando | Qué hace |
| --- | --- |
| `/play link:<URL>` | Reproduce un tema o lo añade al final de la cola. |
| `/pause` y `/resume` | Pausan y reanudan la música. |
| `/skip` | Salta el tema actual, incluso durante la carga. |
| `/stop` | Detiene la música y vacía la cola sin salir del canal. |
| `/join channel:<canal de voz>` | El bot entra a ese canal de voz (o se mueve a él). |
| `/leave channel:<canal de voz>` | Vacía la cola y desconecta al bot. |

### Enlaces y cola

- Usa enlaces HTTPS públicos individuales de YouTube, YouTube Music, SoundCloud, Bandcamp, Vimeo, Mixcloud, Dailymotion, TikTok o Twitch. La disponibilidad depende del sitio y del servidor donde se ejecuta el bot.
- Con enlaces de canción de Spotify (`open.spotify.com/track/…`), Apple Music o Deezer, el bot consulta el título y el artista y reproduce el primer resultado de YouTube. Puede ser otra versión. Para elegir una grabación concreta, usa su enlace de YouTube.
- No se cargan listas completas, archivos privados ni contenido que requiera iniciar sesión. Si falla un tema, la cola avanza al siguiente.
- Usa un canal de voz normal. Los controles de música requieren estar en el mismo canal que el bot. Si está en otro, puedes moverlo con `/join`.
- Cada servidor admite 30 temas en espera. La cola se guarda en memoria y se pierde al reiniciar o destruir la conexión.

### Call infinita

Después de `/join` o `/play`, el bot se queda aunque el canal esté vacío, intenta reconectarse si se cae la conexión y vuelve a entrar al canal al reiniciarse. Solo sale con `/leave`. Si alguien lo mueve a otro canal, se queda en el nuevo.

El canal se guarda en `data/voice-state.json`. En hosts sin disco persistente (Render gratis) ese archivo se borra en cada deploy, así que pon el ID del canal en `VOICE_CHANNEL_ID` para que entre siempre al arrancar.

Todas las respuestas son mensajes **ephemeral** con **Components V2**: solo los ve el usuario que ejecutó el comando.

## Requisitos

- Node.js 22.12 o superior
- Python 3.10 o superior con pip para yt-dlp. FFmpeg se instala con npm.
- Una aplicación con bot en el [Discord Developer Portal](https://discord.com/developers/applications)

## Configuración

1. Instala las dependencias:
   ```bash
   npm ci
   npm run music:setup
   ```
   Si Python solo está disponible como `python3`, ejecuta `python3 -m pip install --target .python -r requirements.txt` en lugar de `npm run music:setup`.
2. Copia `.env.example` como `.env` y rellena los valores:
   ```env
   DISCORD_TOKEN=   # Bot -> Reset Token
   CLIENT_ID=       # OAuth2 -> Client ID
   CLIENT_SECRET=   # OAuth2 -> Client Secret
   GUILD_ID=        # Opcional: servidor de pruebas (comandos al instante)
   VOICE_CHANNEL_ID= # Opcional: canal de voz al que entra siempre al arrancar
   ```
   El archivo `.env` está en `.gitignore`, así que nunca se sube al repositorio.
3. Invita el bot a tu servidor con los scopes `bot` y `applications.commands` y los permisos **Ver canal**, **Conectar** y **Hablar**. Si ya está invitado, comprueba esos permisos en el canal.
   ```
   https://discord.com/oauth2/authorize?client_id=TU_CLIENT_ID&scope=bot+applications.commands&permissions=3146752
   ```

## Uso

```bash
npm start
```

Al arrancar, el bot registra los siete comandos automáticamente. Si `GUILD_ID` está vacío se registran globalmente. Con `GUILD_ID` se registran en ese servidor.

También puedes registrarlos sin arrancar el bot con `npm run deploy`. Ejecuta `npm test` para probar los comandos, los enlaces y la cola sin conectarte a Discord.

## Estructura

```
src/
  index.js     # Cliente de Discord y manejo de interacciones
  commands.js  # Comandos slash y controles de música
  music.js     # Cola y reproductor por conexión de voz
  sources.js   # Enlaces, metadatos y conversión de audio a Opus
  voice.js     # Conexión de voz persistente y reconexión
  store.js     # Canal guardado por servidor (data/voice-state.json)
  ui.js        # Mensajes ephemeral con Components V2
  deploy.js    # Registro de comandos slash
  config.js    # Lectura y validación del .env
```

## Desplegar en Render

1. Elige **New -> Blueprint** y este repositorio para usar `render.yaml`. Para un Web Service existente, usa `npm ci` o `npm install` y el inicio `npm start`. En Render, el script `postinstall` instala y comprueba yt-dlp.
2. En **Environment**, añade `DISCORD_TOKEN`, `CLIENT_ID`, `CLIENT_SECRET` y (opcionales) `GUILD_ID` y `VOICE_CHANNEL_ID`. El `.env` no se sube al repositorio.
3. El bot abre un health check HTTP en `$PORT` (responde `ok` cuando está conectado a Discord), que Render necesita para los Web Services.

> En el plan gratuito, Render apaga el servicio tras ~15 min sin tráfico HTTP. Para evitarlo, el bot se hace ping a sí mismo (`RENDER_EXTERNAL_URL`) cada 10 minutos; se desactiva con `KEEP_ALIVE=false`. Un servicio 24/7 consume ~744 de las 750 horas gratis al mes, así que no tengas otro servicio gratis encendido a la vez. Para algo más fiable, usa un plan de pago o un monitor externo (por ejemplo UptimeRobot) que haga ping a la URL.

## YouTube en Render: "Sign in to confirm you're not a bot"

YouTube bloquea las IPs de la mayoría de servidores en la nube. Para que `/play` funcione en Render, dale a yt-dlp las cookies de una cuenta de YouTube (usa una **cuenta secundaria**, no la principal: YouTube puede limitarla).

1. Instala en tu navegador una extensión que exporte cookies en formato **Netscape / cookies.txt** (por ejemplo "Get cookies.txt LOCALLY").
2. Abre una **ventana de incógnito**, inicia sesión en YouTube con la cuenta secundaria y abre `https://www.youtube.com/robots.txt`.
3. Exporta las cookies de `youtube.com` con la extensión y **cierra la ventana de incógnito** sin cerrar sesión (si sigues navegando, YouTube rota las cookies y dejan de valer).
4. En Render: **Environment → Secret Files → Add Secret File**, nombre `youtube-cookies.txt`, pega el contenido y guarda. Render lo monta en `/etc/secrets/youtube-cookies.txt`, y el bot lo usa solo.

Alternativas: `YOUTUBE_COOKIES_FILE` (ruta a un cookies.txt) o `YOUTUBE_COOKIES_BASE64` (el archivo en base64). Al arrancar, el log dice `Cookies de YouTube cargadas desde ...` si las encontró. Las cookies caducan: si vuelve el error, repite el proceso.
