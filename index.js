import 'dotenv/config';
import axios from 'axios';
import {
  Client,
  GatewayIntentBits,
  ActionRowBuilder,
  ButtonBuilder,
  ButtonStyle,
  EmbedBuilder,
  ModalBuilder,
  TextInputBuilder,
  TextInputStyle,
  Events
} from 'discord.js';

const EMERGENCY_CHANNEL_NAME = 'emergency';

// Voting rules
const VOTE_THRESHOLD = Number(process.env.VOTE_THRESHOLD || 3);
const VOTE_TIMEOUT_MINUTES = Number(process.env.VOTE_TIMEOUT_MINUTES || 30);

// Cooldown rule (5 minutes)
const DRAFT_COOLDOWN_MS = 5 * 60 * 1000;
const lastDraftAtByUser = new Map(); // userId -> timestamp(ms)

// LINE
const LINE_ACCESS_TOKEN = process.env.LINE_CHANNEL_ACCESS_TOKEN;
const LINE_GROUP_ID = process.env.LINE_GROUP_ID;

async function linePushText(text) {
  if (!LINE_GROUP_ID) throw new Error('LINE_GROUP_ID missing');
  await axios.post(
    'https://api.line.me/v2/bot/message/push',
    { to: LINE_GROUP_ID, messages: [{ type: 'text', text }] },
    { headers: { Authorization: `Bearer ${LINE_ACCESS_TOKEN}` } }
  );
}

/**
 * In-memory store:
 * key = draft message id
 * value = { createdAt, authorId, issue, details, when, votes:Set(userId), voters:[{id, tag}], sent:boolean, rejected:boolean }
 *
 * NOTE: If bot restarts, drafts are lost. For production, store in DB.
 */
const drafts = new Map();

const client = new Client({
  intents: [GatewayIntentBits.Guilds]
});

client.once(Events.ClientReady, () => {
  console.log(`✅ Logged in as ${client.user.tag}`);
});

function inEmergencyChannel(interaction) {
  const ch = interaction.channel;
  return ch && ch.name === EMERGENCY_CHANNEL_NAME;
}

function buildDraftEmbed(draft, guildName) {
  const voteCount = draft.votes.size;
  const votersList =
    draft.voters.length > 0
      ? draft.voters.map(v => `• ${v.tag}`).join('\n')
      : '—';

  const status =
    draft.sent ? '✅ Approved & Sent to LINE'
    : draft.rejected ? '❌ Rejected'
    : `🟡 Waiting for votes (${voteCount}/${VOTE_THRESHOLD})`;

  return new EmbedBuilder()
    .setTitle('🚨 Emergency Draft')
    .setDescription(`**Status:** ${status}`)
    .addFields(
      { name: 'Server / Guild', value: guildName || '—', inline: false },
      { name: 'Issue', value: draft.issue || '—', inline: false },
      { name: 'Details', value: draft.details || '—', inline: false },
      { name: 'When', value: draft.when || '—', inline: true },
      { name: 'Votes', value: `${voteCount}/${VOTE_THRESHOLD}`, inline: true },
      { name: 'Voters', value: votersList, inline: false }
    )
    .setTimestamp(new Date(draft.createdAt));
}

function buildButtons(disabled = false) {
  return [
    new ActionRowBuilder().addComponents(
      new ButtonBuilder()
        .setCustomId('emg_vote')
        .setLabel('Vote (Approve)')
        .setStyle(ButtonStyle.Success)
        .setDisabled(disabled),
      new ButtonBuilder()
        .setCustomId('emg_unvote')
        .setLabel('Remove Vote')
        .setStyle(ButtonStyle.Secondary)
        .setDisabled(disabled),
      new ButtonBuilder()
        .setCustomId('emg_reject')
        .setLabel('Reject')
        .setStyle(ButtonStyle.Danger)
        .setDisabled(disabled)
    )
  ];
}

function isExpired(draft) {
  const ms = VOTE_TIMEOUT_MINUTES * 60 * 1000;
  return Date.now() - draft.createdAt > ms;
}

function msToCooldownText(ms) {
  const s = Math.ceil(ms / 1000);
  const m = Math.floor(s / 60);
  const r = s % 60;
  if (m <= 0) return `${r}s`;
  return `${m}m ${r}s`;
}

