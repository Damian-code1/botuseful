import { pathToFileURL } from 'node:url';
import { REST, Routes } from 'discord.js';
import { config } from './config.js';
import { commands } from './commands.js';

/** Registers /join and /leave (in GUILD_ID if set, otherwise globally). */
export async function deployCommands() {
  const rest = new REST().setToken(config.token);
  const body = [...commands.values()].map((command) => command.data.toJSON());

  const route = config.guildId
    ? Routes.applicationGuildCommands(config.clientId, config.guildId)
    : Routes.applicationCommands(config.clientId);

  await rest.put(route, { body });
  console.log(
    `Comandos registrados (${body.length}) ${config.guildId ? `en el servidor ${config.guildId}` : 'globalmente'}.`,
  );
}

// Allow running directly: `npm run deploy`
if (import.meta.url === pathToFileURL(process.argv[1]).href) {
  deployCommands().catch((error) => {
    console.error('Error registrando comandos:', error);
    process.exit(1);
  });
}
