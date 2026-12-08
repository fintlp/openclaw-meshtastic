export const MESHTASTIC_TRANSPORTS = ["http", "tcp", "serial"] as const;

export type MeshtasticTransport = (typeof MESHTASTIC_TRANSPORTS)[number];

/**
 * The firmware web server (ESP32 builds with WiFi) serves the HTTP API on
 * port 80 and HTTPS on 443 with a self-signed certificate
 * (meshtastic/firmware src/mesh/http/WebServer.cpp, initWebServer).
 * Linux meshtasticd uses 9443 (HTTPS) and an optional plain HTTP port.
 */
export const DEFAULT_HTTP_PORT = 80;
export const DEFAULT_HTTPS_PORT = 443;
export const DEFAULT_TCP_PORT = 4403;
export const DEFAULT_SERIAL_BAUD = 115_200;

export function normalizeMeshtasticTransport(raw?: string): MeshtasticTransport {
  const value = raw?.trim().toLowerCase();
  if (value === "http" || value === "tcp" || value === "serial") {
    return value;
  }
  return "tcp";
}

export function defaultPortForTransport(transport: MeshtasticTransport, tls = false): number {
  if (transport === "tcp") return DEFAULT_TCP_PORT;
  return tls ? DEFAULT_HTTPS_PORT : DEFAULT_HTTP_PORT;
}

export function formatMeshtasticEndpoint(params: {
  transport: MeshtasticTransport;
  host: string;
  port: number;
  tls: boolean;
  serialPath?: string;
}): string {
  if (params.transport === "serial") {
    return params.serialPath ?? "";
  }
  if (params.transport === "tcp") {
    return `${params.host}:${params.port}`;
  }
  return `${params.tls ? "https" : "http"}://${params.host}:${params.port}`;
}
