import { google } from "googleapis";

// Full Drive access is needed to find files that people upload by hand (SPEC.md, section 15).
export const GOOGLE_SCOPES = [
  "https://www.googleapis.com/auth/gmail.modify",
  "https://www.googleapis.com/auth/drive",
];

export interface GoogleClientConfig {
  clientId: string;
  clientSecret: string;
  redirectUri?: string;
  refreshToken?: string;
}

export function createGoogleAuth({ refreshToken, ...options }: GoogleClientConfig) {
  const auth = new google.auth.OAuth2(options);
  if (refreshToken) auth.setCredentials({ refresh_token: refreshToken });
  return auth;
}

export type GoogleAuth = ReturnType<typeof createGoogleAuth>;
