/**
 * Public events (api#566) stay off until the team agrees to them and the
 * venue owner's agreement exists: set `PUBLIC_EVENTS=true` on the server to
 * list them and let citizens join.
 */
export const publicEventsOn = () => process.env.PUBLIC_EVENTS === "true";

const hours = (name: string, fallback: number) => {
  const value = Number(process.env[name]);
  return Number.isFinite(value) && value > 0 ? value : fallback;
};

/**
 * The owner's agreement before an event goes public (api#578), in hours:
 * how long each party has to answer, when they are reminded (after this many
 * hours), and how long the citizen has to pay once everyone agreed.
 */
export const publicAgreementHours = () => hours("PUBLIC_AGREEMENT_HOURS", 24);
export const publicAgreementReminderHours = () =>
  hours("PUBLIC_AGREEMENT_REMINDER_HOURS", 12);
export const publicPayHours = () => hours("PUBLIC_PAY_HOURS", 24);
