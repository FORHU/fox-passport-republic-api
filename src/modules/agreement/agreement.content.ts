import { createHash } from "node:crypto";
import { Agreement, AgreementTemplateVersion, RoleType } from "@prisma/client";
import type { TermDefinition, Terms } from "./agreement.terms";

export interface Clause {
  key: string;
  heading: string;
  body: string;
}

/** The roles that sign an agreement. An Event Coordinator is a Provider. */
export const AGREEMENT_ROLES: readonly RoleType[] = [
  RoleType.eventFoxer,
  RoleType.venueFoxer,
  RoleType.providerFoxer,
  RoleType.investor,
];

/**
 * Clauses a version can't be published without. Only the Event Foxer's are
 * decided (api#941); the other roles get theirs when their text is written.
 */
export const REQUIRED_CLAUSES: Partial<Record<RoleType, readonly string[]>> = {
  eventFoxer: [
    "roles_and_responsibilities",
    "platform_exclusivity",
    "platform_commission",
    "revenue_sharing",
    "refund_liability",
    "cancellation",
    "supplier_replacement",
    "payout_settlement",
    "dispute_resolution",
    "fraud_and_violations",
    "termination",
    "amendments",
  ],
};

export function missingClauses(role: RoleType, clauses: Clause[]): string[] {
  const present = new Set(clauses.map((c) => c.key));
  return (REQUIRED_CLAUSES[role] ?? []).filter((key) => !present.has(key));
}

/**
 * Commercial terms a version can't be published without, each one required of
 * every agreement. As with the clauses, only the Event Foxer's are decided.
 */
export const REQUIRED_TERMS: Partial<
  Record<RoleType, readonly Pick<TermDefinition, "key" | "type">[]>
> = {
  eventFoxer: [
    { key: "platformCommissionPercent", type: "percentage" },
    { key: "payoutDays", type: "integer" },
    { key: "terminationNoticeDays", type: "integer" },
  ],
};

/** Keys missing from the definition, of another type, or left optional. */
export function missingTerms(
  role: RoleType,
  definition: TermDefinition[],
): string[] {
  return (REQUIRED_TERMS[role] ?? [])
    .filter(
      ({ key, type }) =>
        !definition.some((d) => d.key === key && d.type === type && d.required),
    )
    .map((t) => t.key);
}

/** Nobody has said yet what this role's agreement must hold. */
export const hasRequirements = (role: RoleType) =>
  Boolean(REQUIRED_CLAUSES[role] && REQUIRED_TERMS[role]);

/**
 * Text nobody has decided yet, or still marked as a draft, however it is
 * spaced or capitalised. Invisible characters are ignored.
 */
export const hasUnfinishedText = (content: {
  title: string;
  clauses: Clause[];
  termsDefinition: TermDefinition[];
  terms?: Terms;
}) =>
  [
    content.title,
    ...content.clauses.flatMap((c) => [c.heading, c.body]),
    ...content.termsDefinition.map((d) => d.label),
    ...Object.values(content.terms ?? {}).map(String),
  ].some((text) =>
    /\[\s*to\s*be\s*decided|draft\s*\p{Pd}\s*not\s*legal\s*advice/iu.test(
      text.normalize("NFKC").replace(/\p{Cf}/gu, ""),
    ),
  );

/**
 * Exactly what both sides sign. Naming the agreement and the person means one
 * acceptance can't be passed off as another's. Changing the shape changes
 * every hash, so a new shape needs a new `format` and the old one kept.
 */
export function agreementDocument(
  agreement: Agreement,
  version: AgreementTemplateVersion,
) {
  return {
    format: 1,
    agreementId: agreement.id,
    userId: agreement.userId,
    partyName: agreement.partyName,
    role: agreement.role,
    kind: agreement.kind,
    previousAgreementId: agreement.previousAgreementId,
    templateVersionId: version.id,
    templateVersion: version.version,
    title: version.title,
    clauses: version.clauses as unknown as Clause[],
    termsDefinition: version.termsDefinition as unknown as TermDefinition[],
    terms: agreement.terms as unknown as Terms,
    effectiveAt: agreement.effectiveAt.toISOString(),
    expiresAt: agreement.expiresAt?.toISOString() ?? null,
  };
}

/** JSON with sorted keys: Postgres `jsonb` doesn't keep their order. */
export function canonicalJson(value: unknown): string {
  if (Array.isArray(value)) return `[${value.map(canonicalJson).join(",")}]`;
  if (value && typeof value === "object") {
    const entries = Object.entries(value)
      .filter(([, v]) => v !== undefined)
      .sort(([a], [b]) => (a < b ? -1 : 1))
      .map(([k, v]) => `${JSON.stringify(k)}:${canonicalJson(v)}`);
    return `{${entries.join(",")}}`;
  }
  return JSON.stringify(value);
}

export const hashDocument = (
  document: ReturnType<typeof agreementDocument>,
): string =>
  createHash("sha256").update(canonicalJson(document), "utf8").digest("hex");
