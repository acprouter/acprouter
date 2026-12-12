import { createHash, randomUUID } from "node:crypto";
import { constants, existsSync } from "node:fs";
import type { FileHandle } from "node:fs/promises";
import { mkdir, open, opendir, realpath, rmdir, unlink } from "node:fs/promises";
import path from "node:path";
import {
  type BeginChannelFilesInput,
  BeginChannelFilesInputSchema,
  type BeginChannelFilesOutput,
  CHANNEL_FILE_LIMITS,
  type ChannelFileManifestItem,
  type ChannelFilesPromptBinding,
  type ChannelFilesScope,
  ChannelFilesScopeSchema,
  type CommitChannelFilesOutput,
  type ReadChannelFileInput,
  ReadChannelFileInputSchema,
  type ReadChannelFileOutput,
  type WriteChannelFileInput,
  WriteChannelFileInputSchema,
} from "@acprouter/contract";

const PREPARATION_LEASE_MS = 15 * 60_000;
const SETTLED_RETENTION_MS = 24 * 60 * 60_000;
const DIRECTORY_FLAGS = constants.O_RDONLY | constants.O_DIRECTORY | constants.O_NOFOLLOW;
const FILE_READ_FLAGS = constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK;
const FILE_CREATE_FLAGS =
  constants.O_RDWR | constants.O_CREAT | constants.O_EXCL | constants.O_NOFOLLOW;

export const supportsChannelFiles = () =>
  process.platform === "linux" && existsSync("/proc/self/fd") && Boolean(constants.O_NOFOLLOW);

export class ChannelFilesError extends Error {
  constructor(readonly code: string) {
    super(`Channel file transfer failed (${code}).`);
    this.name = "ChannelFilesError";
  }
}

export interface ChannelFileAuthority {
  /** Actual live session and outer connection identities, never peer-provided IDs. */
  session: object;
  connection: object;
}

interface InputFile {
  manifest: ChannelFileManifestItem;
  physicalName: string;
  handle: FileHandle;
  received: number;
}
interface ExportSnapshot {
  fileId: string;
  name: string;
  mimeType: string;
  sizeBytes: number;
  sha256: string;
  handle: FileHandle;
}
interface Transfer {
  sessionId: string;
  turnId: string;
  transferId: string;
  signature: string;
  authority: ChannelFileAuthority;
  directoryName: string;
  directory: FileHandle;
  inputDirectory: FileHandle;
  outputDirectory: FileHandle;
  snapshotDirectory: FileHandle;
  files: Map<string, InputFile>;
  exports: Map<string, ExportSnapshot>;
  exportedBytes: number;
  state: "receiving" | "ready" | "active" | "settled";
  expiresAt: number;
  revoked: boolean;
  queued: number;
  tail: Promise<void>;
}

const descriptorPath = (handle: FileHandle, name?: string) =>
  `/proc/self/fd/${handle.fd}${name === undefined ? "" : `/${name}`}`;

async function childDirectory(parent: FileHandle, name: string, create: boolean) {
  if (create) {
    await mkdir(descriptorPath(parent, name), { mode: 0o700 }).catch(
      (error: NodeJS.ErrnoException) => {
        if (error.code !== "EEXIST") throw error;
      },
    );
  }
  const handle = await open(descriptorPath(parent, name), DIRECTORY_FLAGS);
  const stat = await handle.stat();
  if (!stat.isDirectory() || (create && (stat.mode & 0o777) !== 0o700)) {
    await handle.close();
    throw new ChannelFilesError("UNSAFE_DIRECTORY");
  }
  return handle;
}

async function assertRegularFile(handle: FileHandle) {
  const stat = await handle.stat({ bigint: true });
  if (!stat.isFile() || stat.nlink !== 1n) throw new ChannelFilesError("UNSAFE_FILE");
  return stat;
}

async function writeAll(handle: FileHandle, bytes: Buffer, offset: number) {
  let written = 0;
  while (written < bytes.length) {
    const result = await handle.write(bytes, written, bytes.length - written, offset + written);
    if (!result.bytesWritten) throw new ChannelFilesError("WRITE_FAILED");
    written += result.bytesWritten;
  }
}

