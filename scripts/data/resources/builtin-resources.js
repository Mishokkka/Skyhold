import { RESOURCE_BASE_DEFINITIONS } from "./resource-base-definitions.js";
import {
  normalizeWorldResourceImage,
  STANDARD_RESOURCE_IMAGES,
  WORLD_RESOURCE_BINDINGS
} from "./world-resource-bindings.js";

export { normalizeWorldResourceImage, STANDARD_RESOURCE_IMAGES };

export const BUILTIN_RESOURCE_DEFS = RESOURCE_BASE_DEFINITIONS.map((definition) => {
  const binding = WORLD_RESOURCE_BINDINGS[definition.id] ?? {};
  const img = STANDARD_RESOURCE_IMAGES[definition.id] ?? "";
  return {
    ...definition,
    ...binding,
    ...(img ? { img } : {}),
    aliases: [...new Set([...(definition.aliases ?? []), ...(binding.aliases ?? [])])]
  };
});

// Compatibility name retained for consumers of the former core/resources.js data export.
export const RESOURCE_DEFS = BUILTIN_RESOURCE_DEFS;
