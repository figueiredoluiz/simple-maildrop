import { spawnSync } from "node:child_process";
import {
  chmodSync,
  copyFileSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join, sep } from "node:path";
import { fileURLToPath } from "node:url";

const codacyVersion = "0.36.0";
const codacyConfig = {
  version: 1,
  tools: [
    {
      toolId: "ESLint9",
      patterns: [
        "no-confusing-void-expression",
        "no-empty-function",
        "no-unnecessary-condition",
        "no-unused-vars",
        "require-await",
      ].map((rule) => ({ patternId: `ESLint9_@typescript-eslint_${rule}` })),
    },
    {
      toolId: "Lizard",
      patterns: [
        { patternId: "Lizard_ccn-medium", parameters: { threshold: "8" } },
        { patternId: "Lizard_nloc-medium", parameters: { threshold: "50" } },
        { patternId: "Lizard_file-nloc-medium", parameters: { threshold: "500" } },
      ],
    },
    {
      toolId: "Semgrep",
      patterns: [
        {
          patternId: "Semgrep_javascript.lang.security.audit.unsafe-dynamic-method.unsafe-dynamic-method",
        },
      ],
    },
  ],
  exclude: [],
};

function run(command, args, options = {}) {
  const result = spawnSync(command, args, {
    encoding: "utf8",
    stdio: ["ignore", "inherit", "inherit"],
    ...options,
  });
  if (result.error) throw result.error;
  if (result.status !== 0) {
    throw new Error(`${command} ${args[0]} failed (${result.signal ?? result.status})`);
  }
  return result.stdout?.trim();
}

function git(args, options) {
  return run("git", args, { stdio: ["ignore", "pipe", "inherit"], ...options });
}

function codacyCli(toolsDir) {
  const cli = join(toolsDir, "node_modules", "@codacy", "analysis-cli", "dist", "index.js");
  if (!existsSync(cli)) throw new Error("Install the analyzers with pnpm run hooks:install.");
  return cli;
}

function installHooks(commonDir, toolsDir) {
  const hooksPath = spawnSync("git", ["config", "--get", "core.hooksPath"], { encoding: "utf8" });
  if (hooksPath.error) throw hooksPath.error;
  if (hooksPath.status !== 1) {
    throw new Error("Cannot install hooks while Git has a custom hooks path or unreadable configuration.");
  }

  const hooksDir = join(commonDir, "hooks");
  const hooks = ["pre-commit", "pre-push"].map((name) => ({
    path: join(hooksDir, name),
    source: `#!/bin/sh\nexec node "$(dirname "$0")/simple-maildrop-check.mjs" ${name}\n`,
  }));
  for (const { path, source } of hooks) {
    if (existsSync(path) && readFileSync(path, "utf8") !== source) {
      throw new Error(`Existing Git hook would be overwritten: ${path}`);
    }
  }

  const env = { ...process.env, CODACY_GLOBAL_DIR: toolsDir };
  run("npm", [
    "install", "--prefix", toolsDir, "--save-exact", "--ignore-scripts",
    "--no-audit", "--no-fund", `@codacy/analysis-cli@${codacyVersion}`,
  ], { env });
  run(process.execPath, [
    codacyCli(toolsDir), "install", "--no-update-notifier",
    ...codacyConfig.tools.flatMap(({ toolId }) => ["--tool", toolId]),
  ], { env });

  mkdirSync(hooksDir, { recursive: true });
  copyFileSync(fileURLToPath(import.meta.url), join(hooksDir, "simple-maildrop-check.mjs"));
  for (const { path, source } of hooks) {
    if (!existsSync(path)) writeFileSync(path, source, { flag: "wx" });
    chmodSync(path, 0o755);
  }
  console.log("Installed the simple-maildrop pre-commit and pre-push hooks.");
}

