import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";

import { KerfError } from "../../src/errors.js";
import {
  anthropic,
  createRuntimeProvider,
  custom,
  lmstudio,
  openai,
  openaiCompatible,
  opencodeGo,
} from "../../src/providers/index.js";
import { resolveCredential } from "../../src/providers/credentials.js";
import type { StreamEvent, Transport } from "../../src/types.js";

const MANAGED_ENV_KEYS = [
  "ANTHROPIC_API_KEY",
  "HOME",
  "OPENAI_API_KEY",
  "OPENCODE_API_KEY",
  "USERPROFILE",
  "XDG_DATA_HOME",
] as const;

const CREDENTIAL_ENV_KEYS = new Set<string>([
  "ANTHROPIC_API_KEY",
  "HOME",
  "OPENAI_API_KEY",
  "OPENCODE_API_KEY",
  "USERPROFILE",
]);

const savedEnv = new Map<string, string | undefined>();
const temporaryDirectories: string[] = [];

function withEnv(
  overrides: Readonly<Record<string, string | undefined>>,
  run: () => Promise<void>,
): Promise<void> {
  const previous = new Map<string, string | undefined>();

  for (const [name, value] of Object.entries(overrides)) {
    previous.set(name, process.env[name]);
    if (value === undefined) {
      delete process.env[name];
    } else {
      process.env[name] = value;
    }
  }

  return run().finally(() => {
    for (const [name, value] of previous) {
      if (value === undefined) {
        delete process.env[name];
      } else {
        process.env[name] = value;
      }
    }
  });
}

function countCredentialEnvReads(run: () => void): number {
  const realEnv = process.env;
  let reads = 0;

  const probe = new Proxy(realEnv, {
    get(target, property, receiver) {
      if (typeof property === "string" && CREDENTIAL_ENV_KEYS.has(property)) {
        reads += 1;
      }
      return Reflect.get(target, property, receiver) as string | undefined;
    },
  });

  Object.defineProperty(process, "env", {
    value: probe,
    configurable: true,
    writable: true,
    enumerable: true,
  });

  try {
    run();
  } finally {
    Object.defineProperty(process, "env", {
      value: realEnv,
      configurable: true,
      writable: true,
      enumerable: true,
    });
  }

  return reads;
}

async function makeDirectory(): Promise<string> {
  const directory = await mkdtemp(join(tmpdir(), "kerf-credentials-"));
  temporaryDirectories.push(directory);
  return directory;
}

async function writeAuthJson(payload: unknown): Promise<string> {
  const directory = await makeDirectory();
  const file = join(directory, "auth.json");
  await writeFile(file, JSON.stringify(payload), "utf8");
  return file;
}

async function writeRawAuthFile(contents: string): Promise<string> {
  const directory = await makeDirectory();
  const file = join(directory, "auth.json");
  await writeFile(file, contents, "utf8");
  return file;
}

function stubTransport(): Transport {
  return {
    async complete() {
      return {
        route: { provider: "custom-provider", model: "custom-model" },
        text: "",
        toolCalls: [],
        finishReason: "stop",
      };
    },
    stream(): AsyncIterable<StreamEvent> {
      throw new KerfError("internal");
    },
    listModels(): Promise<readonly never[]> {
      return Promise.resolve([]);
    },
  };
}

beforeEach(() => {
  savedEnv.clear();
  for (const key of MANAGED_ENV_KEYS) {
    savedEnv.set(key, process.env[key]);
    delete process.env[key];
  }
});

afterEach(async () => {
  for (const [key, value] of savedEnv) {
    if (value === undefined) {
      delete process.env[key];
    } else {
      process.env[key] = value;
    }
  }

  for (const directory of temporaryDirectories.splice(0)) {
    await rm(directory, { recursive: true, force: true });
  }
});

