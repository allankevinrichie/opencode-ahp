import { randomUUID } from "node:crypto";
import { constants, type Stats } from "node:fs";
import { access, link, lstat, mkdir, open, realpath, rename, rmdir, stat, unlink } from "node:fs/promises";
import { basename, dirname, isAbsolute, join, relative, sep } from "node:path";

export interface ResourceWriteRequest {
  data: Buffer;
  createOnly: boolean;
  mode: "truncate" | "append" | "insert";
  position: number;
  ifMatch?: string;
}

export function resourceEtag(size: number, mtime: number): string {
  return `W/"${size}-${mtime}"`;
}

function fsError(code: string, message: string): NodeJS.ErrnoException {
  return Object.assign(new Error(message), { code });
}

function isMissing(error: unknown): boolean {
  return (error as NodeJS.ErrnoException | null)?.code === "ENOENT";
}

async function targetStat(path: string): Promise<Stats | undefined> {
  try {
    return await lstat(path);
  } catch (error) {
    if (!isMissing(error)) throw error;
    return undefined;
  }
}

function sameIdentity(left: Stats, right: Stats): boolean {
  return left.dev === right.dev && left.ino === right.ino;
}

function sameVersion(left: Stats | undefined, right: Stats | undefined): boolean {
  if (left === undefined || right === undefined) return left === right;
  return sameIdentity(left, right) && left.size === right.size && left.mode === right.mode &&
    left.mtimeMs === right.mtimeMs && left.ctimeMs === right.ctimeMs;
}

function checkFilename(name: string): void {
  if (!name || name === "." || name === ".." || name.includes("\0")) {
    throw fsError("EINVAL", "resource requires a file or directory name");
  }
  // A Win32 stream, device, or normalized alias is not an ordinary file entry.
  if (process.platform === "win32" && (
    /[:<>"|?*]/.test(name) || /[ .]$/.test(name) ||
    /^(?:CON|PRN|AUX|NUL|CONIN\$|CONOUT\$|COM[0-9¹²³]|LPT[0-9¹²³])(?:[ .]|$)/i.test(name)
  )) {
    throw fsError("EINVAL", "resource requires an ordinary Windows path component");
  }
}

async function readCurrentBytes(path: string, expected: Stats): Promise<Buffer> {
  const flags = constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0) | (constants.O_NONBLOCK ?? 0);
  const handle = await open(path, flags);
  try {
    if (!sameVersion(expected, await handle.stat())) {
      throw fsError("ECONFLICT", "file changed before it could be read");
    }
    return await handle.readFile();
  } finally {
    await handle.close();
  }
}

async function replacementBytes(path: string, current: Stats | undefined, request: ResourceWriteRequest): Promise<Buffer> {
  if (current === undefined || (request.mode === "truncate" && request.position === 0)) return request.data;
  return spliceResourceBytes(await readCurrentBytes(path, current), request);
}

/** Applies offsets to raw bytes and clamps them to the available file length. */
export function spliceResourceBytes(existing: Buffer, request: Pick<ResourceWriteRequest, "data" | "mode" | "position">): Buffer {
  const offset = request.mode === "append"
    ? Math.max(0, existing.length - request.position)
    : Math.min(request.position, existing.length);
  const prefix = existing.subarray(0, offset);
  return request.mode === "truncate"
    ? Buffer.concat([prefix, request.data])
    : Buffer.concat([prefix, request.data, existing.subarray(offset)]);
}

interface ResourceTarget {
  requestedParent: string;
  parent: string;
  parentState: Stats;
  path: string;
}

type AuthorizeCanonicalPath = (path: string) => Promise<boolean>;

async function resourceTarget(absolutePath: string, authorize: AuthorizeCanonicalPath): Promise<ResourceTarget> {
  const name = basename(absolutePath);
  checkFilename(name);
  const requestedParent = dirname(absolutePath);
  const parent = await realpath(requestedParent);
  const path = join(parent, name);
  if (!(await authorize(path))) throw fsError("EACCES", "path is not permitted by host policy");
  const parentState = await stat(parent);
  if (!parentState.isDirectory()) throw fsError("ENOTDIR", "target parent is not a directory");
  return { requestedParent, parent, parentState, path };
}

async function checkParent({ requestedParent, parent, parentState }: ResourceTarget): Promise<void> {
  if (await realpath(requestedParent) !== parent || !sameIdentity(parentState, await stat(parent))) {
    throw fsError("ECONFLICT", "target parent changed");
  }
}

async function reserveTarget(path: string, directory: boolean): Promise<Stats> {
  if (directory) {
    await mkdir(path, { mode: 0o700 });
    return lstat(path);
  }
  const file = await open(path, "wx", 0o600);
  try {
    return await file.stat();
  } finally {
    await file.close();
  }
}

async function releaseTarget(target: ResourceTarget, reservation: Stats): Promise<void> {
  await checkParent(target);
  const { path } = target;
  if (!sameVersion(reservation, await targetStat(path))) return;
  if (reservation.isDirectory()) await rmdir(path);
  else await unlink(path);
}

