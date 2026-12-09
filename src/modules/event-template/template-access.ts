import { can, type AuthorizationSubject } from "../../types/permissions";

/**
 * Who may read a package through `GET /event-templates` and `/:id`, and what
 * they see of its lines. Both routes need only a session, so the rule lives
 * here rather than in a route guard.
 *
 * - Its owner and admins see all of it.
 * - A Supplier with a listing on one of its lines may read it: they are asked
 *   to join it, and the match page shows them the package.
 * - Anyone signed in may read a published package.
 *
 * Only the owner and admins see each Supplier's answer details (why they
 * declined, their note, when they were asked and reminded): those are between
 * the Event Foxer and that Supplier.
 */
export type TemplateViewer = AuthorizationSubject & { userId: string };

type Line = Record<string, unknown>;

type ReadableTemplate = {
  ownerId?: string | null;
  status?: string | null;
  templateVenues?: Line[] | null;
  templateAssets?: Line[] | null;
  templateServices?: Line[] | null;
};

/** A line's answer details that only the owner and admins see. */
export const PRIVATE_LINE_FIELDS = [
  "declineReason",
  "declineNote",
  "requestedAt",
  "remindedAt",
] as const;

const LINE_KEYS = [
  ["templateVenues", "venue", "mayorId"],
  ["templateAssets", "asset", "ownerId"],
  ["templateServices", "service", "ownerId"],
] as const;

export function seesEverything(
  template: ReadableTemplate,
  viewer: TemplateViewer,
): boolean {
  return template.ownerId === viewer.userId || can(viewer, "admin:access");
}

/** Whether [viewer] owns the listing on one of the package's lines. */
function suppliesIt(template: ReadableTemplate, viewer: TemplateViewer) {
  return LINE_KEYS.some(([key, item, owner]) =>
    (template[key] ?? []).some((line) => {
      const listing = line[item] as Record<string, unknown> | null | undefined;
      return listing?.[owner] === viewer.userId;
    }),
  );
}

export function canReadTemplate(
  template: ReadableTemplate,
  viewer: TemplateViewer,
): boolean {
  return (
    template.status === "published" ||
    seesEverything(template, viewer) ||
    suppliesIt(template, viewer)
  );
}

/** The template as [viewer] may see it: answer details removed unless they see everything. */
export function redactForViewer<T extends ReadableTemplate>(
  template: T,
  viewer: TemplateViewer,
): T {
  if (seesEverything(template, viewer)) return template;
  const strip = (lines: Line[] | null | undefined) =>
    lines?.map((line) => {
      const copy = { ...line };
      for (const field of PRIVATE_LINE_FIELDS) delete copy[field];
      return copy;
    });
  return {
    ...template,
    ...(template.templateVenues && {
      templateVenues: strip(template.templateVenues),
    }),
    ...(template.templateAssets && {
      templateAssets: strip(template.templateAssets),
    }),
    ...(template.templateServices && {
      templateServices: strip(template.templateServices),
    }),
  };
}
