import { chmod, readFile, writeFile } from "node:fs/promises";

/** Sets one variable, leaving every other line as it is. */
export function setEnvValue(content: string, name: string, value: string): string {
  const line = `${name}=${value}`;
  const pattern = new RegExp(`^${name}=.*$`, "m");
  // A function avoids special treatment of "$" in the value.
  if (pattern.test(content)) return content.replace(pattern, () => line);
  return content + (content === "" || content.endsWith("\n") ? "" : "\n") + line + "\n";
}

export async function saveEnvValue(path: string, name: string, value: string): Promise<void> {
  const content = await readFile(path, "utf8").catch((error: NodeJS.ErrnoException) => {
    if (error.code === "ENOENT") return "";
    throw error;
  });
  await writeFile(path, setEnvValue(content, name, value), { mode: 0o600 });
  await chmod(path, 0o600); // only this user can read the secrets
}
