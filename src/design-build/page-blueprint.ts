import { createHash } from "node:crypto";
import { z } from "zod";

/**
 * Page Blueprint (docs/design-build-plan.md §3.1, Phase 1).
 *
 * A versioned, CMS-neutral description of a site design produced by the
 * host AI from a mockup/instruction. This module only validates and
 * hashes blueprints; it never touches a browser or a live site.
 *
 * Validation is strict and fail-closed:
 * - unknown fields and unknown block kinds are rejected (`.strict()`
 *   everywhere, discriminated block union);
 * - length/count caps mirror existing tool input limits where they exist
 *   (heading 240 and button label 80 from the hero specification, href
 *   2048, alt text 300);
 * - credentials/secrets are rejected anywhere in the document, and the
 *   error reports only the path, never the secret value;
 * - asset references must resolve to declared assets, and page slugs,
 *   section IDs, block IDs, and asset refs must be unique.
 *
 * Copy provenance is mandatory for heading/text blocks: `client` (exact
 * client copy), `ai-proposed` (labelled proposal, never presented as
 * client content), or `placeholder` (Not Provided / Needs Clarification).
 */

export const BLUEPRINT_LIMITS = {
  maxPages: 20,
  maxSectionsPerPage: 30,
  maxBlocksPerSection: 50,
  maxTotalBlocks: 1_000,
  maxAssets: 100,
  maxNotes: 50,
  /** Validator cap; the Squarespace palette limit (5) is assessed, not enforced here. */
  maxPaletteColors: 12,
  maxAdditionalFonts: 4,
  maxHeadingTextLength: 240,
  maxTextBlockLength: 5_000,
  maxButtonLabelLength: 80,
  maxHrefLength: 2_048,
  maxAltTextLength: 300,
  maxCodeContentLength: 10_000,
  maxGalleryAssets: 24,
} as const;

const hexColorSchema = z.string().regex(/^#[0-9A-Fa-f]{6}$/, {
  message: "Colors must be 6-digit hex values such as #0B1F3A.",
});
const blueprintIdSchema = z
  .string()
  .regex(/^[a-z0-9][a-z0-9_-]{0,63}$/, {
    message: "IDs must be lowercase letters, digits, hyphens, or underscores (max 64 chars).",
  });
const assetRefSchema = z
  .string()
  .regex(/^[A-Za-z0-9][A-Za-z0-9._-]{0,199}$/, {
    message: "Asset refs must be filename-like identifiers (max 200 chars).",
  });
const slugSchema = z
  .string()
  .trim()
  .min(1)
  .max(200)
  .regex(/^\/[a-z0-9\-_/]*$/, {
    message: "Page slug must be a site-relative path such as / or /about.",
  })
  .refine((slug) => !slug.includes("//") && !slug.includes(".."), {
    message: "Page slug must not contain // or ..",
  });
const fontFamilySchema = z.string().trim().min(1).max(80);

export const copySourceSchema = z.enum(["client", "ai-proposed", "placeholder"]);
export type CopySource = z.infer<typeof copySourceSchema>;

/**
 * Button destinations: site-relative path, credential-free HTTPS URL, or
 * mailto:/tel: link. Anything else (javascript:, http:, URLs carrying
 * credentials) is rejected.
 */
export function isSafeBlueprintHref(href: string): boolean {
  if (href.startsWith("/") && !href.startsWith("//")) return true;
  if (/^mailto:[^\s@]+@[^\s@]+\.[^\s@]+$/.test(href)) return true;
  if (/^tel:\+?[0-9][0-9\s()-]*$/.test(href)) return true;
  try {
    const url = new URL(href);
    return url.protocol === "https:" && !url.username && !url.password;
  } catch {
    return false;
  }
}

const hrefSchema = z
  .string()
  .trim()
  .min(1)
  .max(BLUEPRINT_LIMITS.maxHrefLength)
  .refine(isSafeBlueprintHref, {
    message:
      "Button href must be a site-relative path, a credential-free HTTPS URL, or a mailto:/tel: link.",
  });

const blockIdField = { id: blueprintIdSchema.optional() };

