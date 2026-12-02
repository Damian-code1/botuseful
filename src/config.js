import 'dotenv/config';

const required = ['DISCORD_TOKEN', 'CLIENT_ID', 'CLIENT_SECRET'];
const missing = required.filter((key) => !process.env[key]?.trim());

if (missing.length > 0) {
  console.error(`Faltan variables en el .env: ${missing.join(', ')}`);
  process.exit(1);
}

export const config = {
  token: process.env.DISCORD_TOKEN.trim(),
  clientId: process.env.CLIENT_ID.trim(),
  clientSecret: process.env.CLIENT_SECRET.trim(),
  guildId: process.env.GUILD_ID?.trim() || null,
};
