# Product usage data and diagnostics

TeamLead ships with product analytics and relay tracing off. It includes no analytics endpoint or key.
Your agents and model providers have their own data policies.

## Agent feedback

TeamLead has no hosted feedback service. Review local reports on your machine before sharing details in
[a repository issue](https://github.com/ronnymraz/t3code_teamlead/issues).

## Export diagnostics to your own OpenTelemetry receiver

Open **Settings → Maintenance → Diagnostics** (per environment) and enter OTLP HTTP endpoints (e.g. `http://localhost:4318/v1/traces`), save, and restart the server. Use **Test** to verify connectivity.

`TEAMLEAD_APP_OTLP_*_URL` and standard `OTEL_EXPORTER_OTLP_*` env vars override saved settings (use `TEAMLEAD_APP_OTLP_HEADERS` / `TEAMLEAD_APP_OTLP_PROTOCOL=http/protobuf` or the standard `OTEL_EXPORTER_OTLP_*` equivalents for auth and protobuf). Saved endpoints are sent without headers (neither `TEAMLEAD_APP_OTLP_HEADERS` nor `OTEL_EXPORTER_OTLP_*HEADERS`). For a collector that needs auth headers, set its endpoint with `TEAMLEAD_APP_OTLP_*_URL` plus `TEAMLEAD_APP_OTLP_HEADERS`, or with `OTEL_EXPORTER_OTLP_ENDPOINT` / `OTEL_EXPORTER_OTLP_<SIGNAL>_ENDPOINT` plus the matching `OTEL_EXPORTER_OTLP_[<SIGNAL>_]HEADERS`.