function exportParts(value: string): string[] {
  const parts = value.split("/");
  if (
    parts.length > 16 ||
    parts.some(
      (part) =>
        !part ||
        part === "." ||
        part === ".." ||
        part.length > 255 ||
        part.includes("\\") ||
        part.includes(":") ||
        [...part].some((character) => {
          const code = character.charCodeAt(0);
          return code < 32 || code === 127;
        }),
    )
  )
    throw new ChannelFilesError("UNSAFE_PATH");
  return parts;
}

function outputMimeType(name: string) {
  const types: Record<string, string> = {
    csv: "text/csv",
    txt: "text/plain",
    md: "text/markdown",
    json: "application/json",
    pdf: "application/pdf",
    zip: "application/zip",
    png: "image/png",
    jpg: "image/jpeg",
    jpeg: "image/jpeg",
    webp: "image/webp",
    gif: "image/gif",
    docx: "application/vnd.openxmlformats-officedocument.wordprocessingml.document",
    xlsx: "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet",
    pptx: "application/vnd.openxmlformats-officedocument.presentationml.presentation",
  };
  return types[path.extname(name).slice(1).toLowerCase()] ?? "application/octet-stream";
}

/** Removes only descendants of an already-open bridge-owned directory, never following links. */
async function removeOwnedTree(
  parent: FileHandle,
  name: string,
  budget = { entries: 10_000 },
  depth = 0,
) {
  if (depth > 32 || budget.entries-- <= 0) return;
  let directory: FileHandle;
  try {
    directory = await childDirectory(parent, name, false);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return;
    await unlink(descriptorPath(parent, name)).catch(() => undefined);
    return;
  }
  try {
    for await (const entry of await opendir(descriptorPath(directory))) {
      if (budget.entries <= 0) break;
      await removeOwnedTree(directory, entry.name, budget, depth + 1);
    }
  } finally {
    await directory.close();
  }
  await rmdir(descriptorPath(parent, name)).catch(() => undefined);
}

/** Linux descriptor-relative file transport. Unsupported platforms advertise no capability. */
export class ChannelFileService {
  private root: Promise<FileHandle> | undefined;
  private readonly transfers = new Map<string, Transfer>();
  private readonly beginnings = new Map<
    string,
    { signature: string; result: Promise<BeginChannelFilesOutput> }
  >();
  private creating = 0;
  private closed = false;
  private sweeping = false;
  private readonly timer: ReturnType<typeof setInterval>;

  constructor(
    private readonly dir: string,
    private readonly authorityFor: (sessionId: string) => ChannelFileAuthority | undefined,
    private readonly now: () => number = Date.now,
  ) {
    this.timer = setInterval(() => void this.sweep().catch(() => undefined), 60_000);
    this.timer.unref();
  }

  get capability() {
    return supportsChannelFiles() ? CHANNEL_FILE_LIMITS : undefined;
  }

  private currentAuthority(sessionId: string) {
    const authority = !this.closed && this.authorityFor(sessionId);
    if (!authority) throw new ChannelFilesError("SCOPE_REVOKED");
    return authority;
  }

  private check(transfer: Transfer) {
    const authority = this.currentAuthority(transfer.sessionId);
    if (
      transfer.revoked ||
      authority.session !== transfer.authority.session ||
      authority.connection !== transfer.authority.connection ||
      (transfer.state !== "active" && transfer.expiresAt <= this.now())
    )
      throw new ChannelFilesError("SCOPE_REVOKED");
  }

  private rootDirectory() {
    this.root ??= (async () => {
      if (!supportsChannelFiles()) throw new ChannelFilesError("UNSUPPORTED_HOST");
      const cwd = await open(await realpath(this.dir), DIRECTORY_FLAGS);
      try {
        return await childDirectory(cwd, ".buda-channel-files", true);
      } finally {
        await cwd.close();
      }
    })();
    return this.root;
  }

