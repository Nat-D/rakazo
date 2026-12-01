-- Per-bot limits for bots that take untrusted input. All three are NULL by default, which keeps
-- today's behaviour (the two lists are JSON arrays of strings, since Prisma has no nullable list): enabledBuiltinTools is an allow-list of tool names, messageBotRecipients
-- limits whom the bot may message (and stops it accepting bot messages), and
-- chatHistoryRetentionDays keeps its chat for a shorter time than the install-wide setting.
ALTER TABLE "bots" ADD COLUMN "enabledBuiltinTools" JSONB;
ALTER TABLE "bots" ADD COLUMN "messageBotRecipients" JSONB;
ALTER TABLE "bots" ADD COLUMN "chatHistoryRetentionDays" INTEGER;
