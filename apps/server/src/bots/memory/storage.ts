// oxlint-disable effecttsgo/node-builtin-import -- The journal uses lstat, hard-link counts and flush-on-close in one native filesystem transaction.
import * as NodeCrypto from "node:crypto";
import * as NodeFSP from "node:fs/promises";
import * as NodePath from "node:path";
export const newId = () => NodeCrypto.randomUUID();

export const hash = (s: string) => NodeCrypto.createHash("sha256").update(s).digest("hex");
export type Change = { file: string; before: string | null; after: string | null };
const queues = new Map<string, Promise<void>>();
export async function serialized<T>(home: string, work: () => Promise<T>) {
  const result = (queues.get(home) ?? Promise.resolve()).then(work);
  const tail = result.then(
    () => {},
    () => {},
  );
  queues.set(home, tail);
  try {
    return await result;
  } finally {
    if (queues.get(home) === tail) queues.delete(home);
  }
}
const missing = (e: unknown) => e instanceof Error && "code" in e && e.code === "ENOENT";
async function stat(path: string) {
  try {
    return await NodeFSP.lstat(path);
  } catch (e) {
    if (missing(e)) return;
    throw e;
  }
}
async function folder(path: string) {
  const s = await stat(path);
  if (s && !s.isDirectory()) throw Error("Unsafe memory directory");
  return !!s;
}
export async function storage(home: string) {
  if (!(await folder(NodePath.dirname(home))) || !(await folder(home)))
    throw Error("Missing Bot home");
  const dir = NodePath.join(home, "memory");
  const exists = await folder(dir);
  const anchor = NodePath.join(
    NodePath.dirname(home),
    "." + NodePath.basename(home) + ".memory-hash",
  );
  const pathOf = (file: string) => {
    if (file === "MEMORY.md") return NodePath.join(home, file);
    if (file === "memory/MEMORY.md") return NodePath.join(dir, "MEMORY.md");
    if (
      !/^[\p{L}\p{N}_ .-]+\.md$/iu.test(file) &&
      file !== ".state.json" &&
      file !== ".pending.json"
    )
      throw Error("Invalid memory name");
    return NodePath.join(dir, file);
  };
  async function read(path: string) {
    const s = await stat(path);
    if (!s) return null;
    if (!s.isFile() || s.nlink !== 1) throw Error("Unsafe memory file");
    return new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(
      await NodeFSP.readFile(path),
    );
  }
  async function write(path: string, value: string | null) {
    if (value === null) {
      await NodeFSP.unlink(path);
      return;
    }
    const tmp = path + "." + NodeCrypto.randomUUID();
    await NodeFSP.writeFile(tmp, value, { flag: "wx", mode: 0o600, flush: true });
    await NodeFSP.rename(tmp, path);
  }
  const pending = pathOf(".pending.json");
  const state = pathOf(".state.json");
  // Keep only the trusted digest outside the Bot workspace. Never replay an agent-written journal.
  async function apply(changes: Change[]) {
    for (const c of changes) {
      const live = await read(pathOf(c.file));
      if (live !== c.before && live !== c.after) throw Error("Memory conflict");
    }
    for (const c of changes) {
      const path = pathOf(c.file);
      const live = await read(path);
      if (live === c.after) continue;
      if (live !== c.before) throw Error("Memory conflict");
      await write(path, c.after);
    }
    const next = changes.find((c) => c.file === ".state.json")?.after;
    if (!next || (await read(state)) !== next) throw Error("State changed during commit");
    await write(anchor, hash(next));
    await NodeFSP.unlink(pending);
  }
  const journal = await read(pending);
  if (journal !== null && (await read(anchor)) === "pending:" + hash(journal))
    await apply(JSON.parse(journal));
  const initial = await read(state);
  const digest = await read(anchor);
  if ((digest ?? hash("")) !== hash(initial ?? "")) throw Error("Memory integrity failure");
  return {
    initial,
    legacy: async () => {
      if (digest !== null) return [];
      const names = exists
        ? (await NodeFSP.readdir(dir, { withFileTypes: true }))
            .filter(
              (e) =>
                e.isFile() &&
                /^[\p{L}\p{N}_ .-]+\.md$/iu.test(e.name) &&
                !/^archive\.md$/i.test(e.name),
            )
            .map((e) => e.name)
        : [];
      const docs = [];
      for (const name of [null, ...names]) {
        const raw = await read(name ? NodePath.join(dir, name) : pathOf("MEMORY.md"));
        if (raw)
          docs.push({
            file: name === "MEMORY.md" ? "memory/MEMORY.md" : (name ?? "MEMORY.md"),
            raw,
          });
      }
      return docs;
    },
    markEmpty: () => (digest === null ? write(anchor, hash("")) : Promise.resolve()),
    read: (name: string) => read(pathOf(name)),
    commit: async (changes: Change[], next: string) => {
      if (!(await folder(dir))) await NodeFSP.mkdir(dir, { mode: 0o700 });
      const batch = [...changes, { file: ".state.json", before: initial, after: next }];
      // Reject aliases before publishing the journal, including two not-yet-created topics.
      const targets = new Set<string>();
      const inodes = new Set<string>();
      for (const c of batch) {
        const path = pathOf(c.file);
        const key = path.normalize("NFD").toUpperCase().toLowerCase();
        if (targets.has(key)) throw Error("Duplicate memory target");
        targets.add(key);
        const file = await stat(path);
        if (file) {
          const inode = file.dev + ":" + file.ino;
          if (inodes.has(inode)) throw Error("Duplicate memory file");
          inodes.add(inode);
        }
        if ((await read(path)) !== c.before) throw Error("Memory conflict");
      }
      const data = JSON.stringify(batch);
      await write(pending, data);
      await write(anchor, "pending:" + hash(data));
      await apply(batch);
    },
  };
}
