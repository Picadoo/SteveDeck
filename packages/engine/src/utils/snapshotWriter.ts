import * as fs from "node:fs";

interface WriteRequest {
  body: string;
  backup: boolean;
  cancelled: boolean;
  replacing?: string;
  result: Promise<boolean>;
  finish: (saved: boolean) => void;
}

interface FileQueue {
  active: WriteRequest;
  next?: WriteRequest;
  done: Promise<boolean>;
}

const queues = new Map<string, FileQueue>();
const retryDelays = [20, 50, 100];

function request(body: string, backup: boolean): WriteRequest {
  let finish!: (saved: boolean) => void;
  const result = new Promise<boolean>((resolve) => { finish = resolve; });
  return { body, backup, cancelled: false, finish, result };
}

async function replace(temp: string, target: string, current: WriteRequest): Promise<void> {
  for (let index = 0; !current.cancelled; index++) {
    try {
      current.replacing = temp;
      await fs.promises.rename(temp, target);
      return;
    } catch (error) {
      const code = (error as NodeJS.ErrnoException).code;
      if (current.cancelled) return;
      if ((code !== "EBUSY" && code !== "EPERM") || index >= retryDelays.length) throw error;
    } finally {
      current.replacing = undefined;
    }
    await new Promise<void>((resolve) => setTimeout(resolve, retryDelays[index]));
  }
}

async function writeSnapshot(file: string, current: WriteRequest): Promise<boolean> {
  const temp = `${file}.${process.pid}.pending`;
  const backupTemp = `${temp}.bak`;
  let committed = false;
  let backupPending = false;
  try {
    await fs.promises.writeFile(temp, current.body, { mode: 0o600 });
    if (current.backup && !current.cancelled) {
      try {
        const previous = await fs.promises.readFile(file, "utf8");
        JSON.parse(previous.replace(/^\uFEFF/, ""));
        backupPending = true;
        await fs.promises.writeFile(backupTemp, previous, { mode: 0o600 });
        await replace(backupTemp, `${file}.bak`, current);
        backupPending = current.cancelled;
      } catch (error) {
        if (!(error instanceof SyntaxError) && (error as NodeJS.ErrnoException).code !== "ENOENT") {
          console.error(`[storage] 备份失败 ${file}:`, error);
        }
      }
    }
    await replace(temp, file, current);
    committed = !current.cancelled;
    return committed;
  } catch (error) {
    if (!current.cancelled) console.error(`[storage] 写入失败 ${file}:`, error);
    return false;
  } finally {
    if (backupPending) await fs.promises.unlink(backupTemp).catch(() => {});
    if (!committed) await fs.promises.unlink(temp).catch(() => {});
  }
}

async function pump(file: string, queue: FileQueue): Promise<boolean> {
  try {
    for (;;) {
      const current = queue.active;
      const saved = await writeSnapshot(file, current);
      current.finish(saved);
      if (!queue.next) return saved || current.cancelled;
      queue.active = queue.next;
      queue.next = undefined;
    }
  } finally {
    queues.delete(file);
  }
}

export function enqueueSnapshot<Data>(
  file: string,
  data: Data,
  backup = false,
  encode: (snapshot: Data) => string = JSON.stringify,
): Promise<boolean> {
  let body: string;
  try {
    body = encode(data);
    if (typeof body !== "string") return Promise.resolve(false);
  } catch (error) {
    console.error(`[storage] 序列化失败 ${file}:`, error);
    return Promise.resolve(false);
  }
  const queue = queues.get(file);
  if (queue) {
    if (!queue.next) queue.next = request(body, backup);
    else queue.next.body = body;
    return queue.next.result;
  }
  const active = request(body, backup);
  const created: FileQueue = { active, done: active.result };
  queues.set(file, created);
  created.done = pump(file, created);
  return active.result;
}

export function supersedeSnapshots(file: string): void {
  const queue = queues.get(file);
  if (!queue) return;
  const { active, next } = queue;
  if (active.replacing) {
    try {
      fs.unlinkSync(active.replacing);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
    }
  }
  active.cancelled = true;
  next?.finish(false);
  queue.next = undefined;
}

export async function drainSnapshots(): Promise<boolean> {
  let ok = true;
  while (queues.size) {
    const results = await Promise.all(Array.from(queues.values(), (queue) => queue.done));
    if (results.includes(false)) ok = false;
  }
  return ok;
}
