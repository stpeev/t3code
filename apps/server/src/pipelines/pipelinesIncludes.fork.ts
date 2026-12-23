// `!include`/`!includeText` for a YAML pipelines config.
// One rule, no merging: the tag is replaced by the included document exactly where it appears.
// Reads go through the caller's Effect, so the service decides which filesystem this is.
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";
import { parse } from "yaml";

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

class IncludeMarker {
  readonly kind: "data" | "text";
  readonly path: string;

  constructor(kind: "data" | "text", path: string) {
    this.kind = kind;
    this.path = path;
  }
}

const tags = [
  { tag: "!include", resolve: (value: string) => new IncludeMarker("data", value) },
  { tag: "!includeText", resolve: (value: string) => new IncludeMarker("text", value) },
];

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null && !Array.isArray(value);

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
  const { dir, host, stack } = context;

  if (value instanceof IncludeMarker) {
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
      }),
    );
  }

  if (Array.isArray(value)) {
    return Effect.forEach(value, (item) => resolveValue(item, context));
  }

  if (isRecord(value)) {
    return Effect.forEach(Object.entries(value), ([key, child]) =>
      Effect.map(resolveValue(child, context), (resolved) => [key, resolved] as const),
    ).pipe(Effect.map((entries) => Object.fromEntries(entries)));
  }

  return Effect.succeed(value);
}
