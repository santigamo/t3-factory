// Shared schema composer: receives T3 Code's global `Schema` so no second `effect` copy is imported.
import { makeSharedSchemas } from "./shared/schemas.ts";
import { makeImplementationSchemas } from "./stages/implementation/schemas.ts";
import { makePreflightSchemas } from "./stages/preflight/schemas.ts";
import { makeReviewSchemas } from "./stages/review/schemas.ts";
import { makeValidationSchemas } from "./stages/validation/schemas.ts";

export function makeSchemas(Schema) {
  const shared = makeSharedSchemas(Schema);
  const preflight = makePreflightSchemas(Schema, shared);
  const implementation = makeImplementationSchemas(Schema, shared, preflight);
  const validation = makeValidationSchemas(Schema, shared, implementation);
  const review = makeReviewSchemas(Schema, shared, implementation, validation);
  return {
    ...shared,
    ...preflight,
    ...implementation,
    ...validation,
    ...review,
  };
}
