import { Request, Response } from "express";
import Joi from "joi";
import ProfileSvc, {
  CredentialSetupError,
  USERNAME_TAKEN,
} from "./profile.service";
import { SUPPORTED_CURRENCIES } from "../fx/fx.service";
import { usernameJoi } from "../../utils/username";
import { passwordJoi } from "../../utils/password-policy";
import { normalizePhone } from "../../utils/phone";
import { nameJoi } from "../../utils/limits";
import { namePartsJoi } from "../../utils/person-name";
import {
  AppError,
  sendAppError,
  sendServerError,
  sendClientError,
} from "../../utils/errors";
import { VALIDATE_ALL, sendValidationError } from "../../utils/validation";

// Kept in step with the web's usernameSchema (shared/lib/schema.ts) and
// normalizePhone (shared/lib/phone.ts).

export default class ProfileCtrl {
  // Get current user profile
  static async getProfile(req: Request, res: Response) {
    try {
      const userId = req.user?.userId;

      if (!userId) {
        return res.status(401).json({
          success: false,
          message: "Authentication required",
        });
      }

      const profile = await ProfileSvc.getProfile(userId);
      return res.status(200).json({
        success: true,
        data: profile,
      });
    } catch (e: unknown) {
      const error = e as Error;
      return res.status(500).json({
        success: false,
        message: error.message || "Failed to fetch profile",
      });
    }
  }

  // Update profile
  static async updateProfile(req: Request, res: Response) {
    try {
      const userId = req.user?.userId;

      if (!userId) {
        return res.status(401).json({
          success: false,
          message: "Authentication required",
        });
      }

      const schema = Joi.object({
        name: nameJoi().optional(),
        // The name parts (api#817): `name` is joined from them, so it can't
        // be sent with them.
        firstName: namePartsJoi.firstName().optional(),
        middleName: namePartsJoi.middleName().optional(),
        lastName: namePartsJoi.lastName().optional(),
        username: usernameJoi().optional(),
        // "" (or null) clears the number. Anything else must be valid for
        // its country and is stored as E.164 (+639171234567); a number with
        // no +code is read as Philippine.
        phone: Joi.string()
          .trim()
          .allow("", null)
          .custom(
            (v, helpers) => normalizePhone(v) ?? helpers.error("phone.invalid"),
          )
          .optional()
          .messages({
            "phone.invalid":
              "Enter a valid phone number with its country code, like +63 917 123 4567.",
          }),
        profileImage: Joi.string().uri().optional(),
        country: Joi.string().allow("").optional(),
        state: Joi.string().allow("").optional(),
        city: Joi.string().allow("").optional(),
        district: Joi.string().allow("").optional(),
        isPrivate: Joi.boolean().optional(),
        bio: Joi.string().trim().max(300).allow("").optional(),
        // Each is checked and turned into a clean address by the service.
        socialLinks: Joi.object({
          instagram: Joi.string().trim().max(300).allow(""),
          facebook: Joi.string().trim().max(300).allow(""),
          tiktok: Joi.string().trim().max(300).allow(""),
          x: Joi.string().trim().max(300).allow(""),
          youtube: Joi.string().trim().max(300).allow(""),
          website: Joi.string().trim().max(300).allow(""),
        }).optional(),
        preferredCurrency: Joi.string()
          .valid(...SUPPORTED_CURRENCIES)
          .optional(),
        // A Provider's catalog specialties; replaces the ones stored. Checked by
        // the service (at least one, each in the catalog, none with bookings
        // ahead removed).
        specialties: Joi.array().items(Joi.string()).max(50).optional(),
      }).without("name", ["firstName", "middleName", "lastName"]);

      const { error, value } = schema.validate(req.body);
      if (error) {
        // `field` lets the form put the message under the input it is about.
        return res.status(400).json({
          success: false,
          message: error.message,
          field: error.details[0]?.path[0],
        });
      }

      const updatedProfile = await ProfileSvc.updateProfile(userId, value);
      return res.status(200).json({
        success: true,
        message: "Profile updated successfully",
        data: updatedProfile,
      });
    } catch (e: unknown) {
      const error = e as Error;
      return res.status(400).json({
        success: false,
        message: error.message || "Failed to update profile",
        ...(error.message === USERNAME_TAKEN && { field: "username" }),
        // An error can name the field it is about (a refused specialty edit).
        ...(typeof (e as { field?: unknown }).field === "string" && {
          field: (e as { field: string }).field,
        }),
      });
    }
  }

  // Change password
  static async changePassword(req: Request, res: Response) {
    try {
      const userId = req.user?.userId;

      if (!userId) {
        return res.status(401).json({
          success: false,
          message: "Authentication required",
        });
      }

      const schema = Joi.object({
        currentPassword: Joi.string().required(),
        newPassword: passwordJoi().required(),
        confirmPassword: Joi.string()
          .valid(Joi.ref("newPassword"))
          .required()
          .messages({ "any.only": "Passwords do not match" }),
      });

      const { error, value } = schema.validate(req.body);
      if (error) {
        return sendClientError(res, error, 400, { success: true });
      }

      await ProfileSvc.changePassword(
        userId,
        value.currentPassword,
        value.newPassword,
      );

      return res.status(200).json({
        success: true,
        message: "Password changed successfully",
      });
    } catch (e: unknown) {
      const error = e as Error;
      return res.status(400).json({
        success: false,
        message: error.message || "Failed to change password",
      });
    }
  }

