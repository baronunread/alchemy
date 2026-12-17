#!/usr/bin/env -S node --conditions=bun
/**
 * check-zero-patches — enforce that the Alchemy Sproutboat provider's
 * `@distilled.cloud/sproutboat` SDK comes from STOCK Distilled with ZERO
 * patch files.
 *
 * It fails when:
 *   - the pinned distilled submodule is not stock upstream
 *     (`https://github.com/alchemy-run/distilled.git`) or has tracked local
 *     modifications;
 *   - `submodules/distilled/packages/sproutboat/patches/` contains any file;
 *   - the OpenAPI description fails the stock-converter spec lint
 *     (`scripts/spec-lint.ts`);
 *   - regenerating the Sproutboat SDK from a scratch copy of the package with
 *     no `patches/` directory (and `DISTILLED_SKIP_PATCHES=all`) differs from
 *     the committed generated SDK;
 *   - the generated SDK fails the contract tests (`scripts/distilled-contract.ts`)
 *     for R2 keys, the build events stream and typed refusals.
 *
 * Usage:
 *   node --conditions=bun scripts/check-zero-patches.ts
 *   node --conditions=bun scripts/check-zero-patches.ts --distilled <dir> --spec <file>
 * Options: --no-lint, --no-contract, --keep, --quiet.
 */

