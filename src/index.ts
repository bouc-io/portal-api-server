// Initialize OpenTelemetry FIRST so auto-instrumentation can patch http/express
// before they are imported below. No-op unless OTEL is configured (see lib/tracing.ts).
import "./lib/tracing";
import "dotenv/config";
import app from "./app";
import { createComponentLogger } from "./lib/logger";
import { assertVerificationConfigured } from "./lib/tokenVerifier";

const log = createComponentLogger("server");
const port = process.env.PORT || 3001;

// Fail fast rather than starting a server that cannot verify a token. The only
// alternatives for an unconfigured verifier are rejecting every request or
// trusting every request, and the second one is the hole this closes.
try {
  assertVerificationConfigured();
} catch (err) {
  log.error(
    { err: (err as Error).message },
    "Refusing to start: token verification is not configured",
  );
  process.exit(1);
}

const server = app.listen(port, () => {
  log.info({ port }, "Portal API server running");
});

const shutdown = async (signal: string) => {
  log.info({ signal }, "Shutting down gracefully...");

  server.close(async () => {
    log.info("HTTP server closed");
    process.exit(0);
  });

  setTimeout(() => {
    log.error("Forced shutdown after timeout");
    process.exit(1);
  }, 10000);
};

process.on("SIGTERM", () => shutdown("SIGTERM"));
process.on("SIGINT", () => shutdown("SIGINT"));
