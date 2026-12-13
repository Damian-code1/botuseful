import { createServer } from 'node:http';
import { Client, Events, GatewayIntentBits } from 'discord.js';
import { config } from './config.js';
import { commands } from './commands.js';
import { deployCommands } from './deploy.js';
import { handleMusicButton } from './music-commands.js';
import { panel } from './ui.js';
import { restoreChannels } from './voice.js';

const client = new Client({
  intents: [GatewayIntentBits.Guilds, GatewayIntentBits.GuildVoiceStates],
});

client.once(Events.ClientReady, async (readyClient) => {
  console.log(`Conectado como ${readyClient.user.tag}`);
  try {
    await deployCommands();
  } catch (error) {
    console.error('Error registrando comandos:', error);
  }
  await restoreChannels(readyClient);
});

// If the bot is invited after it started, register the commands again.
client.on(Events.GuildCreate, async (guild) => {
  console.log(`Añadido al servidor ${guild.name} (${guild.id})`);
  if (config.guildId && guild.id !== config.guildId) return;
  try {
    await deployCommands();
  } catch (error) {
    console.error('Error registrando comandos:', error);
  }
});

client.on(Events.InteractionCreate, async (interaction) => {
  if (!interaction.inCachedGuild()) return;

  let run;
  if (interaction.isChatInputCommand()) {
    const command = commands.get(interaction.commandName);
    if (!command) return;
    run = () => command.execute(interaction);
  } else if (interaction.isButton() && interaction.customId.startsWith('music:')) {
    run = () => handleMusicButton(interaction);
  } else {
    return;
  }

  try {
    await run();
  } catch (error) {
    console.error(`Error en ${interaction.commandName ? '/' + interaction.commandName : interaction.customId}:`, error);
    const reply = panel('error', 'Algo salió mal', 'Ocurrió un error al ejecutar el comando.');
    try {
      if (interaction.deferred || interaction.replied) {
        await interaction.followUp(reply);
      } else {
        await interaction.reply(reply);
      }
    } catch {
      // The interaction may have expired; nothing else to do.
    }
  }
});

client.login(config.token);

// Render (and similar hosts) expect a web service to listen on $PORT.
if (process.env.PORT) {
  createServer((_req, res) => {
    const ok = client.isReady();
    res.writeHead(ok ? 200 : 503, { 'Content-Type': 'text/plain' });
    res.end(ok ? 'ok' : 'starting');
  }).listen(process.env.PORT, () => {
    console.log(`Health check escuchando en el puerto ${process.env.PORT}`);
  });
}

// Render's free plan sleeps after ~15 min without inbound HTTP traffic, which would drop
// the bot from the call. Render sets RENDER_EXTERNAL_URL; ping it every 10 minutes.
const keepAliveUrl = process.env.RENDER_EXTERNAL_URL;
if (keepAliveUrl && process.env.KEEP_ALIVE !== 'false') {
  setInterval(() => {
    fetch(keepAliveUrl).catch((error) => console.error('Keep-alive falló:', error.message));
  }, 10 * 60 * 1000);
  console.log(`Keep-alive activo: ${keepAliveUrl} cada 10 min`);
}
