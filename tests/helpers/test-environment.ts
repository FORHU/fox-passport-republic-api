import * as dotenv from "dotenv";
import fs from "node:fs";
import path from "node:path";
import { assertTestDatabase } from "../../src/utils/database-safety";

/** Validate the effective target, including .env.test.local's explicit override. */
export function loadTestEnvironment(root: string) {
  const testEnv = path.join(root, ".env.test.local");
  if (fs.existsSync(testEnv)) dotenv.config({ path: testEnv, override: true });
  dotenv.config({ path: path.join(root, ".env") });
  assertTestDatabase();
}
