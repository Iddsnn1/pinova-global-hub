-- PiNova Global Hub: durable PSTP security event storage.
-- Apply to the isolated Neon Preview branch first; do not run on Production without explicit approval.
CREATE TABLE IF NOT EXISTS public.security_events (
  id text PRIMARY KEY,
  event_type text NOT NULL CHECK (event_type IN (
    'suspicious_login','large_transaction','failed_verification','rate_limit_hit',
    'client_sdk_anomaly','tamper_detected','unauthorized_access_attempt',
    'idempotency_collision','auth_failure','security_audit'
  )),
  severity text NOT NULL CHECK (severity IN ('low','medium','high','critical','info')),
  username text, actor_id text, correlation_id text, resource_type text, resource_id text,
  ip text NOT NULL, device text NOT NULL, location text, details text NOT NULL,
  metadata jsonb, resolved boolean NOT NULL DEFAULT false,
  created_at timestamptz NOT NULL DEFAULT now(), updated_at timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS security_events_created_at_idx
  ON public.security_events (created_at DESC, id DESC);
CREATE INDEX IF NOT EXISTS security_events_type_severity_idx
  ON public.security_events (event_type, severity, created_at DESC);
CREATE INDEX IF NOT EXISTS security_events_actor_idx
  ON public.security_events (actor_id, created_at DESC) WHERE actor_id IS NOT NULL;
