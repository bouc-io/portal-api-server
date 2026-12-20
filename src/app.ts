import express from "express";
import helmet from "helmet";
import swaggerUi from "swagger-ui-express";
import { openApiSpec } from "./lib/swagger";
import { register as metricsRegister } from "./lib/promMetrics";
import portalRoutes from "./routes/portalRoutes";
import { requestLogger } from "./middleware/requestLogger";
import { errorHandler, notFoundHandler } from "./middleware/errorHandler";
import { authenticate } from "./lib/auth";

const app = express();

app.use(helmet());
// No cors(): browsers reach this API only through api.<domain>, where the Istio
// VirtualService's corsPolicy answers CORS with an exact-origin allowlist. The
// package's default here was `Access-Control-Allow-Origin: *`.
app.use(express.json());

// Swagger UI needs inline script and styles that the default helmet CSP blocks, which
// renders a blank page (measured on apidocs-api-server). Relax the policy on the docs
// path only; every other response keeps the default set above.
const docsCsp = helmet.contentSecurityPolicy({
  directives: {
    ...helmet.contentSecurityPolicy.getDefaultDirectives(),
    "script-src": ["'self'", "'unsafe-inline'"],
    "style-src": ["'self'", "'unsafe-inline'", "https:"],
    "img-src": ["'self'", "data:", "https:"],
  },
});

// Interactive API docs. Served in every environment: exposure is gated at the edge
// (Istio + oauth2-proxy), not by NODE_ENV, and neither path is routed externally.
// /openapi.json is read in-mesh by apidocs-api-server, which aggregates every
// service's spec at api.<domain>/v1/api-docs.
app.use("/api-docs", docsCsp, swaggerUi.serve, swaggerUi.setup(openApiSpec));
app.get("/openapi.json", (_req, res) => res.json(openApiSpec));

// Prometheus metrics (scraped via the chart's prometheus.io/scrape annotation). Mounted
// before the request logger so every scrape doesn't produce a log line.
app.get("/metrics", async (_req, res) => {
  res.set("Content-Type", metricsRegister.contentType);
  res.end(await metricsRegister.metrics());
});

// Request / response logging (debug: full payload, info: canonical summary line)
app.use(requestLogger);

// Verify the bearer token once, here, and attach the verified context to the
// request. Mounted after /metrics, /openapi.json and /api-docs so those stay
// reachable without a token, and before the portal router so no route can read
// identity that was not verified. A request with no token still passes through
// (the route's own guard answers 401, which is what keeps /v1/portal/health
// reachable); a token that does not verify is rejected here with 401.
app.use(authenticate);

// All portal routes are namespaced under /v1/portal
app.use("/v1/portal", portalRoutes);

// 404 + global error handler (must be last)
app.use(notFoundHandler);
app.use(errorHandler);

export default app;