  private async prepared(transfer: Transfer): Promise<BeginChannelFilesOutput> {
    this.check(transfer);
    const inputDirectory = await realpath(descriptorPath(transfer.inputDirectory));
    const outputDirectory = await realpath(descriptorPath(transfer.outputDirectory));
    this.check(transfer);
    return {
      transferId: transfer.transferId,
      files: [...transfer.files.values()].map((file) => ({
        fileId: file.manifest.fileId,
        path: path.join(inputDirectory, file.physicalName),
      })),
      outputDirectory,
      expiresAt: new Date(transfer.expiresAt).toISOString(),
    };
  }

  begin(raw: BeginChannelFilesInput): Promise<BeginChannelFilesOutput> {
    const input = BeginChannelFilesInputSchema.parse(raw);
    if (!supportsChannelFiles()) throw new ChannelFilesError("UNSUPPORTED_HOST");
    const key = JSON.stringify([input.sessionId, input.turnId]);
    const signature = JSON.stringify(input.files);
    const pending = this.beginnings.get(key);
    if (pending) {
      if (pending.signature !== signature) throw new ChannelFilesError("MANIFEST_CONFLICT");
      return pending.result;
    }
    const existing = [...this.transfers.values()].find(
      (item) => item.sessionId === input.sessionId && item.turnId === input.turnId,
    );
    if (existing) {
      if (existing.signature !== signature) throw new ChannelFilesError("MANIFEST_CONFLICT");
      return this.prepared(existing);
    }
    const result = this.createTransfer(input, signature);
    this.beginnings.set(key, { signature, result });
    void result.finally(() => this.beginnings.delete(key)).catch(() => undefined);
    return result;
  }

  private async createTransfer(input: BeginChannelFilesInput, signature: string) {
    const authority = this.currentAuthority(input.sessionId);
    if (this.transfers.size + this.creating >= 2) throw new ChannelFilesError("TRANSFER_CAPACITY");
    if (new Set(input.files.map((file) => file.fileId)).size !== input.files.length)
      throw new ChannelFilesError("DUPLICATE_FILE_ID");
    if (
      input.files.reduce((sum, file) => sum + file.sizeBytes, 0) > CHANNEL_FILE_LIMITS.maxTotalBytes
    )
      throw new ChannelFilesError("TOTAL_BYTES_EXCEEDED");
    this.creating += 1;
    const handles: FileHandle[] = [];
    let root: FileHandle | undefined;
    const transferId = randomUUID();
    const directoryName = `${createHash("sha256").update(input.sessionId).digest("hex").slice(0, 32)}-${transferId}`;
    try {
      root = await this.rootDirectory();
      await mkdir(descriptorPath(root, directoryName), { mode: 0o700 });
      const directory = await childDirectory(root, directoryName, false);
      handles.push(directory);
      const inputDirectory = await childDirectory(directory, "in", true);
      handles.push(inputDirectory);
      const outputDirectory = await childDirectory(directory, "out", true);
      handles.push(outputDirectory);
      const snapshotDirectory = await childDirectory(directory, "snapshots", true);
      handles.push(snapshotDirectory);
      const files = new Map<string, InputFile>();
      for (const manifest of input.files) {
        const extension = path.extname(manifest.name);
        const suffix = /^\.[A-Za-z0-9]{1,16}$/.test(extension) ? extension : ".bin";
        const physicalName = `${manifest.fileId}-${randomUUID()}${suffix}`;
        const handle = await open(
          descriptorPath(inputDirectory, physicalName),
          FILE_CREATE_FLAGS,
          0o600,
        );
        handles.push(handle);
        await assertRegularFile(handle);
        files.set(manifest.fileId, { manifest, physicalName, handle, received: 0 });
      }
      const transfer: Transfer = {
        ...input,
        transferId,
        signature,
        authority,
        directoryName,
        directory,
        inputDirectory,
        outputDirectory,
        snapshotDirectory,
        files,
        exports: new Map(),
        exportedBytes: 0,
        state: "receiving",
        expiresAt: this.now() + PREPARATION_LEASE_MS,
        revoked: false,
        queued: 0,
        tail: Promise.resolve(),
      };
      this.check(transfer);
      this.transfers.set(transferId, transfer);
      return await this.prepared(transfer);
    } catch (error) {
      this.transfers.delete(transferId);
      await Promise.all(handles.map((handle) => handle.close().catch(() => undefined)));
      if (root) await removeOwnedTree(root, directoryName);
      throw error;
    } finally {
      this.creating -= 1;
    }
  }

