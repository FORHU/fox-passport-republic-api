/**
 * Public events (api#566) stay off until the team agrees to them and the
 * venue owner's agreement exists: set `PUBLIC_EVENTS=true` on the server to
 * list them and let citizens join.
 */
export const publicEventsOn = () => process.env.PUBLIC_EVENTS === "true";