export const blueprintBlockSchema = z.discriminatedUnion("kind", [
  z
    .object({
      ...blockIdField,
      kind: z.literal("heading"),
      level: z.number().int().min(1).max(4),
      text: z.string().trim().min(1).max(BLUEPRINT_LIMITS.maxHeadingTextLength),
      source: copySourceSchema,
    })
    .strict(),
  z
    .object({
      ...blockIdField,
      kind: z.literal("text"),
      text: z.string().trim().min(1).max(BLUEPRINT_LIMITS.maxTextBlockLength),
      source: copySourceSchema,
    })
    .strict(),
  z
    .object({
      ...blockIdField,
      kind: z.literal("image"),
      assetRef: assetRefSchema,
      alt: z.string().trim().min(1).max(BLUEPRINT_LIMITS.maxAltTextLength).optional(),
    })
    .strict(),
  z
    .object({
      ...blockIdField,
      kind: z.literal("button"),
      label: z.string().trim().min(1).max(BLUEPRINT_LIMITS.maxButtonLabelLength),
      href: hrefSchema,
      style: z.enum(["primary", "secondary"]).optional(),
      source: copySourceSchema.optional(),
    })
    .strict(),
  z
    .object({
      ...blockIdField,
      kind: z.literal("spacer"),
      size: z.enum(["small", "medium", "large"]).optional(),
    })
    .strict(),
  z
    .object({
      ...blockIdField,
      kind: z.literal("divider"),
      style: z.enum(["solid", "dashed", "dotted"]).optional(),
    })
    .strict(),
  z
    .object({
      ...blockIdField,
      kind: z.literal("gallery"),
      assetRefs: z
        .array(assetRefSchema)
        .min(1)
        .max(BLUEPRINT_LIMITS.maxGalleryAssets),
      layout: z.enum(["grid", "carousel", "masonry"]).optional(),
    })
    .strict(),
  z
    .object({
      ...blockIdField,
      kind: z.literal("code"),
      language: z.enum(["html", "css", "javascript"]),
      content: z.string().min(1).max(BLUEPRINT_LIMITS.maxCodeContentLength),
    })
    .strict(),
]);
export type BlueprintBlock = z.infer<typeof blueprintBlockSchema>;
export type BlueprintBlockKind = BlueprintBlock["kind"];

export const blueprintSectionSchema = z
  .object({
    id: blueprintIdSchema,
    kind: z
      .enum([
        "hero",
        "intro",
        "services",
        "features",
        "gallery",
        "testimonials",
        "cta",
        "contact",
        "custom",
      ])
      .optional(),
    theme: z.enum(["light", "dark", "accent"]).optional(),
    background: hexColorSchema.optional(),
    blocks: z
      .array(blueprintBlockSchema)
      .min(1)
      .max(BLUEPRINT_LIMITS.maxBlocksPerSection),
  })
  .strict();
export type BlueprintSection = z.infer<typeof blueprintSectionSchema>;

export const blueprintPageSchema = z
  .object({
    slug: slugSchema,
    title: z.string().trim().min(1).max(120),
    role: z
      .enum(["home", "about", "services", "gallery", "contact", "custom"])
      .optional(),
    sections: z
      .array(blueprintSectionSchema)
      .min(1)
      .max(BLUEPRINT_LIMITS.maxSectionsPerPage),
  })
  .strict();
export type BlueprintPage = z.infer<typeof blueprintPageSchema>;

export const blueprintAssetSchema = z
  .object({
    ref: assetRefSchema,
    origin: z.enum(["client-supplied", "placeholder", "stock", "ai-generated"]),
    description: z.string().trim().min(1).max(300).optional(),
  })
  .strict();
export type BlueprintAsset = z.infer<typeof blueprintAssetSchema>;

