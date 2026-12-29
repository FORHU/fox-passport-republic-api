/** The database a payout tool was told to use, or a refusal. */
export function checkTarget(args: string[], url = process.env.DATABASE_URL) {
  if (!url) throw new Error("DATABASE_URL is not set");
  const { hostname, port, pathname } = new URL(url);
  const host = `${hostname}${port ? `:${port}` : ""}`;
  const database = decodeURIComponent(pathname.slice(1));
  const of = (name: string) =>
    args.find((a) => a.startsWith(`--${name}=`))?.slice(name.length + 3);
  if (of("expect-host") !== host || of("expect-db") !== database) {
    throw new Error(
      `Refusing to use ${host}/${database}: pass exact --expect-host and --expect-db values.`,
    );
  }
  return { host, database };
}
