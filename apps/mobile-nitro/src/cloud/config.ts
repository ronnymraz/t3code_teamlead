// Supply all three public values together for a self-hosted relay.
export const CLERK_PUBLISHABLE_KEY = "";
export const CLERK_RELAY_JWT_TEMPLATE = "";
export const RELAY_URL = "";
export const cloudConfigured = Boolean(
  RELAY_URL && CLERK_PUBLISHABLE_KEY && CLERK_RELAY_JWT_TEMPLATE,
);