function movableType(entry: Stats): boolean {
  return entry.isFile() || entry.isDirectory();
}

/** Serializes mutations because a directory move can affect any pending file write below it. */
export function createResourceMutations() {
  let pending = Promise.resolve();

  async function mutate(action: () => Promise<void>): Promise<void> {
    const previous = pending;
    let release!: () => void;
    pending = new Promise<void>((resolve) => { release = resolve; });
    try {
      await previous;
      await action();
    } finally {
      release();
    }
  }

  function writeResource(
    absolutePath: string,
    request: ResourceWriteRequest,
    authorizeCanonicalPath: AuthorizeCanonicalPath,
  ): Promise<void> {
    return mutate(async () => {
      const resolved = await resourceTarget(absolutePath, authorizeCanonicalPath);
      const { path: target, parent } = resolved;
      await checkParent(resolved);
      const current = await targetStat(target);
      if (request.ifMatch !== undefined && (current === undefined || request.ifMatch !== resourceEtag(current.size, current.mtimeMs))) {
        throw fsError("ECONFLICT", "file version does not match ifMatch");
      }
      if (request.createOnly && current !== undefined) throw fsError("EEXIST", "target already exists");
      if (current !== undefined) {
        if (!current.isFile()) throw fsError("EACCES", "only regular files may be overwritten");
        await access(target, constants.W_OK);
      }

      const data = await replacementBytes(target, current, request);
      const temporary = join(parent, `.opencode-ahp-${randomUUID()}.tmp`);
      const staged = await open(temporary, "wx", current === undefined ? 0o666 : 0o600);
      try {
        try {
          await staged.writeFile(data);
          if (current !== undefined) await staged.chmod(current.mode & 0o777);
          await staged.sync();
        } finally {
          await staged.close();
        }

        await checkParent(resolved);
        // A hard link publishes a complete new file without replacing an entry that appeared concurrently.
        if (current === undefined) {
          await link(temporary, target);
        } else {
          if (!sameVersion(current, await targetStat(target))) throw fsError("ECONFLICT", "target file changed");
          await rename(temporary, target);
        }
      } finally {
        await unlink(temporary).catch(() => {});
      }
    });
  }

  function moveResource(
    source: string,
    destination: string,
    failIfExists: boolean,
    authorizeCanonicalPath: AuthorizeCanonicalPath,
  ): Promise<void> {
    return mutate(async () => {
      const from = await resourceTarget(source, authorizeCanonicalPath);
      const to = await resourceTarget(destination, authorizeCanonicalPath);
      const sourceState = await lstat(from.path);
      if (!movableType(sourceState)) throw fsError("EACCES", "only regular files and directories may be moved");

      if (from.path === to.path) return;
      const subpath = relative(from.path, to.path);
      if (sourceState.isDirectory() && subpath && !isAbsolute(subpath) && subpath !== ".." && !subpath.startsWith(`..${sep}`)) {
        throw fsError("EINVAL", "a directory cannot be moved inside itself");
      }
      if (sourceState.dev !== to.parentState.dev) throw fsError("EXDEV", "a move must stay on the same filesystem");

      const destinationState = await targetStat(to.path);
      const caseOnly = process.platform === "win32" && from.path.toLowerCase() === to.path.toLowerCase() &&
        destinationState !== undefined && sameIdentity(sourceState, destinationState);
      if (destinationState !== undefined && !caseOnly) {
        if (failIfExists || sameIdentity(sourceState, destinationState)) throw fsError("EEXIST", "destination already exists");
        if (!movableType(destinationState)) throw fsError("EACCES", "only regular files and directories may be replaced");
        if (sourceState.isDirectory() !== destinationState.isDirectory() ||
          (sourceState.isDirectory() && process.platform === "win32")) {
          throw fsError("EEXIST", "destination already exists");
        }
      }
      await checkParent(from);
      await checkParent(to);

      // Reserve a missing destination exclusively before rename. Windows
      // can replace a file with a directory, but cannot replace a directory.
      const reservation = destinationState === undefined
        ? await reserveTarget(to.path, sourceState.isDirectory() && process.platform !== "win32")
        : undefined;
      let moved = false;
      try {
        await checkParent(from);
        await checkParent(to);
        if (!sameVersion(sourceState, await targetStat(from.path)) ||
          !sameVersion(reservation ?? destinationState, await targetStat(to.path))) {
          throw fsError("ECONFLICT", "source or destination changed");
        }
        try {
          await rename(from.path, to.path);
        } catch (error) {
          if ((error as NodeJS.ErrnoException | null)?.code === "ENOTEMPTY") {
            throw fsError("EEXIST", "destination directory is not empty");
          }
          throw error;
        }
        moved = true;
      } finally {
        if (!moved && reservation !== undefined) await releaseTarget(to, reservation).catch(() => {});
      }
    });
  }

  return { writeResource, moveResource };
}