import { spawnSync } from "node:child_process";
import {
  cpSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { formatFindings, lintOpenApiSpec, parseSpecText } from "./spec-lint.ts";

const STOCK_DISTILLED_URL = "https://github.com/alchemy-run/distilled.git";
const MAX_DIFF_LINES = 60;

const args = process.argv.slice(2);
const valueOf = (flag: string): string | undefined => {
  const at = args.indexOf(flag);
  return at === -1 ? undefined : args[at + 1];
};
const hasFlag = (flag: string): boolean => args.includes(flag);

const repoRoot = path.resolve(import.meta.dirname, "../../..");
const providerPackageDir = path.resolve(import.meta.dirname, "..");
const distilledOverride = valueOf("--distilled");
const distilledDir =
  distilledOverride ??
  process.env.SPROUTBOAT_DISTILLED_DIR ??
  path.resolve(repoRoot, "submodules/distilled");
const distilledPackageDir = path.join(distilledDir, "packages/sproutboat");

const problems: string[] = [];
const notes: string[] = [];
const fail = (message: string) => problems.push(message);
const note = (message: string) => notes.push(message);
const section = (title: string) => console.log(`\n=== ${title}`);

type RunResult = {
  readonly status: number | null;
  readonly stdout: string;
  readonly stderr: string;
  readonly error?: Error;
};

const run = (
  command: string,
  commandArgs: readonly string[],
  options: { cwd: string; env?: NodeJS.ProcessEnv },
): RunResult => {
  const result = spawnSync(command, [...commandArgs], {
    cwd: options.cwd,
    env: options.env ?? process.env,
    encoding: "utf8",
  });
  return {
    status: result.status,
    stdout: result.stdout ?? "",
    stderr: result.stderr ?? "",
    ...(result.error ? { error: result.error } : {}),
  };
};

const tail = (text: string, lines = 25): string => {
  const all = text.trimEnd().split("\n");
  return all.slice(-lines).join("\n");
};

const listFiles = (dir: string): string[] => {
  if (!existsSync(dir)) return [];
  const out: string[] = [];
  const walk = (current: string) => {
    for (const entry of readdirSync(current, { withFileTypes: true })) {
      const full = path.join(current, entry.name);
      if (entry.isDirectory()) walk(full);
      else out.push(full);
    }
  };
  walk(dir);
  return out.sort();
};

const relativeTo = (base: string, file: string) =>
  path.relative(base, file).split(path.sep).join("/");

// ---------------------------------------------------------------------------
// 1. Stock Distilled source check (only when using the pinned submodule).

section("stock Distilled source");
if (distilledOverride !== undefined) {
  note(`using --distilled ${distilledDir} (stock source check skipped)`);
  console.log(`--distilled override: ${distilledDir}`);
} else {
  const gitmodules = run(
    "git",
    ["config", "--file", ".gitmodules", "--get", "submodule.distilled.url"],
    {
      cwd: repoRoot,
    },
  );
  const url = gitmodules.stdout.trim();
  if (url !== STOCK_DISTILLED_URL) {
    fail(
      `submodules/distilled is configured from "${url || "(missing)"}"; zero-patch enforcement only accepts stock Distilled (${STOCK_DISTILLED_URL})`,
    );
  } else {
    console.log(`distilled remote: ${url} (stock)`);
  }
  if (existsSync(path.join(distilledDir, ".git"))) {
    const dirty = run("git", ["status", "--porcelain", "--untracked-files=no"], {
      cwd: distilledDir,
    });
    if (dirty.error) {
      fail(`could not inspect distilled submodule: ${dirty.error.message}`);
    } else if (dirty.stdout.trim() !== "") {
      fail(`pinned distilled submodule has tracked local modifications:\n${dirty.stdout.trim()}`);
    } else {
      console.log("distilled submodule: clean (committed tree)");
    }
  } else {
    fail(
      `submodules/distilled is not a git checkout at ${distilledDir}; run git submodule update --init`,
    );
  }
}

if (!existsSync(distilledPackageDir)) {
  fail(`distilled Sproutboat package not found at ${distilledPackageDir}`);
}

// ---------------------------------------------------------------------------
// 2. Patch files must not exist.

section("patch files");
const patchesDir = path.join(distilledPackageDir, "patches");
const patchFiles = listFiles(patchesDir);
if (patchFiles.length === 0) {
  console.log(
    `patches/: none${existsSync(patchesDir) ? " (empty directory)" : " (directory absent)"}`,
  );
} else {
  console.log(`patches/: ${patchFiles.length} file(s) found`);
  for (const file of patchFiles) console.log(`  - ${relativeTo(distilledPackageDir, file)}`);
  fail(
    `packages/sproutboat/patches/ contains ${patchFiles.length} patch file(s): ${patchFiles
      .map((file) => relativeTo(distilledPackageDir, file))
      .join(", ")}`,
  );
}

// ---------------------------------------------------------------------------
// 3. OpenAPI spec lint.

section("spec lint");
const specPathArg = valueOf("--spec");
const defaultSpec = path.join(
  distilledPackageDir,
  "specs/spec-mirror-sproutboat/specs/openapi.yaml",
);
const specPath = specPathArg ? path.resolve(specPathArg) : defaultSpec;
let specText: string | undefined;
if (!existsSync(specPath)) {
  fail(
    `spec not found at ${specPath}; initialize the mirror with \`git -C submodules/distilled submodule update --init --depth=1 -- packages/sproutboat/specs/spec-mirror-sproutboat\` or pass --spec <file>`,
  );
} else {
  specText = readFileSync(specPath, "utf8");
  console.log(`spec: ${specPath}`);
  if (!hasFlag("--no-lint")) {
    try {
      const findings = lintOpenApiSpec(parseSpecText(specText));
      for (const line of formatFindings(findings)) console.log(line);
      const errors = findings.filter((finding) => finding.level === "error");
      const warnings = findings.filter((finding) => finding.level === "warning");
      console.log(`spec lint: ${errors.length} error(s), ${warnings.length} warning(s)`);
      if (errors.length > 0) {
        fail(`spec lint found ${errors.length} error(s) (see above)`);
      }
    } catch (error) {
      fail(`spec lint failed: ${error instanceof Error ? error.message : String(error)}`);
    }
  } else {
    note("spec lint skipped (--no-lint)");
  }
}

// ---------------------------------------------------------------------------
// 4. Regenerate the SDK from stock Distilled with no patches and diff.

section("regenerate from stock Distilled without patches");
let scratchDir: string | undefined;
let generatedSdkEntry: string | undefined;

if (specText !== undefined && existsSync(path.join(distilledPackageDir, "scripts/convert.ts"))) {
  scratchDir = mkdtempSync(path.join(os.tmpdir(), "sproutboat-zero-patch-"));
  const packageScratch = scratchDir;
  mkdirSync(path.join(packageScratch, "src"), { recursive: true });
  mkdirSync(path.join(packageScratch, ".generated-specs"), { recursive: true });
  cpSync(path.join(distilledPackageDir, "package.json"), path.join(packageScratch, "package.json"));
  cpSync(path.join(distilledPackageDir, "scripts"), path.join(packageScratch, "scripts"), {
    recursive: true,
  });
  if (existsSync(path.join(distilledPackageDir, "src"))) {
    cpSync(path.join(distilledPackageDir, "src"), path.join(packageScratch, "src"), {
      recursive: true,
    });
  }
  const sourceNodeModules = path.join(distilledPackageDir, "node_modules");
  if (existsSync(sourceNodeModules)) {
    symlinkSync(sourceNodeModules, path.join(packageScratch, "node_modules"), "dir");
  }
  const specDir = path.join(packageScratch, "specs/spec-mirror-sproutboat/specs");
  mkdirSync(specDir, { recursive: true });
  writeFileSync(path.join(specDir, "openapi.yaml"), specText);

  const env = { ...process.env, DISTILLED_SKIP_PATCHES: "all" };
  // Run from the repo root: generate's formatter calls `pnpm exec oxfmt`
  // in its cwd, which needs the workspace's root node_modules.
  const convert = run(
    process.execPath,
    ["--conditions=bun", path.join(packageScratch, "scripts/convert.ts")],
    { cwd: repoRoot, env },
  );
  if (convert.error || convert.status !== 0) {
    fail(
      `stock convert failed${convert.error ? `: ${convert.error.message}` : ` (exit ${convert.status}):\n${tail(convert.stderr || convert.stdout)}`}`,
    );
  } else {
    const generate = run(
      process.execPath,
      ["--conditions=bun", path.join(packageScratch, "scripts/generate.ts")],
      { cwd: repoRoot, env },
    );
    if (generate.error || generate.status !== 0) {
      fail(
        `stock generate failed${generate.error ? `: ${generate.error.message}` : ` (exit ${generate.status}):\n${tail(generate.stderr || generate.stdout)}`}`,
      );
    } else {
      console.log("stock convert and generate: ok (scratch copy, no patches directory)");
      const realServices = path.join(distilledPackageDir, "src/services");
      const generatedServices = path.join(packageScratch, "src/services");
      const realFiles = new Set(
        listFiles(realServices)
          .filter((file) => file.endsWith(".ts"))
          .map((file) => relativeTo(realServices, file)),
      );
      const generatedFiles = new Set(
        listFiles(generatedServices)
          .filter((file) => file.endsWith(".ts"))
          .map((file) => relativeTo(generatedServices, file)),
      );
      const all = [...new Set([...realFiles, ...generatedFiles])].sort();
      const differing: string[] = [];
      for (const rel of all) {
        const real = path.join(realServices, rel);
        const generated = path.join(generatedServices, rel);
        if (!existsSync(real) || !existsSync(generated)) {
          differing.push(rel);
          continue;
        }
        if (readFileSync(real, "utf8") !== readFileSync(generated, "utf8")) differing.push(rel);
      }
      if (differing.length === 0) {
        console.log(`generated SDK matches committed output (${all.length} file(s))`);
      } else {
        console.log(`generated SDK differs in ${differing.length} file(s):`);
        for (const rel of differing) {
          console.log(`\n--- committed/src/services/${rel}`);
          console.log(`+++ regenerated/src/services/${rel}`);
          const real = path.join(realServices, rel);
          const generated = path.join(generatedServices, rel);
          if (!existsSync(real) || !existsSync(generated)) {
            console.log(
              existsSync(real)
                ? "  (absent from regenerated output)"
                : "  (absent from committed output)",
            );
            continue;
          }
          const diff = run(
            "git",
            ["diff", "--no-index", "--no-color", "--unified=2", "--", real, generated],
            { cwd: repoRoot },
          );
          const lines = diff.stdout.trimEnd().split("\n");
          // Drop the git diff header lines (paths are already printed above).
          const body = lines.slice(2);
          console.log(body.slice(0, MAX_DIFF_LINES).join("\n"));
          if (body.length > MAX_DIFF_LINES) {
            console.log(`... ${body.length - MAX_DIFF_LINES} more diff line(s)`);
          }
        }
        fail(
          `generated SDK differs from committed output in ${differing.length} file(s): ${differing.join(", ")}`,
        );
      }
      const entry = path.join(packageScratch, "src/index.ts");
      if (existsSync(entry)) generatedSdkEntry = entry;
    }
  }
  if (hasFlag("--keep")) note(`scratch kept at ${packageScratch}`);
} else if (specText === undefined) {
  note("generation skipped: no spec file");
} else {
  fail(`distilled package has no scripts/convert.ts at ${distilledPackageDir}`);
}

// ---------------------------------------------------------------------------
// 5. Contract tests against the generated SDK.

section("contract tests (stock Distilled, no patches)");
if (hasFlag("--no-contract")) {
  note("contract tests skipped (--no-contract)");
} else if (generatedSdkEntry === undefined) {
  fail("contract tests not run: no generated SDK entry (generation failed)");
} else {
  const contractScript = path.join(providerPackageDir, "scripts/distilled-contract.ts");
  const bun = process.env.BUN_BIN ?? "bun";
  const contract = run(bun, [contractScript, "--sdk", generatedSdkEntry], {
    cwd: repoRoot,
    env: { ...process.env, SPROUTBOAT_DISTILLED_DIR: distilledDir },
  });
  if (contract.error) {
    fail(`could not run bun (${bun}): ${contract.error.message}`);
  } else if (!hasFlag("--quiet") && contract.stdout.trim() !== "") {
    console.log(contract.stdout.trim());
  }
  if (contract.status !== 0 && !contract.error) {
    const failure = contract.stderr.trim() || tail(contract.stdout);
    fail(`contract tests failed (exit ${contract.status})${failure ? `:\n${failure}` : ""}`);
  }
}

// ---------------------------------------------------------------------------
// Summary.

if (scratchDir !== undefined && !hasFlag("--keep")) {
  rmSync(scratchDir, { recursive: true, force: true });
}

console.log("\n=== summary");
for (const message of notes) console.log(`note: ${message}`);
if (problems.length === 0) {
  console.log("PASS: stock Distilled, zero patches, no SDK diff, contract tests green");
  process.exit(0);
}
for (const problem of problems) console.log(`FAIL: ${problem}`);
console.log(`\nFAILED: ${problems.length} problem(s)`);
process.exit(1);
