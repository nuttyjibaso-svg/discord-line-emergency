import 'dotenv/config';
import { REST, Routes, SlashCommandBuilder } from 'discord.js';

const cmd = new SlashCommandBuilder()
  .setName('emergency')
  .setDescription('Create an emergency draft and start a vote');

const rest = new REST({ version: '10' }).setToken(process.env.DISCORD_TOKEN);

async function main() {
  await rest.put(
    Routes.applicationGuildCommands(
      process.env.DISCORD_CLIENT_ID,
      process.env.DISCORD_GUILD_ID
    ),
    { body: [cmd.toJSON()] }
  );
  console.log('✅ Slash command registered: /emergency');
}

main().catch(console.error);
