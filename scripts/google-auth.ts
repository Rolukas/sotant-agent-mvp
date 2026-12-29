// Signs in to Google once and saves the refresh token in .env.
// Usage: npm run google:auth -- agent-account@gmail.com
import { randomBytes } from "node:crypto";
import { once } from "node:events";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { parseArgs } from "node:util";
import { CodeChallengeMethod } from "google-auth-library";
import { google } from "googleapis";
import { createGoogleAuth, GOOGLE_SCOPES } from "../src/integrations/google.ts";
import { saveEnvValue } from "./env-file.ts";

const TIMEOUT_MS = 5 * 60_000;

function fail(message: string): never {
  console.error(`\n${message}`);
  process.exit(1);
}

const expected = parseArgs({ allowPositionals: true }).positionals[0]?.toLowerCase();
if (!expected) fail("Say which account to use: npm run google:auth -- agent-account@gmail.com");

const clientId = process.env.GOOGLE_CLIENT_ID;
const clientSecret = process.env.GOOGLE_CLIENT_SECRET;
if (!clientId || !clientSecret) fail("GOOGLE_CLIENT_ID and GOOGLE_CLIENT_SECRET must be set in .env");

const server = createServer().listen(0, "127.0.0.1");
await once(server, "listening");
const { port } = server.address() as AddressInfo;

const auth = createGoogleAuth({ clientId, clientSecret, redirectUri: `http://127.0.0.1:${port}` });
const { codeVerifier, codeChallenge } = await auth.generateCodeVerifierAsync();
const state = randomBytes(32).toString("hex");

const url = auth.generateAuthUrl({
  access_type: "offline",
  prompt: "consent", // without this, Google may not return a refresh token
  scope: GOOGLE_SCOPES,
  login_hint: expected,
  state,
  code_challenge: codeChallenge!,
  code_challenge_method: CodeChallengeMethod.S256,
});

const code = new Promise<string>((resolve, reject) => {
  const timer = setTimeout(() => reject(new Error("Timed out after 5 minutes.")), TIMEOUT_MS);
  server.on("request", (req, res) => {
    const params = new URL(req.url ?? "/", "http://127.0.0.1").searchParams;
    // Ignore anything that is not the answer to this sign-in, such as /favicon.ico.
    if (params.get("state") !== state) return void res.writeHead(404).end();
    clearTimeout(timer);
    const received = params.get("code");
    res.writeHead(200, { "content-type": "text/plain; charset=utf-8", connection: "close" });
    res.end("Done. Go back to the terminal to see the result; you can close this tab.");
    if (received) resolve(received);
    else reject(new Error(`Google did not grant access: ${params.get("error") ?? "no code received"}`));
  });
});

console.log(`Open this link and sign in as ${expected}:\n\n${url}\n`);

try {
  const { tokens } = await auth.getToken({ code: await code, codeVerifier });
  const granted = tokens.scope?.split(" ") ?? [];
  if (!GOOGLE_SCOPES.every((scope) => granted.includes(scope))) {
    throw new Error("Some permissions were not granted. Run it again and tick both Gmail and Drive.");
  }
  if (!tokens.refresh_token) throw new Error("Google did not return a refresh token. Run it again.");
  auth.setCredentials(tokens);

  // One real call to each API: proves that both are enabled and which account signed in.
  const profile = await google.gmail({ version: "v1", auth }).users.getProfile({ userId: "me" });
  const account = profile.data.emailAddress?.toLowerCase();
  if (account !== expected) {
    throw new Error(`You signed in as ${account}, not ${expected}. Nothing was saved.`);
  }
  await google.drive({ version: "v3", auth }).about.get({ fields: "user(emailAddress)" });

  await saveEnvValue(".env", "GOOGLE_REFRESH_TOKEN", tokens.refresh_token);
  console.log(`Connected as ${account}. Gmail and Drive both work; the token is saved in .env.`);
} catch (error) {
  // Print only the message: the full error can include tokens.
  fail(error instanceof Error ? error.message : "Sign-in failed.");
}
server.close();
