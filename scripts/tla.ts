import fs from "node:fs";
import { createRequire } from "node:module";
import path from "node:path";

import { check, compile, formatValue, parseConfig } from "tla";
import type { Violation } from "tla";

const repoRoot = path.resolve(import.meta.dirname, "..");
const modelsDir = path.join(repoRoot, "tests", "tla");

function resolveTsLibDir(): string {
  const requireFromTs = createRequire(import.meta.resolve("typescript"));
  const platformPkg = `@typescript/typescript-${process.platform}-${process.arch}/package.json`;

  try {
    const candidate = path.join(path.dirname(requireFromTs.resolve(platformPkg)), "lib");

    if (fs.existsSync(path.join(candidate, "lib.es5.d.ts"))) {
      return candidate;
    }
  } catch {
    return path.join(path.dirname(requireFromTs.resolve("typescript/package.json")), "lib");
  }

  return path.join(path.dirname(requireFromTs.resolve("typescript/package.json")), "lib");
}

function loadLibraries(): Map<string, string> {
  const tsLibDir = resolveTsLibDir();
  const libs = new Map<string, string>();

  for (const name of fs.readdirSync(tsLibDir)) {
    if (name.startsWith("lib.") && name.endsWith(".d.ts")) {
      libs.set(name, fs.readFileSync(path.join(tsLibDir, name), "utf-8"));
    }
  }

  return libs;
}

function loadProjectFiles(): Map<string, string> {
  const files = new Map<string, string>();

  function walk(dir: string, relPrefix: string) {
    for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
      const full = path.join(dir, entry.name);
      const rel = `${relPrefix}/${entry.name}`;

      if (entry.isDirectory()) {
        walk(full, rel);
      } else if (entry.name.endsWith(".ts") || entry.name.endsWith(".tsx")) {
        files.set(rel, fs.readFileSync(full, "utf-8"));
      }
    }
  }

  walk(path.join(repoRoot, "src"), "/src");
  files.set(
    "/tsconfig.json",
    JSON.stringify({
      compilerOptions: {
        target: "ESNext",
        module: "Preserve",
        moduleResolution: "bundler",
        strict: true,
        allowImportingTsExtensions: true,
      },
    })
  );

  return files;
}

function printViolation(status: string, violation: Violation) {
  console.error(`\n--- VIOLATION [${status}]: ${violation.name} ---`);

  if (violation.message !== undefined) {
    console.error(`message: ${violation.message}`);
  }

  if (violation.properties !== undefined) {
    console.error(`properties: ${violation.properties.join(", ")}`);
  }

  for (const [index, step] of violation.trace.entries()) {
    const header = step.action === undefined ? "<Initial state>" : (step.label ?? step.action);
    console.error(`State ${index + 1}: ${header}`);

    for (const [key, value] of Object.entries(step.state)) {
      console.error(`  ${key} = ${formatValue(value)}`);
    }
  }

  if (violation.loopStart !== undefined) {
    console.error(`Back to state ${violation.loopStart + 1}: ${violation.loopLabel ?? ""}`);
  }
}

function resolveModels(args: readonly string[]): string[] {
  if (args.length > 0) {
    return args.map((arg) => {
      return path.isAbsolute(arg) ? arg : path.resolve(repoRoot, arg);
    });
  }

  return fs
    .readdirSync(modelsDir)
    .filter((name) => {
      return name.endsWith(".tla.ts");
    })
    .toSorted()
    .map((name) => {
      return path.join(modelsDir, name);
    });
}

async function runModel(
  modelPath: string,
  libraries: ReadonlyMap<string, string>,
  files: ReadonlyMap<string, string>
): Promise<boolean> {
  const name = path.basename(modelPath);
  const source = fs.readFileSync(modelPath, "utf-8");
  const start = Date.now();

  const spec = await compile({ source, fileName: `/tests/tla/${name}`, libraries, files });
  const config = parseConfig(spec.config);
  const violations: { readonly status: string; readonly violation: Violation }[] = [];

  const result = await check({
    ...spec,
    config,
    onProgress: (event) => {
      if (event.kind === "violation") {
        violations.push({ status: event.status, violation: event.violation });
      }
    },
  });

  const elapsed = ((Date.now() - start) / 1000).toFixed(2);
  const summary = `${name}: ${result.status} (generated=${result.generatedStates}, distinct=${result.distinctStates}, depth=${result.depth}, ${elapsed}s)`;

  if (result.status === "success") {
    console.log(`PASS ${summary}`);

    return true;
  }

  console.error(`FAIL ${summary}`);

  let allViolations = violations;

  if (allViolations.length === 0 && result.violation !== undefined) {
    allViolations = [{ status: result.status, violation: result.violation }];
  }

  for (const item of allViolations) {
    printViolation(item.status, item.violation);
  }

  if (result.failure !== undefined) {
    console.error(`\n--- EVALUATION FAILURE ---\n${result.failure.message}`);
  }

  return false;
}

async function runModels(
  paths: readonly string[],
  index: number,
  libraries: ReadonlyMap<string, string>,
  files: ReadonlyMap<string, string>
): Promise<boolean> {
  const modelPath = paths[index];

  if (modelPath === undefined) {
    return true;
  }

  const passed = await runModel(modelPath, libraries, files);
  const restPassed = await runModels(paths, index + 1, libraries, files);

  return passed && restPassed;
}

const libraries = loadLibraries();
const files = loadProjectFiles();
const modelPaths = resolveModels(process.argv.slice(2));

if (modelPaths.length === 0) {
  console.error("No .tla.ts models found.");
  process.exit(1);
}

const passedAll = await runModels(modelPaths, 0, libraries, files);

if (!passedAll) {
  process.exit(1);
}
