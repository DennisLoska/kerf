import { spawnSync } from "node:child_process";
import { mkdir, mkdtemp, readdir, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const __dirname = dirname(fileURLToPath(import.meta.url));
const repoRoot = resolve(__dirname, "..");
const runBun = process.argv.includes("--bun");

const REQUIRED_FILES = [
  "dist/index.js",
  "dist/index.d.ts",
  "dist/index.js.map",
  "dist/index.d.ts.map",
  "README.md",
  "LICENSE",
  "package.json",
];

const FORBIDDEN_PREFIXES = [
  "src/",
  "tests/",
  "docs/",
  "scripts/",
  "coverage/",
  ".github/",
  ".git/",
];

const ALLOWED_DIST_EXTENSIONS = [".d.ts.map", ".js.map", ".d.ts", ".js"];

async function collectSrcModules(dir, prefix = "", modules = new Set()) {
  const entries = await readdir(dir, { withFileTypes: true });
  for (const entry of entries) {
    const rel = prefix ? `${prefix}/${entry.name}` : entry.name;
    if (entry.isDirectory()) {
      await collectSrcModules(join(dir, entry.name), rel, modules);
    } else if (entry.isFile() && entry.name.endsWith(".ts") && !entry.name.endsWith(".d.ts")) {
      modules.add(rel.slice(0, -".ts".length));
    }
  }
  return modules;
}

function isValidDistPath(filePath, srcModules) {
  const normalized = filePath.replace(/\\/g, "/");
  if (!normalized.startsWith("dist/")) {
    return false;
  }
  const relPath = normalized.slice("dist/".length);
  const ext = ALLOWED_DIST_EXTENSIONS.find((suffix) => relPath.endsWith(suffix));
  if (!ext) {
    return false;
  }
  const moduleStem = relPath.slice(0, -ext.length);
  return srcModules.has(moduleStem);
}

function isForbiddenPath(filePath) {
  const normalized = filePath.replace(/\\/g, "/");
  if (FORBIDDEN_PREFIXES.some((prefix) => normalized.startsWith(prefix))) {
    return true;
  }
  const segments = normalized.split("/");
  for (const segment of segments) {
    if (segment === ".env" || segment.startsWith(".env.") || segment === "auth.json") {
      return true;
    }
  }
  if (normalized.endsWith(".tgz") || /\.(?:test|spec)\.[cm]?[jt]s$/.test(normalized)) {
    return true;
  }
  return false;
}

function runCommand(command, args, options = {}) {
  const result = spawnSync(command, args, {
    cwd: options.cwd ?? repoRoot,
    encoding: "utf8",
    stdio: options.capture ? ["ignore", "pipe", "pipe"] : "inherit",
    shell: process.platform === "win32" && (command === "npm" || command === "bun"),
  });

  if (result.error) {
    throw new Error(`Failed to execute ${command} ${args.join(" ")}: ${result.error.message}`);
  }
  if (result.status !== 0) {
    const stderr = result.stderr ? `\n${result.stderr.trim()}` : "";
    const stdout = result.stdout ? `\n${result.stdout.trim()}` : "";
    throw new Error(
      `Command failed (exit ${result.status}): ${command} ${args.join(" ")}${stdout}${stderr}`,
    );
  }
  return result;
}

function parsePackOutput(stdout) {
  const trimmed = stdout.trim();
  const start = trimmed.indexOf("[");
  const end = trimmed.lastIndexOf("]");
  if (start === -1 || end === -1 || end < start) {
    throw new Error(`Unexpected npm pack --json output:\n${trimmed}`);
  }
  const parsed = JSON.parse(trimmed.slice(start, end + 1));
  if (!Array.isArray(parsed) || parsed.length !== 1) {
    throw new Error(`Expected exactly 1 pack entry, received ${JSON.stringify(parsed)}`);
  }
  return parsed[0];
}

const SMOKE_SOURCE = `import {
  kerf,
  custom,
  memoryCooldownStore,
  KerfError,
} from "kerf";

const router = kerf()
  .use(custom({
    id: "smoke",
    defaultModel: "fake",
    transport: {
      async complete({ route }) {
        return {
          route,
          text: "kerf-ok",
          toolCalls: [],
          finishReason: "stop",
        };
      },
      async *stream({ route }) {
        yield { type: "start", route };
        yield { type: "text-delta", text: "kerf-ok" };
        yield { type: "finish", route, reason: "stop" };
      },
    },
  }))
  .cooldowns(memoryCooldownStore())
  .build();

const result = await router.complete({
  messages: [{ role: "user", content: "test" }],
});

if (result.text !== "kerf-ok") {
  throw new Error("Installed package completion failed");
}

const events = [];
for await (const event of router.stream({
  messages: [{ role: "user", content: "test" }],
})) {
  events.push(event.type);
}

if (events.join(",") !== "start,text-delta,finish") {
  throw new Error("Installed package stream failed");
}

if (new KerfError("auth").toJSON().code !== "auth") {
  throw new Error("Installed package error export failed");
}
`;

const TYPECHECK_SOURCE = `import {
  anthropic,
  createRouter,
  custom,
  fileCooldownStore,
  kerf,
  KerfError,
  lmstudio,
  memoryCooldownStore,
  ModelNotAllowedError,
  openai,
  openaiCompatible,
  opencodeGo,
  RoutesExhaustedError,
} from "kerf";
import type {
  Catalog,
  Completion,
  FileCooldownStoreOptions,
  KerfErrorOptions,
  Router,
  RouterStatus,
  StreamEvent,
  StructuredCompletion,
} from "kerf";

const storeOptions: FileCooldownStoreOptions = { lockTimeoutMs: 1_000 };
const errorOptions: KerfErrorOptions = { status: 429, retryAfterMs: 1_000 };
const err: KerfError = new KerfError("rate_limited", errorOptions);
const denied: ModelNotAllowedError = new ModelNotAllowedError({ provider: "openai", model: "x" });
const exhausted: RoutesExhaustedError = new RoutesExhaustedError([]);
void err;
void denied;
void exhausted;

const router: Router = kerf()
  .use(opencodeGo({ defaultModel: "gpt-6-luna" }))
  .use(openai({ defaultModel: "gpt-6.2-sol" }))
  .use(anthropic({ defaultModel: "claude-sonnet-5-5" }))
  .use(lmstudio({ defaultModel: "local-model" }))
  .use(openaiCompatible({ id: "compat", baseURL: "http://127.0.0.1:8000/v1", defaultModel: "m" }))
  .use(
    custom({
      id: "smoke",
      defaultModel: "fake",
      transport: {
        async complete({ route }): Promise<Completion> {
          return { route, text: "ok", toolCalls: [], finishReason: "stop" };
        },
        async *stream({ route }): AsyncIterable<StreamEvent> {
          yield { type: "start", route };
          yield { type: "finish", route, reason: "stop" };
        },
      },
    }),
  )
  .fallback("smoke", "opencode-go", "openai", "anthropic")
  .cooldowns(fileCooldownStore(storeOptions))
  .timeout(5_000)
  .build();

const declarative: Router = createRouter({
  providers: [openai({ defaultModel: "gpt-6.2-sol" })],
  cooldowns: memoryCooldownStore(),
});

async function checkTypes(): Promise<void> {
  const completion: Completion = await router.complete({
    messages: [{ role: "user", content: "hello" }],
  });
  const structured: StructuredCompletion<{ ok: boolean }> = await declarative.completeObject({
    messages: [{ role: "user", content: "hello" }],
    schema: {
      name: "ok",
      jsonSchema: { type: "object", properties: { ok: { type: "boolean" } }, required: ["ok"] },
      validate: (value) => value as { ok: boolean },
    },
  });
  const catalog: Catalog = await router.listModels();
  const status: RouterStatus = await router.status();
  void completion;
  void structured;
  void catalog;
  void status;
}

void checkTypes;
`;

async function main() {
  const workDir = await mkdtemp(join(tmpdir(), "kerf-verify-"));
  const packDir = join(workDir, "pack");
  const consumerDir = join(workDir, "consumer");

  try {
    await mkdir(packDir, { recursive: true });
    await mkdir(consumerDir, { recursive: true });

    const packResult = runCommand(
      "npm",
      ["pack", "--json", "--pack-destination", packDir],
      { cwd: repoRoot, capture: true },
    );
    const packInfo = parsePackOutput(packResult.stdout);
    const tarballPath = join(packDir, packInfo.filename);
    const packedPaths = (packInfo.files ?? []).map((entry) => entry.path);

    for (const required of REQUIRED_FILES) {
      if (!packedPaths.includes(required)) {
        throw new Error(`Packed tarball is missing required file: ${required}`);
      }
    }

    const forbidden = packedPaths.filter(isForbiddenPath);
    if (forbidden.length > 0) {
      throw new Error(`Packed tarball includes forbidden files: ${forbidden.join(", ")}`);
    }

    const srcModules = await collectSrcModules(join(repoRoot, "src"));
    const unexpectedDistFiles = packedPaths.filter(
      (filePath) =>
        filePath.replace(/\\/g, "/").startsWith("dist/") &&
        !isValidDistPath(filePath, srcModules),
    );
    if (unexpectedDistFiles.length > 0) {
      throw new Error(
        `Packed tarball includes unexpected dist/ artifacts: ${unexpectedDistFiles.join(", ")}`,
      );
    }

    console.log(
      `Verified tarball ${packInfo.filename} (${packedPaths.length} files, ${packInfo.size} bytes).`,
    );

    await writeFile(
      join(consumerDir, "package.json"),
      `${JSON.stringify(
        {
          name: "kerf-smoke-consumer",
          private: true,
          type: "module",
        },
        null,
        2,
      )}\n`,
      "utf8",
    );

    runCommand(
      "npm",
      ["install", "--no-audit", "--no-fund", "--prefer-offline", tarballPath],
      { cwd: consumerDir },
    );

    await writeFile(join(consumerDir, "smoke.mjs"), SMOKE_SOURCE, "utf8");
    await writeFile(join(consumerDir, "typecheck.ts"), TYPECHECK_SOURCE, "utf8");
    await writeFile(
      join(consumerDir, "tsconfig.json"),
      `${JSON.stringify(
        {
          compilerOptions: {
            target: "ES2022",
            module: "NodeNext",
            moduleResolution: "NodeNext",
            lib: ["ES2022", "DOM", "DOM.Iterable"],
            strict: true,
            noUncheckedIndexedAccess: true,
            verbatimModuleSyntax: true,
            skipLibCheck: true,
            noEmit: true,
          },
          include: ["typecheck.ts"],
        },
        null,
        2,
      )}\n`,
      "utf8",
    );

    runCommand(process.execPath, ["smoke.mjs"], { cwd: consumerDir });
    console.log("Node ESM installed-package smoke test passed.");

    const tscBin = resolve(repoRoot, "node_modules", "typescript", "bin", "tsc");
    runCommand(process.execPath, [tscBin, "--noEmit", "-p", join(consumerDir, "tsconfig.json")], {
      cwd: consumerDir,
    });
    console.log("External TypeScript consumer declaration check passed.");

    if (runBun) {
      runCommand("bun", ["smoke.mjs"], { cwd: consumerDir });
      console.log("Bun ESM installed-package smoke test passed.");
    }
  } finally {
    await rm(workDir, { recursive: true, force: true });
  }
}

await main();
