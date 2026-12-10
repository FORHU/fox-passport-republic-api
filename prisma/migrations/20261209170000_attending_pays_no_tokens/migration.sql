-- api#606: attending an event pays XP but no Tokens. Existing grants stay as they are.
UPDATE "reward_rules" SET "coins" = 0 WHERE "action" = 'attend_event';