function analyze(cwd, env, toolsDir, scratch, fileCount) {
  const config = join(scratch, "codacy.config.json");
  const output = join(scratch, "codacy-result.json");
  writeFileSync(config, JSON.stringify(codacyConfig));
  const analysis = spawnSync(process.execPath, [
    codacyCli(toolsDir), "analyze", ".", "--no-update-notifier", "--no-log",
    "--fail-if-missing", "--config-file", config,
    "--files", "src/**/*.ts", "tests/**/*.ts",
    "--parallel-tools", "3", "--tool-timeout", "60000",
    "--output-format", "json", "--output", output,
  ], {
    cwd,
    env: { ...env, CODACY_GLOBAL_DIR: toolsDir },
    stdio: ["ignore", "inherit", "inherit"],
  });
  if (analysis.error) throw analysis.error;
  if (!existsSync(output)) {
    throw new Error(`Codacy did not write a report (${analysis.signal ?? analysis.status}).`);
  }

  const report = JSON.parse(readFileSync(output, "utf8"));
  for (const issue of report.issues) {
    console.error(`${issue.filePath}:${issue.line} ${issue.patternId} ${issue.message}`);
  }
  for (const error of report.errors) console.error(error);
  const toolNames = [];
  for (const { toolId } of codacyConfig.tools) {
    const result = report.toolResults.find((tool) => tool.toolId === toolId);
    if (!result || result.status !== "success" || result.errorCount !== 0 || result.filesAnalyzed !== fileCount) {
      throw new Error(`Codacy did not complete ${toolId} on all ${fileCount} TypeScript files.`);
    }
    toolNames.push(`${toolId} (${result.filesAnalyzed} files)`);
  }
  if (report.errors.length || report.issues.length) throw new Error("Codacy reported findings or errors.");
  if (analysis.status !== 0) throw new Error(`Codacy failed (${analysis.signal ?? analysis.status}).`);
  console.log(`Codacy passed: ${toolNames.join(", ")}.`);
}

function checkSnapshot(tree, mode, toolsDir) {
  const scratch = mkdtempSync(join(tmpdir(), "simple-maildrop-check-"));
  try {
    const cwd = join(scratch, "snapshot");
    mkdirSync(cwd);
    // Use a separate index so unstaged edits and the caller's index stay untouched.
    const index = { ...process.env, GIT_INDEX_FILE: join(scratch, "index") };
    git(["-c", "core.sparseCheckout=false", "read-tree", tree], { env: index });
    const fileCount = git(["ls-files", "-z", "--", "src", "tests"], { env: index })
      .split("\0").filter((path) => path.endsWith(".ts")).length;
    if (fileCount === 0) throw new Error("No TypeScript files to validate.");
    git(["checkout-index", "--all", "--ignore-skip-worktree-bits", `--prefix=${cwd}${sep}`], { env: index });

    const env = { ...process.env, CI: "true", MAILDROP_LIVE_TEST: "0" };
    for (const key of git(["rev-parse", "--local-env-vars"]).split("\n")) delete env[key];
    git(["-c", "init.templateDir=", "init", "--quiet"], { cwd, env });
    run("pnpm", ["install", "--frozen-lockfile", "--ignore-scripts"], { cwd, env });
    if (mode !== "codacy") {
      run("pnpm", ["run", "typecheck"], { cwd, env });
      run("pnpm", ["run", "lint"], { cwd, env });
    }
    analyze(cwd, env, toolsDir, scratch, fileCount);
    if (mode === "pre-push") run("pnpm", ["test"], { cwd, env });
  } finally {
    rmSync(scratch, { recursive: true, force: true });
  }
}

function outgoingCommits() {
  const commits = new Set();
  for (const update of readFileSync(0, "utf8").trim().split("\n").filter(Boolean)) {
    // Git supplies the local ref and object ID, then the remote ref and object ID.
    const [, objectId] = update.split(/\s+/);
    if (!objectId) throw new Error("Invalid pre-push ref update.");
    if (/^0+$/.test(objectId)) continue;
    const object = git(["rev-parse", "--verify", `${objectId}^{}`]);
    if (git(["cat-file", "-t", object]) === "commit") commits.add(object);
  }
  return commits;
}

try {
  const mode = process.argv[2];
  const commonDir = git(["rev-parse", "--path-format=absolute", "--git-common-dir"]);
  const toolsDir = join(commonDir, `simple-maildrop-codacy-${codacyVersion}`);
  switch (mode) {
    case "install":
      installHooks(commonDir, toolsDir);
      break;
    case "pre-commit":
    case "codacy":
      checkSnapshot(git(["write-tree"]), mode, toolsDir);
      break;
    case "pre-push":
      for (const commit of outgoingCommits()) {
        console.log(`Checking outgoing commit ${commit.slice(0, 12)}.`);
        checkSnapshot(commit, mode, toolsDir);
      }
      break;
    default:
      throw new Error("Expected install, codacy, pre-commit, or pre-push.");
  }
} catch (error) {
  console.error(`simple-maildrop: ${error.message}`);
  process.exitCode = 1;
}
