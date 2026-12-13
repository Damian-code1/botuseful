import {
  ContainerBuilder,
  MessageFlags,
  SeparatorBuilder,
  SeparatorSpacingSize,
  TextDisplayBuilder,
} from 'discord.js';

const COLORS = {
  success: 0x57f287,
  error: 0xed4245,
  warn: 0xfee75c,
  info: 0x5865f2,
};

/** Components V2 message payload. Mentions are shown but never ping anyone. */
export function message(components, { ephemeral = false } = {}) {
  return {
    components,
    flags: MessageFlags.IsComponentsV2 | (ephemeral ? MessageFlags.Ephemeral : 0),
    allowedMentions: { parse: [] },
  };
}

/**
 * Components V2 panel. Visible to everyone, except 'error' and 'warn' (problems only the
 * user who ran the command needs to see).
 * @param {'success' | 'error' | 'warn' | 'info'} kind
 */
export function panel(kind, title, description, { ephemeral = kind === 'error' || kind === 'warn' } = {}) {
  const container = new ContainerBuilder()
    .setAccentColor(COLORS[kind])
    .addTextDisplayComponents(new TextDisplayBuilder().setContent(`### ${title}`))
    .addTextDisplayComponents(new TextDisplayBuilder().setContent(description));
  if (ephemeral) {
    container
      .addSeparatorComponents(new SeparatorBuilder().setDivider(true).setSpacing(SeparatorSpacingSize.Small))
      .addTextDisplayComponents(new TextDisplayBuilder().setContent('-# Solo tú puedes ver este mensaje'));
  }
  return message([container], { ephemeral });
}

const isEphemeral = payload => (Number(payload.flags) & MessageFlags.Ephemeral) !== 0;

/**
 * Replies, edits a deferred reply, or (when a public deferred reply must become private)
 * deletes it and sends the private message as a follow-up.
 */
export async function respond(interaction, payload) {
  if (!interaction.deferred && !interaction.replied) return interaction.reply(payload);
  if (isEphemeral(payload) && !interaction.ephemeral) {
    await interaction.deleteReply().catch(() => {});
    return interaction.followUp(payload);
  }
  return interaction.editReply({ ...payload, flags: MessageFlags.IsComponentsV2 });
}
