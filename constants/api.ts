export const API_BASE_URL = 'https://www.floatplane.com';
export const OIDC_CLIENT_ID = 'hydravion';
export const OIDC_SCOPE = 'openid offline_access';
export const OIDC_DEVICE_AUTH_ENDPOINT = 'https://auth.floatplane.com/realms/floatplane/protocol/openid-connect/auth/device';
/** Floatplane's device sign-in page (the OIDC device flow's `verification_uri`; floatplane.com/link redirects here). */
export const OIDC_DEVICE_VERIFICATION_URL = 'https://auth.floatplane.com/realms/floatplane/device';
export const OIDC_TOKEN_ENDPOINT = 'https://auth.floatplane.com/realms/floatplane/protocol/openid-connect/token';
