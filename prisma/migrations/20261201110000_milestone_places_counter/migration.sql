-- A milestone can count private Places visited (api#523). On its own: a new
-- enum value can't be used in the transaction that adds it, and the next
-- migration inserts the milestone that uses it.
ALTER TYPE "MilestoneCounter" ADD VALUE IF NOT EXISTS 'places' AFTER 'venues';
