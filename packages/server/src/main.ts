import { mkdir } from "node:fs/promises";
import { join } from "node:path";
import { envSchema } from "@whiteboard/shared";
import { restoreBackup } from "./assets";
import { startServer } from "./server";

if (process.argv[2] === "restore") {
  const [, , , source, destination] = process.argv;
  if (!source || !destination)
    throw new Error("Usage: bun src/main.ts restore SOURCE NEW_DATA_DIR");
  await restoreBackup(source, destination);
} else {
  const env = envSchema.parse(process.env);
  const server = startServer();
  console.log(`Listening on ${server.url}`);
  let backup: Promise<void> | undefined;
  let stopping = false;

  process.on("SIGUSR2", () => {
    if (backup || stopping) return;
    const parent = join(env.DATA_DIR, "backups");
    const destination = join(parent, `backup-${Date.now()}`);
    backup = mkdir(parent, { recursive: true })
      .then(() => server.assets.backup(destination))
      .then(() => console.log(`Backup saved in ${destination}`))
      .catch(console.error)
      .finally(() => {
        backup = undefined;
      });
  });
  const stop = async () => {
    if (stopping) return;
    stopping = true;
    await backup;
    await server.stop();
  };
  process.on("SIGINT", stop);
  process.on("SIGTERM", stop);
}
