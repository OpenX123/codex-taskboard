import { randomUUID } from "node:crypto";
import { chmod, mkdir, open, rename, stat, unlink } from "node:fs/promises";
import path from "node:path";

import { createOwnerOnlyRuntimeDescriptor } from "../shared/runtime-domain.mjs";

export async function writeOwnerOnlyRuntimeDescriptor(filename, input) {
  const descriptor = createOwnerOnlyRuntimeDescriptor(input);
  const directory = path.dirname(filename);
  await mkdir(directory, { recursive: true, mode: 0o700 });
  const temporaryPath = path.join(
    directory,
    `.${path.basename(filename)}.${process.pid}.${randomUUID()}.tmp`,
  );
  let handle;
  try {
    handle = await open(temporaryPath, "wx", 0o600);
    await handle.writeFile(`${JSON.stringify(descriptor)}\n`, "utf8");
    await handle.sync();
    await handle.close();
    handle = undefined;
    await chmod(temporaryPath, 0o600);
    await rename(temporaryPath, filename);
    await chmod(filename, 0o600);
    return descriptor;
  } catch (error) {
    await handle?.close().catch(() => {});
    await unlink(temporaryPath).catch(() => {});
    throw error;
  }
}

export async function removeOwnerOnlyRuntimeDescriptorIfCurrent(filename, expected) {
  let handle;
  try {
    handle = await open(filename, "r");
    const openedStat = await handle.stat({ bigint: true });
    if (!openedStat.isFile()) return false;
    const content = await handle.readFile("utf8");
    let descriptor;
    try {
      descriptor = JSON.parse(content);
    } catch {
      return false;
    }
    if (
      descriptor?.schemaVersion !== 2
      || descriptor.pid !== expected.pid
      || descriptor.token !== expected.token
    ) {
      return false;
    }
    const currentStat = await stat(filename, { bigint: true });
    if (
      currentStat.dev !== openedStat.dev
      || currentStat.ino !== openedStat.ino
      || currentStat.size !== openedStat.size
      || currentStat.mtimeNs !== openedStat.mtimeNs
    ) {
      return false;
    }
    await unlink(filename);
    return true;
  } catch (error) {
    if (error?.code === "ENOENT") return false;
    throw error;
  } finally {
    await handle?.close().catch(() => {});
  }
}
