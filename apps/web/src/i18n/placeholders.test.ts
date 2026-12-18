import * as NodePath from "@effect/platform-node/NodePath";
// oxlint-disable-next-line effecttsgo/node-builtin-import -- reads real source files on disk.
import * as NodeFS from "node:fs";
import * as NodeURL from "node:url";
import * as Effect from "effect/Effect";
import * as Path from "effect/Path";
import { describe, expect, it } from "@effect/vitest";

const SOURCE_ROOTS = ["apps/web/src", "apps/mobile/src", "packages/client-runtime/src"];
/** Tags whose literal text is a message pattern; their values come only from `${{ name }}`. */
const MESSAGE_TAGS = ["msg", "gt", "part"];
const MESSAGE_OPEN = new RegExp(`(?<![A-Za-z0-9_$.])(${MESSAGE_TAGS.join("|")})\x60`, "g");
const PLACEHOLDER = /\{([A-Za-z_][A-Za-z0-9_]*)\}/g;

/** The literal text of a template that starts after its opening backtick, interpolations dropped. */
function literalText(src: string, from: number): string {
  let index = from;
  let depth = 0;
  let text = "";
  while (index < src.length) {
    const char = src[index]!;
    if (char === "\\") {
      if (depth === 0) text += src.slice(index, index + 2);
      index += 2;
      continue;
    }
    if (depth === 0 && char === "`") return text;
    if (depth === 0 && char === "$" && src[index + 1] === "{") {
      depth = 1;
      index += 2;
      continue;
    }
    if (depth > 0) {
      // Braces and backticks inside a nested string do not change the interpolation's depth.
      if (char === "'" || char === '"' || char === "`") {
        index += 1;
        while (index < src.length && src[index] !== char) {
          index += src[index] === "\\" ? 2 : 1;
        }
      } else if (char === "{") depth += 1;
      else if (char === "}") depth -= 1;
      index += 1;
      continue;
    }
    text += char;
    index += 1;
  }
  return text;
}

function literalPlaceholders(file: string, path: Path.Path, repoRoot: string): string[] {
  const src = NodeFS.readFileSync(path.join(repoRoot, file), "utf8");
  const offenders: string[] = [];
  for (const open of src.matchAll(MESSAGE_OPEN)) {
    const tag = open[1]!;
    const text = literalText(src, open.index + tag.length + 1);
    for (const placeholder of text.matchAll(PLACEHOLDER)) {
      const line = src.slice(0, open.index).split("\n").length;
      offenders.push(
        `${file}:${line} ${tag}\`…{${placeholder[1]}}…\` carries no value; ` +
          `write \${{ ${placeholder[1]} }} so the message renders it`,
      );
    }
  }
  return offenders;
}

describe("message placeholders", () => {
  // `msg`text ${name}`` renders {name} from its interpolation; a literal {name} in the text has no
  // value, so it reaches the screen with its braces. One fork-sync rewrote msg("…{name}…", {name})
  // into the tagged form and dropped the values in fifteen places, so guard the shape.
  it.effect("gives every placeholder in a message a value", () =>
    Effect.gen(function* () {
      const path = yield* Path.Path;
      const repoRoot = path.resolve(
        path.dirname(NodeURL.fileURLToPath(import.meta.url)),
        "../../../..",
      );
      const offenders = yield* Effect.sync(() => {
        const sourceFiles = SOURCE_ROOTS.flatMap((root) =>
          NodeFS.readdirSync(path.join(repoRoot, root), { recursive: true })
            .map(String)
            .filter((file) => /\.tsx?$/.test(file) && !/\.(test|browser)\.tsx?$/.test(file))
            .map((file) => `${root}/${file}`),
        );
        return sourceFiles.flatMap((file) => literalPlaceholders(file, path, repoRoot));
      });
      expect(offenders).toEqual([]);
    }).pipe(Effect.provide(NodePath.layer)),
  );
});
