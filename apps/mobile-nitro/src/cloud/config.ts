import config from "../../app.json";

export const CLERK_PUBLISHABLE_KEY = config.s2Connect.clerkPublishableKey.trim();
export const CLERK_RELAY_JWT_TEMPLATE = config.s2Connect.jwtTemplate.trim();
export const RELAY_URL = config.s2Connect.relayUrl.trim();
