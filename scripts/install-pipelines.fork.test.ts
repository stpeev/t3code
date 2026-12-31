// oxlint-disable effecttsgo/node-builtin-import -- Uses the same path semantics as the standalone installer.
import * as NodePath from "node:path";

import { pipelinesStarterFiles } from "@t3tools/shared/pipelinesNode";
import { describe, expect, it } from "vite-plus/test";

import { installPipelines } from "./install-pipelines.fork.ts";

const targetDir = NodePath.resolve("home", "userdata");
const target = (path: string) => NodePath.join(targetDir, ...path.split("/"));
const fixture = [
  { path: "pipelines.yaml", text: "ROOT" },
  { path: "pipelines/one.yaml", text: "ONE" },
  { path: "pipelines/stage.md", text: "SUFFIX" },
];

const fakeFs = (files: Record<string, string> = {}) => {
  const disk = new Map(Object.entries(files));
  const writes: string[] = [];
  const copies: Array<[string, string]> = [];
  const reads: string[] = [];
  return {
    disk,
    writes,
    copies,
    reads,
    fs: {
      existsSync: (path: string) => disk.has(path),
      readFileSync: (path: string) => {
        reads.push(path);
        const content = disk.get(path);
        if (content === undefined) throw new Error(`ENOENT: ${path}`);
        return content;
      },
      mkdirSync: () => {},
      writeFileSync: (path: string, content: string) => {
        writes.push(path);
        disk.set(path, content);
      },
      copyFileSync: (from: string, to: string) => {
        const content = disk.get(from);
        if (content === undefined) throw new Error(`ENOENT: ${from}`);
        copies.push([from, to]);
        disk.set(to, content);
      },
    },
  };
};

describe("installPipelines", () => {
  it("installs every canonical starter file with the root last", () => {
    const { disk, writes, fs } = fakeFs();
    const result = installPipelines({ targetDir, force: false, fs });

    expect(result.status).toBe("installed");
    expect(result.files).toHaveLength(pipelinesStarterFiles().length);
    expect(writes.at(-1)).toBe(target("pipelines.yaml"));
    expect(disk.get(target("pipelines/standard.yaml"))).toContain("id: standard");
    expect(disk.get(target("pipelines/stage.md"))).toContain("PIPELINE: DONE");
  });

  it("writes includes before the root for a custom tree", () => {
    const { writes, fs } = fakeFs();
    installPipelines({ targetDir, force: false, files: fixture, fs });
    expect(writes).toEqual([
      target("pipelines/one.yaml"),
      target("pipelines/stage.md"),
      target("pipelines.yaml"),
    ]);
  });

  it("does nothing when the whole tree already matches", () => {
    const { writes, copies, fs } = fakeFs(
      Object.fromEntries(fixture.map((file) => [target(file.path), file.text])),
    );
    const result = installPipelines({ targetDir, force: false, files: fixture, fs });
    expect(result.status).toBe("up-to-date");
    expect(writes).toEqual([]);
    expect(copies).toEqual([]);
  });

  it("preflights conflicts so an unforced install writes no partial tree", () => {
    const { disk, writes, copies, fs } = fakeFs({ [target("pipelines/one.yaml")]: "MINE" });
    const result = installPipelines({ targetDir, force: false, files: fixture, fs });

    expect(result.status).toBe("kept");
    expect(writes).toEqual([]);
    expect(copies).toEqual([]);
    expect(disk.get(target("pipelines/one.yaml"))).toBe("MINE");
    expect(disk.has(target("pipelines.yaml"))).toBe(false);
    expect(disk.has(target("pipelines/stage.md"))).toBe(false);
  });

  it("backs up forced replacements and leaves target-only files alone", () => {
    const extra = target("pipelines/target-only.yaml");
    const { disk, writes, copies, fs } = fakeFs({
      [target("pipelines.yaml")]: "OLD ROOT",
      [target("pipelines/one.yaml")]: "MINE",
      [extra]: "EXTRA",
    });
    const result = installPipelines({ targetDir, force: true, files: fixture, fs });

    expect(result.status).toBe("overwritten");
    expect(writes).toEqual([
      target("pipelines/one.yaml"),
      target("pipelines/stage.md"),
      target("pipelines.yaml"),
    ]);
    expect(copies).toEqual([
      [target("pipelines/one.yaml"), `${target("pipelines/one.yaml")}.bak`],
      [target("pipelines.yaml"), `${target("pipelines.yaml")}.bak`],
    ]);
    expect(disk.get(target("pipelines/one.yaml"))).toBe("ONE");
    expect(disk.get(`${target("pipelines/one.yaml")}.bak`)).toBe("MINE");
    expect(disk.get(target("pipelines.yaml"))).toBe("ROOT");
    expect(disk.get(extra)).toBe("EXTRA");
  });

  it("keeps an alternative YAML root unless force is explicit", () => {
    const alternative = target("pipelines.yml");
    const unforced = fakeFs({ [alternative]: "ALTERNATIVE" });
    const kept = installPipelines({
      targetDir,
      force: false,
      files: fixture,
      fs: unforced.fs,
    });
    expect(kept.status).toBe("kept");
    expect(unforced.writes).toEqual([]);

    const forced = fakeFs({ [alternative]: "ALTERNATIVE" });
    const installed = installPipelines({
      targetDir,
      force: true,
      files: fixture,
      fs: forced.fs,
    });
    expect(installed.status).toBe("installed");
    expect(forced.disk.get(alternative)).toBe("ALTERNATIVE");
    expect(forced.disk.has(`${alternative}.bak`)).toBe(false);
    expect(forced.disk.get(target("pipelines.yaml"))).toBe("ROOT");
    expect(installed.files.find((file) => file.path === "pipelines.yml")?.status).toBe("kept");
  });

  it("ignores an old JSON file without reading or deleting it", () => {
    const legacy = target("pipelines.json");
    const { disk, reads, fs } = fakeFs({ [legacy]: "LEGACY" });
    const result = installPipelines({ targetDir, force: false, files: fixture, fs });

    expect(result.status).toBe("installed");
    expect(reads).not.toContain(legacy);
    expect(disk.get(legacy)).toBe("LEGACY");
    expect(disk.has(`${legacy}.bak`)).toBe(false);
    expect(disk.get(target("pipelines.yaml"))).toBe("ROOT");
    expect(result.files.some((file) => file.path === "pipelines.json")).toBe(false);
  });
});
