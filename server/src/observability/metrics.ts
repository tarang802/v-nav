import type { RequestHandler } from 'express';
import { Counter, Gauge, Histogram, Registry, collectDefaultMetrics } from 'prom-client';

/**
 * Prometheus metrics. One registry per process (per container instance), so
 * tests and multiple app instances in one process never share counters.
 * Series names follow docs/DEPLOYMENT.md §5.
 */
export function createMetrics() {
  const registry = new Registry();
  collectDefaultMetrics({ register: registry }); // CPU, memory, event-loop lag, GC

  const httpDuration = new Histogram({
    name: 'http_request_duration_seconds',
    help: 'HTTP request duration by route and status',
    labelNames: ['method', 'route', 'status'] as const,
    buckets: [0.005, 0.01, 0.025, 0.05, 0.1, 0.2, 0.3, 0.5, 1, 2, 5],
    registers: [registry],
  });
  const socketClients = new Gauge({
    name: 'socketio_connected_clients',
    help: 'Socket.IO clients connected to this instance',
    registers: [registry],
  });
  const locationUpdates = new Counter({
    name: 'location_updates_total',
    help: 'location:update events by outcome (accepted or the rejection code)',
    labelNames: ['result'] as const,
    registers: [registry],
  });
  const locationFanout = new Histogram({
    name: 'location_fanout_recipients',
    help: 'Friends an accepted location update was sent to',
    buckets: [0, 1, 5, 10, 25, 50, 100, 250, 500, 1000],
    registers: [registry],
  });

  /** Times every request. Routes are labelled by their pattern (`/events/:id`), never the raw URL. */
  const httpMiddleware: RequestHandler = (req, res, next) => {
    const end = httpDuration.startTimer();
    res.on('finish', () => {
      const route = req.route?.path ? `${req.baseUrl}${req.route.path}` : 'unmatched';
      end({ method: req.method, route, status: String(res.statusCode) });
    });
    next();
  };

  return { registry, httpMiddleware, socketClients, locationUpdates, locationFanout };
}

export type Metrics = ReturnType<typeof createMetrics>;

/**
 * GET /metrics. With METRICS_TOKEN set it requires `Authorization: Bearer <token>`;
 * without one it answers only requests from this machine. Either way it should
 * not be routed through the public load balancer.
 */
export function metricsEndpoint(metrics: Metrics, token: string | undefined): RequestHandler {
  return async (req, res) => {
    const remote = req.socket.remoteAddress ?? '';
    const local = remote === '127.0.0.1' || remote === '::1' || remote === '::ffff:127.0.0.1';
    const allowed = token ? req.get('authorization') === `Bearer ${token}` : local;
    if (!allowed) {
      res.status(404).end(); // do not advertise the endpoint
      return;
    }
    res.setHeader('Content-Type', metrics.registry.contentType);
    res.setHeader('Cache-Control', 'no-store');
    res.end(await metrics.registry.metrics());
  };
}
