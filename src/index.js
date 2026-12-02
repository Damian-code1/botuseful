import { Client, Events, GatewayIntentBits } from 'discord.js';
import { config } from './config.js';
import { commands } from './commands.js';
import { deployCommands } from './deploy.js';
import { panel } from './ui.js';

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
});

client.on(Events.InteractionCreate, async (interaction) => {
  if (!interaction.isChatInputCommand() || !interaction.inCachedGuild()) return;

  const command = commands.get(interaction.commandName);
  if (!command) return;

  try {
    await command.execute(interaction);
  } catch (error) {
    console.error(`Error en /${interaction.commandName}:`, error);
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
