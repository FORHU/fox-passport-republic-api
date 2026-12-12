import multer from "multer";

type MulterOptions = NonNullable<Parameters<typeof multer>[0]>;
type MulterLimits = NonNullable<MulterOptions["limits"]>;

/** The API's multipart forms use scalar field names, so indexed arrays are unnecessary. */
export const MULTER_FIELD_ARRAY_INDEX_LIMIT = 0 as const;

type SafeMulterOptions = Omit<MulterOptions, "limits"> & {
  limits: MulterLimits & {
    fieldArrayIndexLimit: typeof MULTER_FIELD_ARRAY_INDEX_LIMIT;
  };
};

/** Require a bounded array index on every Multer instance. */
export const safeMulter = (options: SafeMulterOptions) => multer(options);
