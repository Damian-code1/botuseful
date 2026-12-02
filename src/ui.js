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
  info: 0x5865f2,
};

/**
 * Builds an ephemeral Components V2 reply (only the user who ran the command sees it).
 * @param {'success' | 'error' | 'info'} kind
 * @param {string} title
 * @param {string} description
 */
export function panel(kind, title, description) {
  const container = new ContainerBuilder()
    .setAccentColor(COLORS[kind])
    .addTextDisplayComponents(new TextDisplayBuilder().setContent(`### ${title}`))
    .addTextDisplayComponents(new TextDisplayBuilder().setContent(description))
    .addSeparatorComponents(
      new SeparatorBuilder().setDivider(true).setSpacing(SeparatorSpacingSize.Small),
    )
    .addTextDisplayComponents(
      new TextDisplayBuilder().setContent(`-# Solo tú puedes ver este mensaje`),
    );

  return {
    components: [container],
    flags: MessageFlags.IsComponentsV2 | MessageFlags.Ephemeral,
  };
}
