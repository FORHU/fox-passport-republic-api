import Joi from "joi";
import { NAME_MAX } from "./limits";

/**
 * First, middle and last name, asked separately at sign-up (api#817). The
 * whole `name` is joined from them, so it always fits NAME_MAX.
 */
export const NAME_PART_MAX = 32;

export interface NameParts {
  firstName: string;
  middleName?: string | null;
  lastName: string;
}

/** "First Middle Last", the middle left out when there is none. */
export function joinName(parts: NameParts): string {
  return [parts.firstName, parts.middleName, parts.lastName]
    .map((p) => p?.trim())
    .filter(Boolean)
    .join(" ")
    .slice(0, NAME_MAX);
}

const part = (label: string) =>
  Joi.string()
    .trim()
    .max(NAME_PART_MAX)
    .messages({
      "string.empty": `Enter your ${label}.`,
      "any.required": `Enter your ${label}.`,
      "string.max": `Your ${label} can be at most ${NAME_PART_MAX} characters.`,
    });

/** Joi rules for the parts: first and last required, middle optional. */
export const namePartsJoi = {
  firstName: () => part("first name"),
  // "" or null clears it.
  middleName: () => part("middle name").allow("", null),
  lastName: () => part("last name"),
};