describe("resolveCredential", () => {
  describe("opencode go", () => {
    it("prefers an explicit API key over the environment and the auth file", async () => {
      process.env.OPENCODE_API_KEY = "env-key";
      const authFile = await writeAuthJson({ "opencode-go": { key: "file-key" } });

      const credential = await resolveCredential(
        opencodeGo({ defaultModel: "deepseek-v4.1-flash", apiKey: "explicit-key", authFile }),
      );

      expect(credential).toBe("explicit-key");
    });

    it("prefers OPENCODE_API_KEY over the configured auth file", async () => {
      process.env.OPENCODE_API_KEY = "env-key";
      const authFile = await writeAuthJson({ "opencode-go": { key: "file-key" } });

      const credential = await resolveCredential(
        opencodeGo({ defaultModel: "deepseek-v4.1-flash", authFile }),
      );

      expect(credential).toBe("env-key");
    });

    it("reads only the opencode-go key from the auth file", async () => {
      const authFile = await writeAuthJson({
        openai: { key: "openai-key" },
        "opencode-go": { key: "go-key" },
        opencode: { key: "zen-key" },
      });

      const credential = await resolveCredential(
        opencodeGo({ defaultModel: "deepseek-v4.1-flash", authFile }),
      );

      expect(credential).toBe("go-key");
    });

    it("ignores unrelated auth file entries", async () => {
      const authFile = await writeAuthJson({
        openai: { key: "openai-key" },
        opencode: { key: "zen-key" },
      });

      const credential = await resolveCredential(
        opencodeGo({ defaultModel: "deepseek-v4.1-flash", authFile }),
      );

      expect(credential).toBeUndefined();
    });

    it("returns undefined for a missing auth file", async () => {
      const directory = await makeDirectory();
      const authFile = join(directory, "does-not-exist.json");

      await expect(
        resolveCredential(opencodeGo({ defaultModel: "deepseek-v4.1-flash", authFile })),
      ).resolves.toBeUndefined();
    });

    it("returns undefined for a malformed auth file", async () => {
      const authFile = await writeRawAuthFile("this is not json");

      await expect(
        resolveCredential(opencodeGo({ defaultModel: "deepseek-v4.1-flash", authFile })),
      ).resolves.toBeUndefined();
    });

    it("returns undefined for an auth file without an opencode-go key", async () => {
      const authFile = await writeAuthJson({ "opencode-go": { type: "oauth" } });

      await expect(
        resolveCredential(opencodeGo({ defaultModel: "deepseek-v4.1-flash", authFile })),
      ).resolves.toBeUndefined();
    });

    it("reads the default auth path under the isolated home directory", async () => {
      const home = await makeDirectory();
      const authDirectory = join(home, ".local", "share", "opencode");
      await mkdir(authDirectory, { recursive: true });
      await writeFile(
        join(authDirectory, "auth.json"),
        JSON.stringify({ "opencode-go": { key: "home-key" } }),
        "utf8",
      );

      await withEnv({ HOME: home, USERPROFILE: home }, async () => {
        const credential = await resolveCredential(
          opencodeGo({ defaultModel: "deepseek-v4.1-flash" }),
        );
        expect(credential).toBe("home-key");
      });
    });
  });

  describe("cloud providers", () => {
    it("prefers an explicit OpenAI key over the environment", async () => {
      process.env.OPENAI_API_KEY = "env-openai";

      await expect(
        resolveCredential(openai({ defaultModel: "gpt-test", apiKey: "explicit-openai" })),
      ).resolves.toBe("explicit-openai");
    });

    it("reads OPENAI_API_KEY only for OpenAI", async () => {
      process.env.OPENAI_API_KEY = "openai-key";
      process.env.ANTHROPIC_API_KEY = "anthropic-key";
      process.env.OPENCODE_API_KEY = "go-key";

      await expect(resolveCredential(openai({ defaultModel: "gpt-test" }))).resolves.toBe(
        "openai-key",
      );
    });

    it("returns undefined for OpenAI without OPENAI_API_KEY", async () => {
      process.env.ANTHROPIC_API_KEY = "anthropic-key";
      process.env.OPENCODE_API_KEY = "go-key";

      await expect(
        resolveCredential(openai({ defaultModel: "gpt-test" })),
      ).resolves.toBeUndefined();
    });

    it("prefers an explicit Anthropic key over the environment", async () => {
      process.env.ANTHROPIC_API_KEY = "env-anthropic";

      await expect(
        resolveCredential(anthropic({ defaultModel: "claude-test", apiKey: "explicit-anthropic" })),
      ).resolves.toBe("explicit-anthropic");
    });

    it("reads ANTHROPIC_API_KEY only for Anthropic", async () => {
      process.env.OPENAI_API_KEY = "openai-key";
      process.env.ANTHROPIC_API_KEY = "anthropic-key";
      process.env.OPENCODE_API_KEY = "go-key";

      await expect(resolveCredential(anthropic({ defaultModel: "claude-test" }))).resolves.toBe(
        "anthropic-key",
      );
    });

    it("returns undefined for Anthropic without ANTHROPIC_API_KEY", async () => {
      process.env.OPENAI_API_KEY = "openai-key";
      process.env.OPENCODE_API_KEY = "go-key";

      await expect(
        resolveCredential(anthropic({ defaultModel: "claude-test" })),
      ).resolves.toBeUndefined();
    });
  });

  describe("local providers", () => {
    it("uses an explicit compatible key", async () => {
      await expect(
        resolveCredential(
          openaiCompatible({
            defaultModel: "local-model",
            baseURL: "http://127.0.0.1:1234/v1",
            apiKey: "local-key",
          }),
        ),
      ).resolves.toBe("local-key");
    });

    it("falls back to a local placeholder that never comes from cloud env vars", async () => {
      process.env.OPENAI_API_KEY = "cloud-openai";
      process.env.ANTHROPIC_API_KEY = "cloud-anthropic";
      process.env.OPENCODE_API_KEY = "cloud-go";

      const credential = await resolveCredential(
        openaiCompatible({ defaultModel: "local-model", baseURL: "http://127.0.0.1:1234/v1" }),
      );

      expect(typeof credential).toBe("string");
      expect(credential).toBeTruthy();
      expect(credential).not.toBe("cloud-openai");
      expect(credential).not.toBe("cloud-anthropic");
      expect(credential).not.toBe("cloud-go");
    });

    it("never leaves lmstudio unconfigured", async () => {
      const credential = await resolveCredential(lmstudio({ defaultModel: "local-model" }));

      expect(typeof credential).toBe("string");
      expect(credential).toBeTruthy();
    });

    it("treats custom providers as configured", async () => {
      const config = custom({
        id: "custom-provider",
        defaultModel: "custom-model",
        transport: stubTransport(),
      });

      await expect(resolveCredential(config)).resolves.toBeUndefined();
      await expect(createRuntimeProvider(config).isConfigured()).resolves.toBe(true);
    });

    it("reports cloud provider configured status lazily from resolved credentials", async () => {
      const runtime = createRuntimeProvider(openai({ defaultModel: "gpt-test" }));

      await expect(runtime.isConfigured()).resolves.toBe(false);

      process.env.OPENAI_API_KEY = "lazy-openai-key";
      await expect(runtime.isConfigured()).resolves.toBe(true);
    });
  });

  describe("laziness", () => {
    it("reads the auth file at operation time, not at construction time", async () => {
      const authFile = await writeAuthJson({ "opencode-go": { key: "first-key" } });
      const config = opencodeGo({ defaultModel: "deepseek-v4.1-flash", authFile });

      await writeFile(authFile, JSON.stringify({ "opencode-go": { key: "second-key" } }), "utf8");

      await expect(resolveCredential(config)).resolves.toBe("second-key");
    });

    it("constructs configurations without reading credential environment variables", () => {
      const transport = stubTransport();

      const reads = countCredentialEnvReads(() => {
        opencodeGo({ defaultModel: "deepseek-v4.1-flash" });
        openai({ defaultModel: "gpt-test" });
        anthropic({ defaultModel: "claude-test" });
        openaiCompatible({ defaultModel: "local-model", baseURL: "http://127.0.0.1:1234/v1" });
        lmstudio({ defaultModel: "local-model" });
        custom({ id: "custom-provider", defaultModel: "custom-model", transport });
      });

      expect(reads).toBe(0);
    });
  });
});
