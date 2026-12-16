#!/usr/bin/env node
import { createRemoteApp } from "./remote/http.js";
import { parseRemoteConfig } from "./remote/config.js";
import { makeLogger, makeRedactor } from "./remote/redact.js";

let config;
try {
  config = parseRemoteConfig(process.env);
} catch (err) {
  console.error(err instanceof Error ? err.message : "waffle-mcp-http: invalid configuration");
  process.exit(1);
}

const log = makeLogger(makeRedactor([config.serviceToken]));
const app = createRemoteApp({ config, logger: log });

app.server.listen(config.port, config.host, () => {
  log.info("waffle-mcp-http listening", { port: config.port, host: config.host, apiBase: config.apiBase, publicBase: config.publicBase, resource: config.resource });
});

let stopping = false;
function shutdown(signal: string): void {
  if (stopping) return;
  stopping = true;
  log.info("shutting down", { signal });
  const force = setTimeout(() => process.exit(1), 10_000);
  force.unref();
  app.close().then(
    () => process.exit(0),
    () => process.exit(1),
  );
}
process.on("SIGTERM", () => shutdown("SIGTERM"));
process.on("SIGINT", () => shutdown("SIGINT"));