export const pageBlueprintSchema = z
  .object({
    blueprintVersion: z.literal(1),
    site: z
      .object({
        name: z.string().trim().min(1).max(120).optional(),
        palette: z
          .array(hexColorSchema)
          .max(BLUEPRINT_LIMITS.maxPaletteColors)
          .optional(),
        fonts: z
          .object({
            heading: fontFamilySchema.optional(),
            body: fontFamilySchema.optional(),
            additional: z
              .array(fontFamilySchema)
              .max(BLUEPRINT_LIMITS.maxAdditionalFonts)
              .optional(),
          })
          .strict()
          .optional(),
      })
      .strict(),
    pages: z.array(blueprintPageSchema).min(1).max(BLUEPRINT_LIMITS.maxPages),
    assets: z.array(blueprintAssetSchema).max(BLUEPRINT_LIMITS.maxAssets).optional(),
    notes: z
      .array(z.string().trim().min(1).max(500))
      .max(BLUEPRINT_LIMITS.maxNotes)
      .optional(),
  })
  .strict()
  .superRefine((blueprint, context) => {
    const palette = blueprint.site.palette ?? [];
    if (new Set(palette.map((color) => color.toUpperCase())).size !== palette.length) {
      context.addIssue({
        code: "custom",
        path: ["site", "palette"],
        message: "Palette colors must be unique.",
      });
    }

    const assetRefs = new Set<string>();
    for (const [index, asset] of (blueprint.assets ?? []).entries()) {
      if (assetRefs.has(asset.ref)) {
        context.addIssue({
          code: "custom",
          path: ["assets", index, "ref"],
          message: `Duplicate asset ref "${asset.ref}".`,
        });
      }
      assetRefs.add(asset.ref);
    }

    const slugs = new Set<string>();
    let totalBlocks = 0;
    for (const [pageIndex, page] of blueprint.pages.entries()) {
      if (slugs.has(page.slug)) {
        context.addIssue({
          code: "custom",
          path: ["pages", pageIndex, "slug"],
          message: `Duplicate page slug "${page.slug}".`,
        });
      }
      slugs.add(page.slug);

      const sectionIds = new Set<string>();
      for (const [sectionIndex, section] of page.sections.entries()) {
        if (sectionIds.has(section.id)) {
          context.addIssue({
            code: "custom",
            path: ["pages", pageIndex, "sections", sectionIndex, "id"],
            message: `Duplicate section id "${section.id}" on page "${page.slug}".`,
          });
        }
        sectionIds.add(section.id);

        const blockIds = new Set<string>();
        for (const [blockIndex, block] of section.blocks.entries()) {
          totalBlocks += 1;
          const blockPath = [
            "pages",
            pageIndex,
            "sections",
            sectionIndex,
            "blocks",
            blockIndex,
          ];
          if (block.id !== undefined) {
            if (blockIds.has(block.id)) {
              context.addIssue({
                code: "custom",
                path: [...blockPath, "id"],
                message: `Duplicate block id "${block.id}" in section "${section.id}".`,
              });
            }
            blockIds.add(block.id);
          }
          const referenced =
            block.kind === "image"
              ? [block.assetRef]
              : block.kind === "gallery"
                ? block.assetRefs
                : [];
          for (const ref of referenced) {
            if (!assetRefs.has(ref)) {
              context.addIssue({
                code: "custom",
                path: blockPath,
                message: `Asset ref "${ref}" is not declared in blueprint assets. Declare it with its origin; assets are never invented.`,
              });
            }
          }
        }
      }
    }
    if (totalBlocks > BLUEPRINT_LIMITS.maxTotalBlocks) {
      context.addIssue({
        code: "custom",
        path: ["pages"],
        message: `Blueprint has ${totalBlocks} blocks; the limit is ${BLUEPRINT_LIMITS.maxTotalBlocks}.`,
      });
    }
  });
export type PageBlueprint = z.infer<typeof pageBlueprintSchema>;

export interface BlueprintValidationError {
  readonly path: string;
  readonly message: string;
}

export type BlueprintValidationResult =
  | {
      readonly valid: true;
      readonly blueprint: PageBlueprint;
      readonly blueprintHash: string;
      readonly errors: readonly [];
    }
  | {
      readonly valid: false;
      readonly errors: readonly BlueprintValidationError[];
    };

const SECRET_KEY_PATTERN =
  /password|passwd|secret|api[_-]?key|access[_-]?token|auth[_-]?token|private[_-]?key|credential/i;
