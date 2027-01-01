import { env } from "cloudflare:workers";

const bindings = env as unknown as {
  HYPERDRIVE?: { connectionString?: string };
};

const runtime = globalThis as typeof globalThis & {
  __hikariCore1HyperdriveConnectionString?: string;
};

runtime.__hikariCore1HyperdriveConnectionString =
  bindings.HYPERDRIVE?.connectionString;