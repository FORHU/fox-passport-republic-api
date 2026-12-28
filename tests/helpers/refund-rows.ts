import { Prisma, type Refund } from "@prisma/client";

/**
 * `prisma.refund` in memory, for specs that mock the client: what
 * refund-outbox.ts needs to queue a refund and send it.
 */
export const refundRows = {
  rows: [] as Refund[],
  clear() {
    this.rows.length = 0;
  },
  table: {
    create: async ({ data }: { data: Partial<Refund> }) => {
      const row = {
        id: `refund-${refundRows.rows.length + 1}`,
        providerReference: null,
        nextAttemptAt: null,
        attempts: 0,
        lastError: null,
        ...data,
        amount: new Prisma.Decimal(data.amount ?? 0),
      } as Refund;
      refundRows.rows.push(row);
      return { ...row };
    },
    updateMany: async ({
      where,
      data,
    }: {
      where: { id: string; status: string; nextAttemptAt?: { lte: Date } };
      data: Record<string, unknown>;
    }) => {
      const row = refundRows.rows.find(
        (r) =>
          r.id === where.id &&
          r.status === where.status &&
          (!where.nextAttemptAt ||
            (r.nextAttemptAt && r.nextAttemptAt <= where.nextAttemptAt.lte)),
      );
      if (!row) return { count: 0 };
      const { attempts, ...rest } = data;
      Object.assign(row, rest, attempts && { attempts: row.attempts + 1 });
      return { count: 1 };
    },
    // None was made in Stripe's dashboard.
    count: async () => 0,
    findUniqueOrThrow: async ({ where }: { where: { id: string } }) => ({
      ...refundRows.rows.find((r) => r.id === where.id)!,
    }),
  },
};