  private transfer(input: ChannelFilesScope) {
    ChannelFilesScopeSchema.parse(input);
    const transfer = this.transfers.get(input.transferId);
    if (!transfer || transfer.sessionId !== input.sessionId || transfer.turnId !== input.turnId)
      throw new ChannelFilesError("TRANSFER_UNAVAILABLE");
    this.check(transfer);
    return transfer;
  }

  private async operation<T>(input: ChannelFilesScope, run: (transfer: Transfer) => Promise<T>) {
    const transfer = this.transfer(input);
    if (transfer.queued >= 2) throw new ChannelFilesError("TRANSFER_BUSY");
    transfer.queued += 1;
    const previous = transfer.tail;
    let finish = () => {};
    transfer.tail = new Promise<void>((resolve) => {
      finish = resolve;
    });
    try {
      await previous;
      this.check(transfer);
      if (transfer.state !== "settled") transfer.expiresAt = this.now() + PREPARATION_LEASE_MS;
      const result = await run(transfer);
      this.check(transfer);
      return result;
    } finally {
      transfer.queued -= 1;
      finish();
    }
  }

  async write(raw: WriteChannelFileInput) {
    const input = WriteChannelFileInputSchema.parse(raw);
    const bytes = Buffer.from(input.data, "base64");
    if (
      bytes.toString("base64") !== input.data ||
      bytes.length > CHANNEL_FILE_LIMITS.chunkBytes ||
      createHash("sha256").update(bytes).digest("hex") !== input.sha256
    )
      throw new ChannelFilesError("INVALID_CHUNK");
    return this.operation(input, async (transfer) => {
      if (transfer.state !== "receiving") throw new ChannelFilesError("TRANSFER_ALREADY_COMMITTED");
      const file = transfer.files.get(input.fileId);
      if (!file || input.offset + bytes.length > file.manifest.sizeBytes)
        throw new ChannelFilesError("FILE_BOUNDS");
      await assertRegularFile(file.handle);
      if (input.offset < file.received && input.offset + bytes.length <= file.received) {
        const existing = Buffer.alloc(bytes.length);
        const { bytesRead } = await file.handle.read(existing, 0, bytes.length, input.offset);
        if (bytesRead !== bytes.length || !existing.equals(bytes))
          throw new ChannelFilesError("CHUNK_CONFLICT");
      } else {
        if (input.offset !== file.received) throw new ChannelFilesError("CHUNK_OFFSET");
        await writeAll(file.handle, bytes, input.offset);
        file.received += bytes.length;
      }
      return { nextOffset: file.received };
    });
  }

  async commit(input: ChannelFilesScope): Promise<CommitChannelFilesOutput> {
    return this.operation(input, async (transfer) => {
      if (transfer.state === "active" || transfer.state === "settled")
        throw new ChannelFilesError("TURN_ALREADY_STARTED");
      if (transfer.state !== "ready") {
        const buffer = Buffer.alloc(CHANNEL_FILE_LIMITS.chunkBytes);
        for (const file of transfer.files.values()) {
          const before = await assertRegularFile(file.handle);
          if (
            file.received !== file.manifest.sizeBytes ||
            before.size !== BigInt(file.manifest.sizeBytes)
          )
            throw new ChannelFilesError("INCOMPLETE_FILE");
          const hash = createHash("sha256");
          for (let offset = 0; offset < file.received; ) {
            const length = Math.min(buffer.length, file.received - offset);
            const { bytesRead } = await file.handle.read(buffer, 0, length, offset);
            if (bytesRead !== length) throw new ChannelFilesError("INCOMPLETE_FILE");
            hash.update(buffer.subarray(0, bytesRead));
            offset += bytesRead;
          }
          const after = await assertRegularFile(file.handle);
          if (before.ctimeNs !== after.ctimeNs || hash.digest("hex") !== file.manifest.sha256)
            throw new ChannelFilesError("FILE_HASH_MISMATCH");
          await file.handle.chmod(0o400);
        }
        transfer.state = "ready";
      }
      return { ...(await this.prepared(transfer)), ready: true };
    });
  }

