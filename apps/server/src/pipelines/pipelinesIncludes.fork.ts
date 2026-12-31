// `!include` accepts a path or { file, select | properties }; !includeText reads raw text.
// Included sequences splice into a containing sequence.
// Reads go through the caller's Effect, so the service decides which filesystem this is.
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";
import { parse, type Tags } from "yaml";

export class PipelinesIncludeError extends Schema.TaggedError<PipelinesIncludeError>()(
  "PipelinesIncludeError",
  { message: Schema.String },
) {}

/** Reads and resolves paths; the caller decides which filesystem this is. */
export interface IncludeHost {
  /** Reads an absolute path; fail with a message to report a missing or unreadable file. */
  readonly readFile: (absolutePath: string) => Effect.Effect<string, PipelinesIncludeError>;
  /** Resolves `target` against the directory of the file that holds the tag. */
  readonly resolve: (fromDir: string, target: string) => string;
  readonly dirname: (absolutePath: string) => string;
}

type IncludeSelection =
  | { readonly type: "all" }
  | { readonly type: "select"; readonly property: string }
  | { readonly type: "properties"; readonly properties: ReadonlyArray<string> }
  | { readonly type: "invalid"; readonly message: string };

class IncludeMarker {
  readonly kind: "data" | "text";
  readonly path: string;
  readonly selection: IncludeSelection;

  constructor(kind: "data" | "text", path: string, selection: IncludeSelection = { type: "all" }) {
    this.kind = kind;
    this.path = path;
    this.selection = selection;
  }
}

const tags: Tags = [
  { tag: "!include", resolve: (value: string) => new IncludeMarker("data", value) },
  {
    tag: "!include",
    collection: "map",
    resolve: (value) => structuredInclude(value.toJSON() as unknown),
  },
  { tag: "!includeText", resolve: (value: string) => new IncludeMarker("text", value) },
];

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null && !Array.isArray(value);

function invalidInclude(message: string): IncludeMarker {
  return new IncludeMarker("data", "", { type: "invalid", message });
}

function propertyNames(value: unknown): ReadonlyArray<string> | null {
  if (!Array.isArray(value) || value.length === 0) return null;
  const names: string[] = [];
  for (const property of value) {
    if (typeof property !== "string" || property.length === 0) return null;
    names.push(property);
  }
  return names;
}

function structuredInclude(value: unknown): IncludeMarker {
  if (!isRecord(value)) {
    return invalidInclude("!include expects a mapping with file and select or properties");
  }
  const unknownKeys = Object.keys(value).filter(
    (key) => key !== "file" && key !== "select" && key !== "properties",
  );
  if (unknownKeys.length > 0) {
    return invalidInclude(`!include has unknown option(s): ${unknownKeys.join(", ")}`);
  }
  const file = value.file;
  if (typeof file !== "string" || file.trim().length === 0) {
    return invalidInclude("!include requires a non-empty string file");
  }
  const hasSelect = Object.hasOwn(value, "select");
  const hasProperties = Object.hasOwn(value, "properties");
  if (hasSelect && hasProperties) {
    return invalidInclude("!include select and properties are mutually exclusive");
  }
  if (hasSelect) {
    const property = value.select;
    if (typeof property !== "string" || property.length === 0) {
      return invalidInclude("!include select must be a non-empty property name");
    }
    return new IncludeMarker("data", file, { type: "select", property });
  }
  if (hasProperties) {
    const properties = propertyNames(value.properties);
    if (properties === null) {
      return invalidInclude("!include properties must be a non-empty array of property names");
    }
    return new IncludeMarker("data", file, { type: "properties", properties });
  }
  return new IncludeMarker("data", file);
}

function selectIncludedProperty(
  included: unknown,
  property: string,
  target: string,
): Effect.Effect<unknown, PipelinesIncludeError> {
  if (isRecord(included) && Object.hasOwn(included, property)) {
    return Effect.succeed(included[property]);
  }
  return Effect.fail(
    new PipelinesIncludeError({
      message: `${target}: !include select could not find property "${property}"`,
    }),
  );
}

