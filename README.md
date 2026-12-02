# botuseful

Bot de Discord con solo dos comandos slash:

| Comando | Qué hace |
| --- | --- |
| `/join channel:<canal de voz>` | El bot entra a ese canal de voz (o se mueve a él). |
| `/leave channel:<canal de voz>` | El bot sale de ese canal de voz. |

### Call infinita

Después de `/join`, el bot **no se va nunca por su cuenta**: se queda aunque el canal esté vacío, se reconecta si se cae la conexión o si alguien lo desconecta, y vuelve a entrar al canal al reiniciarse. Solo sale con `/leave`. Si alguien lo mueve a otro canal, se queda en el nuevo.

El canal se guarda en `data/voice-state.json`. En hosts sin disco persistente (Render gratis) ese archivo se borra en cada deploy, así que pon el ID del canal en `VOICE_CHANNEL_ID` para que entre siempre al arrancar.

Todas las respuestas son mensajes **ephemeral** con **Components V2**: solo los ve el usuario que ejecutó el comando.

## Requisitos

- Node.js 22.12 o superior
- Una aplicación con bot en el [Discord Developer Portal](https://discord.com/developers/applications)

## Configuración

1. Instala las dependencias:
   ```bash
   npm install
   ```
2. Copia `.env.example` como `.env` y rellena los valores:
   ```env
   DISCORD_TOKEN=   # Bot -> Reset Token
   CLIENT_ID=       # OAuth2 -> Client ID
   CLIENT_SECRET=   # OAuth2 -> Client Secret
   GUILD_ID=        # Opcional: servidor de pruebas (comandos al instante)
   VOICE_CHANNEL_ID= # Opcional: canal de voz al que entra siempre al arrancar
   ```
   El archivo `.env` está en `.gitignore`, así que nunca se sube al repositorio.
3. Invita el bot a tu servidor con los scopes `bot` y `applications.commands` y los permisos **Ver canal** y **Conectar**:
   ```
   https://discord.com/oauth2/authorize?client_id=TU_CLIENT_ID&scope=bot+applications.commands&permissions=1049600
   ```

## Uso

```bash
npm start
```

Al arrancar, el bot registra `/join` y `/leave` automáticamente. Si `GUILD_ID` está vacío se registran globalmente (pueden tardar un poco en aparecer); con `GUILD_ID` aparecen al instante en ese servidor.

También puedes registrarlos sin arrancar el bot con `npm run deploy`.

## Estructura

```
src/
  index.js     # Cliente de Discord y manejo de interacciones
  commands.js  # /join y /leave
  voice.js     # Conexión de voz persistente y reconexión
  store.js     # Canal guardado por servidor (data/voice-state.json)
  ui.js        # Mensajes ephemeral con Components V2
  deploy.js    # Registro de comandos slash
  config.js    # Lectura y validación del .env
```

## Desplegar en Render

1. En Render: **New -> Blueprint** y elige este repositorio (usa `render.yaml`), o crea un **Web Service** con build `npm ci` y start `npm start`.
2. En **Environment**, añade `DISCORD_TOKEN`, `CLIENT_ID`, `CLIENT_SECRET` y (opcionales) `GUILD_ID` y `VOICE_CHANNEL_ID`. El `.env` no se sube al repositorio.
3. El bot abre un health check HTTP en `$PORT` (responde `ok` cuando está conectado a Discord), que Render necesita para los Web Services.

> En el plan gratuito, Render apaga el servicio tras ~15 min sin tráfico HTTP. Para evitarlo, el bot se hace ping a sí mismo (`RENDER_EXTERNAL_URL`) cada 10 minutos; se desactiva con `KEEP_ALIVE=false`. Un servicio 24/7 consume ~744 de las 750 horas gratis al mes, así que no tengas otro servicio gratis encendido a la vez. Para algo más fiable, usa un plan de pago o un monitor externo (por ejemplo UptimeRobot) que haga ping a la URL.