  /** Called immediately before forwarding a native prompt; a transfer can dispatch only once. */
  startPrompt(sessionId: string, binding?: ChannelFilesPromptBinding): () => void {
    if (!binding) {
      if (
        [...this.transfers.values()].some(
          (item) => !item.revoked && item.sessionId === sessionId && item.state !== "settled",
        )
      )
        throw new ChannelFilesError("TRANSFER_BINDING_REQUIRED");
      return () => {};
    }
    const transfer = this.transfer({ sessionId, ...binding });
    if (transfer.state !== "ready" || transfer.queued)
      throw new ChannelFilesError("TRANSFER_NOT_READY");
    transfer.state = "active";
    return () => {
      transfer.state = "settled";
      transfer.expiresAt = this.now() + SETTLED_RETENTION_MS;
    };
  }

  private async snapshot(transfer: Transfer, relativePath: string): Promise<ExportSnapshot> {
    const existing = transfer.exports.get(relativePath);
    if (existing) return existing;
    if (transfer.exports.size >= CHANNEL_FILE_LIMITS.maxFiles)
      throw new ChannelFilesError("EXPORT_COUNT_EXCEEDED");
    const parts = exportParts(relativePath);
    const opened: FileHandle[] = [];
    let parent = transfer.outputDirectory;
    let snapshot: FileHandle | undefined;
    let snapshotName: string | undefined;
    try {
      for (const segment of parts.slice(0, -1)) {
        parent = await childDirectory(parent, segment, false);
        opened.push(parent);
      }
      const source = await open(descriptorPath(parent, parts.at(-1)), FILE_READ_FLAGS);
      opened.push(source);
      const before = await assertRegularFile(source);
      const sizeBytes = Number(before.size);
      if (
        sizeBytes > CHANNEL_FILE_LIMITS.maxFileBytes ||
        transfer.exportedBytes + sizeBytes > CHANNEL_FILE_LIMITS.maxTotalBytes
      )
        throw new ChannelFilesError("EXPORT_BYTES_EXCEEDED");
      const fileId = `export_${randomUUID().replaceAll("-", "")}`;
      snapshotName = fileId;
      snapshot = await open(
        descriptorPath(transfer.snapshotDirectory, fileId),
        FILE_CREATE_FLAGS,
        0o600,
      );
      const hash = createHash("sha256");
      const buffer = Buffer.alloc(CHANNEL_FILE_LIMITS.chunkBytes);
      for (let offset = 0; offset < sizeBytes; ) {
        this.check(transfer);
        const length = Math.min(buffer.length, sizeBytes - offset);
        const { bytesRead } = await source.read(buffer, 0, length, offset);
        if (bytesRead !== length) throw new ChannelFilesError("EXPORT_CHANGED");
        hash.update(buffer.subarray(0, bytesRead));
        await writeAll(snapshot, buffer.subarray(0, bytesRead), offset);
        offset += bytesRead;
      }
      const after = await assertRegularFile(source);
      if (before.size !== after.size || before.ctimeNs !== after.ctimeNs)
        throw new ChannelFilesError("EXPORT_CHANGED");
      await snapshot.chmod(0o400);
      const name = parts.at(-1) as string;
      const result: ExportSnapshot = {
        fileId,
        name,
        mimeType: outputMimeType(name),
        sizeBytes,
        sha256: hash.digest("hex"),
        handle: snapshot,
      };
      snapshot = undefined;
      transfer.exports.set(relativePath, result);
      transfer.exportedBytes += sizeBytes;
      return result;
    } finally {
      if (snapshot) {
        await snapshot.close();
        if (snapshotName)
          await unlink(descriptorPath(transfer.snapshotDirectory, snapshotName)).catch(
            () => undefined,
          );
      }
      await Promise.all(opened.map((handle) => handle.close()));
    }
  }

