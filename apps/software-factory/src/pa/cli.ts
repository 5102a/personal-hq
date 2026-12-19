import { createPaClient, readPaInput } from "./client.js";

export async function runPaCli() {
  const env = process.env;
  try {
    const client = createPaClient({
      url: env.SF_PA_URL ?? "",
      token: env.SF_PA_TOKEN ?? "",
      scope: {
        factoryId: env.SF_PA_FACTORY ?? "",
        projectId: env.SF_PA_PROJECT ?? "",
        callerId: env.SF_PA_CALLER ?? "",
      },
    });
    if (process.stdin.isTTY) throw Error("Expected piped PA request");
    const timeout = setTimeout(() => process.stdin.destroy(Error("PA input timeout")), 30000);
    const body = await readPaInput(process.stdin).finally(() => clearTimeout(timeout));
    const result = await client.request(body);
    process.stdout.write(JSON.stringify(result) + "\n");
    if (result.kind === "PAError") process.exitCode = 1;
  } catch {
    // Never print bearer credentials, URLs, raw input or transport diagnostics.
    process.stderr.write("PA request failed. Check configuration and reconcile any write before retrying.\n");
    process.exitCode = 1;
  }
}
