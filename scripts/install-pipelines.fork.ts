#!/usr/bin/env node
// Installs the canonical split YAML pipelines tree to <T3 home>/userdata, where the server hot-reloads it.
// Usage: node scripts/install-pipelines.fork.ts [--home <dir>] [--force]
//   (default home: $T3CODE_HOME, else ~/.t3). Differing files and alternative roots are kept unless --force.
// oxlint-disable effecttsgo/node-builtin-import, effecttsgo/global-console -- A one-shot installer; synchronous Node APIs keep preflight and backup handling explicit.
import * as NodeFS from "node:fs";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";

import { type PipelinesStarterFile } from "@t3tools/shared/pipelines";
import { pipelinesStarterFiles } from "@t3tools/shared/pipelinesNode";

export type InstallPipelinesFileStatus = "installed" | "up-to-date" | "kept" | "overwritten";

export interface InstallPipelinesFileResult {
  readonly path: string;
  readonly target: string;
  readonly status: InstallPipelinesFileStatus;
  readonly bak: string | null;
}

export interface InstallPipelinesResult {
  readonly status: "installed" | "up-to-date" | "kept" | "overwritten";
  readonly targetDir: string;
  readonly files: ReadonlyArray<InstallPipelinesFileResult>;
}

export type InstallPipelinesFs = {
  existsSync: (path: string) => boolean;
  readFileSync: (path: string, encoding: "utf8") => string;
  mkdirSync: (path: string, options: { recursive: true }) => void;
  writeFileSync: (path: string, content: string) => void;
  copyFileSync: (from: string, to: string) => void;
};

interface InstallPlan {
  readonly file: PipelinesStarterFile;
  readonly target: string;
  readonly current: string | null;
}

const resultFor = (
  plan: InstallPlan,
  status: InstallPipelinesFileStatus,
  bak: string | null = null,
): InstallPipelinesFileResult => ({
  path: plan.file.path,
  target: plan.target,
  status,
  bak,
});

/**
 * Preflights every read before the first write. An unforced conflict therefore cannot leave a
 * half-installed tree; forced replacements keep a .bak and files outside the generated tree stay untouched.
 */
export function installPipelines(input: {
  readonly targetDir: string;
  readonly force: boolean;
  readonly files?: ReadonlyArray<PipelinesStarterFile>;
  readonly fs?: InstallPipelinesFs;
}): InstallPipelinesResult {
  const fs = input.fs ?? NodeFS;
  const files = input.files ?? pipelinesStarterFiles();
  const plans: InstallPlan[] = files.map((file) => {
    const target = NodePath.resolve(input.targetDir, ...file.path.split("/"));
    const relative = NodePath.relative(NodePath.resolve(input.targetDir), target);
    if (relative.startsWith("..") || NodePath.isAbsolute(relative)) {
      throw new Error(`Refusing to install outside ${input.targetDir}: ${file.path}`);
    }
    const current = fs.existsSync(target) ? fs.readFileSync(target, "utf8") : null;
    return { file, target, current };
  });

  const root = plans.find((plan) => plan.file.path === "pipelines.yaml");
  const alternativeRoots: InstallPlan[] =
    root === undefined || root.current === null
      ? (["pipelines.yml"] as const).flatMap((name) => {
          const target = NodePath.join(input.targetDir, name);
          if (!fs.existsSync(target)) return [];
          return [
            {
              file: { path: name, text: "" },
              target,
              current: fs.readFileSync(target, "utf8"),
            },
          ];
        })
      : [];
  const conflicts = plans.filter(
    (plan) => plan.current !== null && plan.current !== plan.file.text,
  );
  if (!input.force && (conflicts.length > 0 || alternativeRoots.length > 0)) {
    return {
      status: "kept",
      targetDir: input.targetDir,
      files: [
        ...plans.map((plan) =>
          resultFor(plan, plan.current === plan.file.text ? "up-to-date" : "kept"),
        ),
        ...alternativeRoots.map((plan) => resultFor(plan, "kept")),
      ],
    };
  }

  const results = new Map<string, InstallPipelinesFileResult>();
  const orderedPlans = [
    ...plans.filter((plan) => plan.file.path !== "pipelines.yaml"),
    ...plans.filter((plan) => plan.file.path === "pipelines.yaml"),
  ];
  for (const plan of orderedPlans) {
    if (plan.current === plan.file.text) {
      results.set(plan.file.path, resultFor(plan, "up-to-date"));
      continue;
    }
    fs.mkdirSync(NodePath.dirname(plan.target), { recursive: true });
    const replacing = plan.current !== null;
    const bak = replacing ? `${plan.target}.bak` : null;
    if (bak !== null) fs.copyFileSync(plan.target, bak);
    fs.writeFileSync(plan.target, plan.file.text);
    results.set(plan.file.path, resultFor(plan, replacing ? "overwritten" : "installed", bak));
  }

  const fileResults = [
    ...plans.map((plan) => results.get(plan.file.path)!),
    ...alternativeRoots.map((plan) => resultFor(plan, "kept")),
  ];
  const status = fileResults.some((file) => file.status === "overwritten")
    ? "overwritten"
    : fileResults.some((file) => file.status === "installed")
      ? "installed"
      : "up-to-date";
  return { status, targetDir: input.targetDir, files: fileResults };
}

if (import.meta.main) {
  const args = process.argv.slice(2);
  const homeFlag = args.indexOf("--home");
  const force = args.includes("--force");
  const home =
    homeFlag === -1
      ? (process.env.T3CODE_HOME ?? NodePath.join(NodeOS.homedir(), ".t3"))
      : NodePath.resolve(args[homeFlag + 1] ?? "");
  const result = installPipelines({ targetDir: NodePath.join(home, "userdata"), force });
  for (const file of result.files) {
    if (file.status === "kept") console.log(`Kept ${file.target}.`);
    if (file.status === "overwritten") console.log(`Previous copy: ${file.bak}.`);
  }
  switch (result.status) {
    case "installed":
      console.log(`Installed the pipelines YAML tree in ${result.targetDir}.`);
      break;
    case "up-to-date":
      console.log(`${result.targetDir} is already up to date.`);
      break;
    case "kept":
      console.log("No files were changed; pass --force to replace differing YAML files.");
      process.exitCode = 1;
      break;
    case "overwritten":
      console.log(`Installed the pipelines YAML tree in ${result.targetDir}.`);
      break;
  }
}
