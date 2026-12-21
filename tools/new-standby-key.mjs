// Run interactively on the project owner's trusted machine only.
// Nothing is sent over the network or saved to disk by this script.
import { generateKeyPairSync, randomUUID } from "node:crypto";
import { createInterface } from "node:readline/promises";
import { spawnSync } from "node:child_process";

if (process.platform !== "win32" || !process.stdin.isTTY || !process.stdout.isTTY)
  throw Error("Run from an interactive Windows terminal.");
const terminal = createInterface({ input: process.stdin, output: process.stdout });
const clipboard = (command, value) => {
  const result = spawnSync("powershell.exe", ["-NoProfile", "-NonInteractive", "-Command", command],
    { input: value, windowsHide: true });
  if (result.status !== 0) throw Error("Clipboard operation failed");
};
await terminal.question("Use a private device with clipboard history and sync OFF. Press Enter to copy a new private JWK. ");
const { privateKey } = generateKeyPairSync("ec", { namedCurve: "prime256v1" });
const jwk = JSON.stringify({ ...privateKey.export({ format: "jwk" }), alg: "ES256", use: "sig", kid: randomUUID() });
const copy = () => clipboard("Set-Clipboard -Value ([Console]::In.ReadToEnd())", jwk);
try {
  copy();
  await terminal.question("Paste into the Supabase ES256 standby import. Do NOT rotate. Press Enter to copy the SAME key for Edge Function Secrets. ");
  copy();
  await terminal.question("Paste as CHATWAVE_SIGNING_JWK in Edge Function Secrets and save. Press Enter to clear the private clipboard value. ");
} finally {
  clipboard("if ((Get-Clipboard -Raw).Trim() -ceq [Console]::In.ReadToEnd()) { Set-Clipboard -Value '' }", jwk);
  terminal.close();
}