  async read(raw: ReadChannelFileInput): Promise<ReadChannelFileOutput> {
    const input = ReadChannelFileInputSchema.parse(raw);
    exportParts(input.path);
    return this.operation(input, async (transfer) => {
      if (transfer.state !== "settled") throw new ChannelFilesError("TURN_NOT_SETTLED");
      const file = await this.snapshot(transfer, input.path);
      if (input.offset > file.sizeBytes) throw new ChannelFilesError("FILE_BOUNDS");
      await assertRegularFile(file.handle);
      const length = Math.min(input.length, file.sizeBytes - input.offset);
      const bytes = Buffer.alloc(length);
      const { bytesRead } = await file.handle.read(bytes, 0, length, input.offset);
      if (bytesRead !== length) throw new ChannelFilesError("SNAPSHOT_UNAVAILABLE");
      return {
        fileId: file.fileId,
        name: file.name,
        mimeType: file.mimeType,
        sizeBytes: file.sizeBytes,
        sha256: file.sha256,
        offset: input.offset,
        data: bytes.toString("base64"),
        eof: input.offset + bytesRead === file.sizeBytes,
      };
    });
  }

  async release(input: ChannelFilesScope) {
    const transfer = this.transfer(input);
    await this.disposeTransfer(transfer, transfer.state === "settled");
    return { released: true as const };
  }

  private async disposeTransfer(transfer: Transfer, retainDirectory = false) {
    transfer.revoked = true;
    await transfer.tail;
    if (this.transfers.get(transfer.transferId) !== transfer) return;
    this.transfers.delete(transfer.transferId);
    const handles = [
      transfer.inputDirectory,
      transfer.outputDirectory,
      transfer.snapshotDirectory,
      transfer.directory,
      ...[...transfer.files.values()].map((file) => file.handle),
      ...[...transfer.exports.values()].map((file) => file.handle),
    ];
    try {
      if (retainDirectory) {
        const settledAt = new Date(this.now());
        await transfer.directory.utimes(settledAt, settledAt);
      }
    } finally {
      await Promise.all(handles.map((handle) => handle.close().catch(() => undefined)));
      if (this.root && !retainDirectory)
        await removeOwnedTree(await this.root, transfer.directoryName);
    }
  }

  async sweep() {
    if (this.sweeping || this.closed) return;
    this.sweeping = true;
    try {
      for (const transfer of this.transfers.values()) {
        try {
          this.check(transfer);
          if (transfer.state === "active") {
            const now = new Date(this.now());
            await transfer.directory.utimes(now, now);
          }
        } catch {
          await this.disposeTransfer(transfer);
        }
      }
      if (!this.root && !existsSync(path.join(this.dir, ".buda-channel-files"))) return;
      const root = await this.rootDirectory();
      const live = new Set([...this.transfers.values()].map((item) => item.directoryName));
      let scanned = 0;
      for await (const entry of await opendir(descriptorPath(root))) {
        if (++scanned > 1000) break;
        if (live.has(entry.name) || !/^[a-f0-9]{32}-[a-f0-9-]{36}$/.test(entry.name)) continue;
        let directory: FileHandle | undefined;
        try {
          directory = await childDirectory(root, entry.name, false);
          const stat = await directory.stat();
          if (this.now() - stat.mtimeMs > SETTLED_RETENTION_MS)
            await removeOwnedTree(root, entry.name);
        } catch {
          // A changed or invalid entry never authorizes following a different path.
        } finally {
          await directory?.close();
        }
      }
    } finally {
      this.sweeping = false;
    }
  }

  async close() {
    this.closed = true;
    clearInterval(this.timer);
    await Promise.allSettled([...this.beginnings.values()].map((item) => item.result));
    await Promise.all(
      [...this.transfers.values()].map((transfer) => this.disposeTransfer(transfer)),
    );
    if (this.root) await (await this.root).close();
  }
}
