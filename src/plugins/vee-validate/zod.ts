import { type TypedSchema, cleanupNonNestedPath, isNotNestedPath } from "vee-validate"
import { z } from "zod"

type Issue = z.core.$ZodIssue
type PlainObject = Record<string, unknown>

/** Check whether a value is a plain object, excluding arrays, dates and files. */
function isPlainObject(value: unknown): value is PlainObject {
  return Object.prototype.toString.call(value) === "[object Object]"
}

/** Check whether a path segment addresses an array item. */
function isIndex(segment: PropertyKey): boolean {
  return /^\d+$/.test(String(segment))
}

/** Convert a Zod issue path to vee-validate syntax, e.g. `users[0].name`. */
function toFormPath(path: PropertyKey[]): string {
  return path.reduce<string>((formPath, segment, position) => {
    if (position === 0) return String(segment)
    return isIndex(segment) ? `${formPath}[${String(segment)}]` : `${formPath}.${String(segment)}`
  }, "")
}

/**
 * Collect error messages per form path, including those of failed union branches.
 *
 * Zod 4 reports branch issues relative to the union, so the union's own path is prepended.
 */
function collectErrors(
  issues: Issue[],
  parentPath: PropertyKey[] = [],
  errors = new Map<string, string[]>(),
): Map<string, string[]> {
  for (const issue of issues) {
    const path = [...parentPath, ...issue.path]
    const branchIssues = issue.code === "invalid_union" ? issue.errors.flat() : []
    collectErrors(branchIssues, path, errors)

    // A form-level union error adds nothing once its branches have reported field errors.
    if (branchIssues.length > 0 && path.length === 0) continue

    const formPath = toFormPath(path)
    errors.set(formPath, [...(errors.get(formPath) ?? []), issue.message])
  }
  return errors
}

/** Read the `.default()` values declared on an object schema, recursing into nested objects. */
function getDefaults(schema: z.ZodObject): PlainObject {
  return Object.fromEntries(
    Object.entries(schema.shape).map(([key, field]) => {
      if (field instanceof z.ZodDefault) return [key, field.def.defaultValue]
      if (field instanceof z.ZodObject) return [key, getDefaults(field)]
      return [key, undefined]
    }),
  )
}

/** Merge form values over schema defaults without mutating either. */
function mergeDefaults(defaults: PlainObject, values: PlainObject): PlainObject {
  const merged = { ...defaults }
  for (const [key, value] of Object.entries(values)) {
    const fallback = merged[key]
    merged[key] =
      isPlainObject(fallback) && isPlainObject(value) ? mergeDefaults(fallback, value) : value
  }
  return merged
}

/** Find the schema of a field by its vee-validate path. */
function findFieldSchema(schema: z.ZodType, path: string): z.core.$ZodType | undefined {
  const segments = isNotNestedPath(path)
    ? [cleanupNonNestedPath(path)]
    : path.split(/[.[\]]+/).filter(Boolean)

  return segments.reduce<z.core.$ZodType | undefined>((current, segment) => {
    if (current instanceof z.ZodObject) return current.shape[segment]
    if (current instanceof z.ZodArray && isIndex(segment)) return current.element
    return undefined
  }, schema)
}

/**
 * Adapt a Zod 4 schema for vee-validate's `validationSchema` option.
 *
 * Replaces `@vee-validate/zod`, whose latest stable release only supports Zod 3.
 *
 * @param schema - Zod schema describing the form values, or a single field.
 * @returns A typed schema from which vee-validate infers the form's input and output types.
 * @example
 * useForm({ validationSchema: toTypedSchema(loginZodSchema) })
 */
export function toTypedSchema<TSchema extends z.ZodType>(
  schema: TSchema,
): TypedSchema<z.input<TSchema>, z.output<TSchema>> {
  return {
    __type: "VVTypedSchema",
    async parse(values) {
      const result = await schema.safeParseAsync(values)
      if (result.success) return { value: result.data, errors: [] }

      return {
        errors: Array.from(collectErrors(result.error.issues), ([path, errors]) => ({
          path,
          errors,
        })),
      }
    },
    cast(values) {
      // vee-validate casts incomplete initial values, which Zod cannot do without validating.
      // The assertions reflect that: the result may still miss required fields.
      try {
        return schema.parse(values) as z.input<TSchema>
      } catch {
        // Invalid values, or async refinements that `parse` cannot run: only apply defaults.
        if (schema instanceof z.ZodObject && isPlainObject(values)) {
          return mergeDefaults(getDefaults(schema), values) as z.input<TSchema>
        }
        return values as z.input<TSchema>
      }
    },
    describe(path) {
      const field = path ? findFieldSchema(schema, String(path)) : schema
      if (!field) return { required: false, exists: false }

      try {
        return { required: !z.safeParse(field, undefined).success, exists: true }
      } catch {
        // Async refinements cannot run here; reaching them means `undefined` passed the type check.
        return { required: false, exists: true }
      }
    },
  }
}