function projectIncludedProperties(
  included: unknown,
  properties: ReadonlyArray<string>,
  target: string,
): Effect.Effect<unknown, PipelinesIncludeError> {
  if (!isRecord(included)) {
    return Effect.fail(
      new PipelinesIncludeError({
        message: `${target}: !include properties expects a mapping`,
      }),
    );
  }
  const record = included;
  const missing = properties.filter((property) => !Object.hasOwn(record, property));
  if (missing.length > 0) {
    return Effect.fail(
      new PipelinesIncludeError({
        message: `${target}: !include properties could not find: ${missing.join(", ")}`,
      }),
    );
  }
  return Effect.succeed(
    Object.fromEntries(properties.map((property) => [property, record[property]] as const)),
  );
}

/**
 * Parses YAML the way `!include` needs it: relative to the including file, recursively,
 * refusing to revisit a file already on the stack.
 */
const parseYamlWithIncludesImpl = Effect.fn("pipelines.parseYamlWithIncludes")(function* (input: {
  readonly text: string;
  readonly dir: string;
  readonly host: IncludeHost;
  readonly file?: string;
  readonly stack?: ReadonlyArray<string>;
}) {
  const file = input.file ?? "<config>";
  // The root file is on the path from the start, so a child including it again is a cycle.
  const stack = input.stack ?? (input.file === undefined ? [] : [input.file]);
  const parsed = yield* Effect.try({
    try: () => parse(input.text, { customTags: tags }) as unknown,
    catch: (error) =>
      new PipelinesIncludeError({
        message: `${file}: ${error instanceof Error ? error.message : "invalid YAML"}`,
      }),
  });
  return yield* resolveValue(parsed, { dir: input.dir, file, host: input.host, stack });
});

/** Annotated so callers see `PipelinesIncludeError`, not whatever the wrapper infers. */
export const parseYamlWithIncludes: (input: {
  readonly text: string;
  readonly dir: string;
  readonly host: IncludeHost;
  readonly file?: string;
  readonly stack?: ReadonlyArray<string>;
}) => Effect.Effect<unknown, PipelinesIncludeError> = parseYamlWithIncludesImpl;

function resolveValue(
  value: unknown,
  context: {
    readonly dir: string;
    readonly file: string;
    readonly host: IncludeHost;
    readonly stack: ReadonlyArray<string>;
  },
): Effect.Effect<unknown, PipelinesIncludeError> {
  const { dir, file, host, stack } = context;

  if (value instanceof IncludeMarker) {
    if (value.selection.type === "invalid") {
      return Effect.fail(
        new PipelinesIncludeError({ message: `${file}: ${value.selection.message}` }),
      );
    }
    const target = host.resolve(dir, value.path);
    if (value.kind === "text") return host.readFile(target);
    if (stack.includes(target)) {
      return Effect.fail(
        new PipelinesIncludeError({
          message: `${[...stack, target].join(" -> ")} (include cycle)`,
        }),
      );
    }
    return Effect.flatMap(host.readFile(target), (text) =>
      parseYamlWithIncludes({
        text,
        dir: host.dirname(target),
        host,
        file: target,
        stack: [...stack, target],
      }).pipe(
        Effect.flatMap((included) => {
          if (value.selection.type === "all") return Effect.succeed(included);
          if (value.selection.type === "select") {
            return selectIncludedProperty(included, value.selection.property, target);
          }
          if (value.selection.type === "properties") {
            return projectIncludedProperties(included, value.selection.properties, target);
          }
          return Effect.fail(
            new PipelinesIncludeError({ message: `${file}: ${value.selection.message}` }),
          );
        }),
      ),
    );
  }

  if (Array.isArray(value)) {
    return Effect.forEach(value, (item) =>
      Effect.map(resolveValue(item, context), (resolved) =>
        item instanceof IncludeMarker && item.kind === "data" && Array.isArray(resolved)
          ? resolved
          : [resolved],
      ),
    ).pipe(Effect.map((items) => items.flat()));
  }

  if (isRecord(value)) {
    return Effect.forEach(Object.entries(value), ([key, child]) =>
      Effect.map(resolveValue(child, context), (resolved) => [key, resolved] as const),
    ).pipe(Effect.map((entries) => Object.fromEntries(entries)));
  }

  return Effect.succeed(value);
}
