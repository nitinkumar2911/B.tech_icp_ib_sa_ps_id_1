import "dotenv/config";
import { App } from "octokit";
import { readFileSync, writeFileSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";

function saveToken(filePath, token) {
  const contents = readFileSync(filePath, "utf8");
  const tokenSetting = /^GITHUB_APP_TOKEN=[^\r\n]*/m;
  const updated = tokenSetting.test(contents)
    ? contents.replace(tokenSetting, `GITHUB_APP_TOKEN=${token}`)
    : `${contents}${contents.endsWith("\n") ? "" : "\n"}GITHUB_APP_TOKEN=${token}\n`;

  writeFileSync(filePath, updated, "utf8");
}

const appId = process.env.GITHUB_APP_ID;
const installationId = Number(process.env.GITHUB_INSTALLATION_ID);
const privateKeyPath = process.env.GITHUB_PRIVATE_KEY_PATH;

if (
  !appId ||
  appId === "YOUR_APP_ID" ||
  !Number.isSafeInteger(installationId) ||
  installationId <= 0 ||
  !privateKeyPath
) {
  throw new Error(
    "Set a real GITHUB_APP_ID, GITHUB_INSTALLATION_ID, and GITHUB_PRIVATE_KEY_PATH in .env."
  );
}

const privateKey = readFileSync(privateKeyPath, "utf8");
const app = new App({ appId, privateKey });

const { data } = await app.octokit.request(
  "POST /app/installations/{installation_id}/access_tokens",
  { installation_id: installationId }
);

const projectDirectory = dirname(fileURLToPath(import.meta.url));
saveToken(resolve(projectDirectory, ".env"), data.token);
saveToken(resolve(projectDirectory, "..", "server", ".env"), data.token);

console.log("Installation token saved to github-app-token/.env and server/.env.");
console.log("\nExpires at:", data.expires_at);