client.on(Events.InteractionCreate, async (interaction) => {
  try {
    // Slash command => open modal
    if (interaction.isChatInputCommand() && interaction.commandName === 'emergency') {
      if (!inEmergencyChannel(interaction)) {
        return interaction.reply({
          content: `❌ Use this command only in #${EMERGENCY_CHANNEL_NAME}`,
          ephemeral: true
        });
      }

      // Cooldown check (5 minutes per user)
      const now = Date.now();
      const last = lastDraftAtByUser.get(interaction.user.id) || 0;
      const remaining = DRAFT_COOLDOWN_MS - (now - last);
      if (remaining > 0) {
        return interaction.reply({
          content: `⏳ Cooldown: you can create a new draft in **${msToCooldownText(remaining)}**.`,
          ephemeral: true
        });
      }

      const modal = new ModalBuilder()
        .setCustomId('emg_modal')
        .setTitle('Emergency Report');

      const issue = new TextInputBuilder()
        .setCustomId('issue')
        .setLabel('Issue (short title)')
        .setStyle(TextInputStyle.Short)
        .setRequired(true)
        .setMaxLength(80);

      const details = new TextInputBuilder()
        .setCustomId('details')
        .setLabel('Problem details (what happened?)')
        .setStyle(TextInputStyle.Paragraph)
        .setRequired(true)
        .setMaxLength(1000);

      const when = new TextInputBuilder()
        .setCustomId('when')
        .setLabel('When did it happen? (e.g., now / 21:05 GMT+7)')
        .setStyle(TextInputStyle.Short)
        .setRequired(true)
        .setMaxLength(100);

      modal.addComponents(
        new ActionRowBuilder().addComponents(issue),
        new ActionRowBuilder().addComponents(details),
        new ActionRowBuilder().addComponents(when)
      );

      return interaction.showModal(modal);
    }

    // Modal submit => create draft message
    if (interaction.isModalSubmit() && interaction.customId === 'emg_modal') {
      if (!inEmergencyChannel(interaction)) {
        return interaction.reply({
          content: `❌ Submit emergencies only in #${EMERGENCY_CHANNEL_NAME}`,
          ephemeral: true
        });
      }

      // Set cooldown start time on successful submit
      lastDraftAtByUser.set(interaction.user.id, Date.now());

      const issue = interaction.fields.getTextInputValue('issue');
      const details = interaction.fields.getTextInputValue('details');
      const when = interaction.fields.getTextInputValue('when');

      // Auto-add creator vote
      const draft = {
        createdAt: Date.now(),
        authorId: interaction.user.id,
        issue,
        details,
        when,
        votes: new Set([interaction.user.id]),
        voters: [{ id: interaction.user.id, tag: interaction.user.tag }],
        sent: false,
        rejected: false
      };

      const embed = buildDraftEmbed(draft, interaction.guild?.name);

      // Ping @everyone in the draft post
      const msg = await interaction.reply({
        content: '@everyone 🚨 New emergency draft — please vote to approve.',
        embeds: [embed],
        components: buildButtons(false),
        fetchReply: true,
        allowedMentions: { parse: ['everyone'] }
      });

      drafts.set(msg.id, draft);

      // If creator vote already reaches threshold (ex: threshold=1), auto send immediately
      if (draft.votes.size >= VOTE_THRESHOLD) {
        const lineText =
          `🚨 EMERGENCY ALERT\n` +
          `Guild: ${interaction.guild?.name ?? '—'}\n` +
          `Issue: ${draft.issue}\n` +
          `When: ${draft.when}\n` +
          `Details: ${draft.details}\n` +
          `Approved by (${draft.voters.length}): ${draft.voters.map(v => v.tag).join(', ')}`;

        await linePushText(lineText);

        draft.sent = true;

        await interaction.editReply({
          embeds: [buildDraftEmbed(draft, interaction.guild?.name)],
          components: buildButtons(true)
        });
      }

      return;
    }

    // Buttons (vote/unvote/reject)
    if (interaction.isButton()) {
      if (!inEmergencyChannel(interaction)) {
        return interaction.reply({
          content: `❌ Voting is only allowed in #${EMERGENCY_CHANNEL_NAME}`,
          ephemeral: true
        });
      }

      const msgId = interaction.message.id;
      const draft = drafts.get(msgId);

      if (!draft) {
        return interaction.reply({
          content: '❌ Draft not found (bot may have restarted). Create a new /emergency.',
          ephemeral: true
        });
      }

      if (draft.sent || draft.rejected) {
        return interaction.reply({ content: '❌ This draft is already closed.', ephemeral: true });
      }

      if (isExpired(draft)) {
        drafts.delete(msgId);
        await interaction.message.edit({ components: buildButtons(true) });
        return interaction.reply({
          content: `⌛ Vote expired (>${VOTE_TIMEOUT_MINUTES} min). Create a new /emergency.`,
          ephemeral: true
        });
      }

      const userId = interaction.user.id;
      const userTag = interaction.user.tag;

      if (interaction.customId === 'emg_vote') {
        if (draft.votes.has(userId)) {
          return interaction.reply({ content: 'You already voted ✅', ephemeral: true });
        }

        draft.votes.add(userId);
        draft.voters.push({ id: userId, tag: userTag });

        await interaction.update({
          embeds: [buildDraftEmbed(draft, interaction.guild?.name)],
          components: buildButtons(false)
        });

        if (draft.votes.size >= VOTE_THRESHOLD && !draft.sent) {
          const lineText =
            `🚨 EMERGENCY ALERT\n` +
            `Guild: ${interaction.guild?.name ?? '—'}\n` +
            `Issue: ${draft.issue}\n` +
            `When: ${draft.when}\n` +
            `Details: ${draft.details}\n` +
            `Approved by (${draft.voters.length}): ${draft.voters.map(v => v.tag).join(', ')}`;

          await linePushText(lineText);

          draft.sent = true;

          await interaction.message.edit({
            embeds: [buildDraftEmbed(draft, interaction.guild?.name)],
            components: buildButtons(true)
          });
        }
        return;
      }

      if (interaction.customId === 'emg_unvote') {
        // Do NOT allow creator to remove their own auto vote
        if (userId === draft.authorId) {
          return interaction.reply({ content: "❌ The creator's vote can't be removed.", ephemeral: true });
        }

        if (!draft.votes.has(userId)) {
          return interaction.reply({ content: "You haven't voted yet.", ephemeral: true });
        }

        draft.votes.delete(userId);
        draft.voters = draft.voters.filter(v => v.id !== userId);

        return interaction.update({
          embeds: [buildDraftEmbed(draft, interaction.guild?.name)],
          components: buildButtons(false)
        });
      }

      if (interaction.customId === 'emg_reject') {
        draft.rejected = true;

        await interaction.update({
          embeds: [buildDraftEmbed(draft, interaction.guild?.name)],
          components: buildButtons(true)
        });

        return;
      }
    }
  } catch (err) {
    console.error(err);
    if (interaction.isRepliable()) {
      try {
        await interaction.reply({ content: '❌ Error happened. Check logs.', ephemeral: true });
      } catch {}
    }
  }
});

client.login(process.env.DISCORD_TOKEN);