  /**
   * GET /v1/profile/username-availability?username= : whether the caller can
   * take this username (api#419). Same rule as sign-up and PUT /profile; the
   * caller's own username counts as available.
   */
  static async checkUsername(req: Request, res: Response) {
    try {
      const { error, value } = USERNAME_QUERY_SCHEMA.validate(req.query);
      if (error) {
        return res.status(400).json({
          success: false,
          message: error.message,
          field: "username",
        });
      }
      const available = await ProfileSvc.isUsernameAvailable(
        req.user!.userId,
        value.username,
      );
      return res.status(200).json({
        success: true,
        data: { username: value.username, available },
      });
    } catch (e: unknown) {
      return sendServerError(res, e, { success: true });
    }
  }

  /**
   * POST /v1/profile/credentials `{ username?, password?, confirmPassword? }`:
   * a Google account sets the username and password it lacks (api#419). Each
   * is required when missing; answers with the fresh profile.
   */
  static async setUpCredentials(req: Request, res: Response) {
    try {
      const { error, value } = CREDENTIALS_BODY_SCHEMA.validate(req.body);
      if (error) {
        return res.status(400).json({
          success: false,
          message: error.message,
          field: error.details[0]?.path[0],
        });
      }

      const profile = await ProfileSvc.setUpCredentials(
        req.user!.userId,
        { username: value.username, password: value.password },
        req.headers,
      );
      return res.status(200).json({
        success: true,
        message: "Account setup complete",
        data: profile,
      });
    } catch (e: unknown) {
      if (e instanceof CredentialSetupError) {
        return res.status(e.status).json({
          success: false,
          message: e.message,
          ...(e.field ? { field: e.field } : {}),
        });
      }
      return sendServerError(res, e, { success: true });
    }
  }

  // Delete account
  static async deleteAccount(req: Request, res: Response) {
    try {
      const userId = req.user?.userId;

      if (!userId) {
        return res.status(401).json({
          success: false,
          message: "Authentication required",
        });
      }

      const schema = Joi.object({
        password: Joi.string().required(),
        confirmation: Joi.string()
          .valid("DELETE")
          .required()
          .messages({ "any.only": "Please type DELETE to confirm" }),
      });

      const { error, value } = schema.validate(req.body);
      if (error) {
        return sendClientError(res, error, 400, { success: true });
      }

      await ProfileSvc.deleteAccount(userId, value.password);

      return res.status(200).json({
        success: true,
        message: "Account deleted successfully",
      });
    } catch (e: unknown) {
      // Open obligations (DEC-005) answer 409 with their code.
      if (e instanceof AppError) return sendAppError(res, e, { success: true });
      const error = e as Error;
      return res.status(400).json({
        success: false,
        message: error.message || "Failed to delete account",
      });
    }
  }

  /** GET /v1/profile/commission: the EventFoxer's commission rate (#264 T5). */
  static async getCommission(req: Request, res: Response) {
    try {
      const data = await ProfileSvc.getCommission(req.user!.userId);
      return res.status(200).json({ success: true, data });
    } catch (e: unknown) {
      return sendServerError(res, e, { success: true });
    }
  }

  /**
   * PUT /v1/profile/commission `{ commissionPct }`: one rate, 0–100 in percent
   * with up to 2 decimals (the column is Decimal(5,2)), for every Event the
   * EventFoxer created.
   */
  static async setCommission(req: Request, res: Response) {
    try {
      const { error, value } = COMMISSION_BODY_SCHEMA.validate(
        req.body,
        VALIDATE_ALL,
      );
      if (error) return sendValidationError(res, error);

      const data = await ProfileSvc.setCommission(
        req.user!.userId,
        value.commissionPct,
        { userId: req.user!.userId, email: req.user!.email },
      );
      return res.status(200).json({ success: true, data });
    } catch (e: unknown) {
      return sendServerError(res, e, { success: true });
    }
  }
}

const USERNAME_QUERY_SCHEMA = Joi.object({
  username: usernameJoi().required(),
});

const CREDENTIALS_BODY_SCHEMA = Joi.object({
  username: usernameJoi().optional(),
  password: passwordJoi().optional(),
  // Typed twice, so a slip doesn't lock someone out of their new password.
  confirmPassword: Joi.when("password", {
    is: Joi.exist(),
    then: Joi.string().valid(Joi.ref("password")).required(),
    otherwise: Joi.forbidden(),
  }).messages({
    "any.only": "Passwords do not match",
    "any.required": "Type the password again to confirm it",
  }),
});

const COMMISSION_BODY_SCHEMA = Joi.object({
  commissionPct: Joi.number()
    .min(0)
    .max(100)
    .precision(2)
    .strict()
    .required()
    .messages({
      "number.base": "Enter the commission as a number, like 10 for 10%.",
      "number.min": "The commission can't be below 0%.",
      "number.max": "The commission can't be above 100%.",
      "number.precision": "Use at most 2 decimals, like 12.5.",
    }),
});