const SECRET_VALUE_PATTERNS: readonly RegExp[] = [
  /-----BEGIN (?:RSA |EC |OPENSSH )?PRIVATE KEY-----/,
  /\bAKIA[0-9A-Z]{16}\b/,
  /\bgh[pousr]_[A-Za-z0-9]{20,}\b/,
  /\bgithub_pat_[A-Za-z0-9_]{20,}\b/,
  /\bsk-[A-Za-z0-9_-]{20,}\b/,
  /\bxox[baprs]-[A-Za-z0-9-]{10,}\b/,
  /\bBearer\s+[A-Za-z0-9._~+/=-]{16,}/i,
  /(?:password|passwd|secret|api[_-]?key|access[_-]?token|auth[_-]?token)\s*[:=]\s*\S+/i,
  /https?:\/\/[^/\s:@]+:[^/\s:@]+@/i,
  /\beyJ[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}\b/,
];

/**
 * Scan the raw input for credential-shaped keys/values. Errors carry the
 * path only; the secret value itself is never echoed back.
 */
export function scanBlueprintForSecrets(
  input: unknown,
): BlueprintValidationError[] {
  const errors: BlueprintValidationError[] = [];
  const visit = (value: unknown, path: string): void => {
    if (typeof value === "string") {
      if (SECRET_VALUE_PATTERNS.some((pattern) => pattern.test(value))) {
        errors.push({
          path,
          message:
            "Value looks like a credential or secret. Blueprints must never contain passwords, tokens, or keys; remove it and use secure credential entry instead.",
        });
      }
      return;
    }
    if (Array.isArray(value)) {
      value.forEach((entry, index) => visit(entry, `${path}[${index}]`));
      return;
    }
    if (value !== null && typeof value === "object") {
      for (const [key, entry] of Object.entries(value)) {
        const childPath = path === "" ? key : `${path}.${key}`;
        if (SECRET_KEY_PATTERN.test(key)) {
          errors.push({
            path: childPath,
            message:
              "Credential fields are not allowed in a blueprint. Blueprints must never contain passwords, tokens, or keys.",
          });
          continue;
        }
        visit(entry, childPath);
      }
    }
  };
  visit(input, "");
  return errors;
}

function formatIssuePath(path: readonly PropertyKey[]): string {
  let formatted = "";
  for (const segment of path) {
    if (typeof segment === "number") {
      formatted += `[${segment}]`;
    } else {
      formatted += formatted === "" ? String(segment) : `.${String(segment)}`;
    }
  }
  return formatted === "" ? "(root)" : formatted;
}

/**
 * Validate an unknown input as a Page Blueprint. Never throws; invalid
 * input returns item-level errors. A valid result carries the canonical
 * blueprint hash that later approval binds to.
 */
export function validatePageBlueprint(input: unknown): BlueprintValidationResult {
  const secretErrors = scanBlueprintForSecrets(input);
  if (secretErrors.length > 0) {
    return { valid: false, errors: secretErrors };
  }
  const parsed = pageBlueprintSchema.safeParse(input);
  if (!parsed.success) {
    return {
      valid: false,
      errors: parsed.error.issues.map((issue) => ({
        path: formatIssuePath(issue.path),
        message: issue.message,
      })),
    };
  }
  return {
    valid: true,
    blueprint: parsed.data,
    blueprintHash: computeBlueprintHash(parsed.data),
    errors: [],
  };
}

/**
 * SHA-256 over a canonical (key-sorted) serialization, so the hash is
 * stable across key ordering and changes when any blueprint content
 * changes. Approval for a later build binds to this hash.
 */
export function computeBlueprintHash(blueprint: PageBlueprint): string {
  return createHash("sha256").update(stableStringify(blueprint)).digest("hex");
}

function stableStringify(value: unknown): string {
  if (Array.isArray(value)) {
    return `[${value.map(stableStringify).join(",")}]`;
  }
  if (value !== null && typeof value === "object") {
    const record = value as Record<string, unknown>;
    const entries = Object.keys(record)
      .sort()
      .filter((key) => record[key] !== undefined)
      .map((key) => `${JSON.stringify(key)}:${stableStringify(record[key])}`);
    return `{${entries.join(",")}}`;
  }
  return JSON.stringify(value) ?? "null";
}
