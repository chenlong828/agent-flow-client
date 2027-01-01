import { join } from "node:path";
import type { AssetPort, ContainerPaths, InstalledSkills, InstanceHandle, JournalPort, LayoutReport, PromptOptions, RunInputPort, SessionLogPort, SessionOutcome, SessionRef, SkillPackageRef, WorkspaceInputsPort, WorkspacePort } from "../../../src/components/executor/ports.ts";
import type { ExecutorRunInput, InstanceId, OrphanRecord, TaskRecord, TaskResult, TaskState, TaskUsage } from "../../../src/components/executor/types.ts";
import { WorkspaceError } from "../../../src/components/workspace/errors.ts";

export const container: ContainerPaths = {
  root: "/tmp/afc-v2-container",
  skillRoot: "/tmp/afc-v2-container/.dsh/skills",
  stagingRoot: "/tmp/afc-v2-container/.dsh/.staging",
};

export class MemoryJournal implements JournalPort {
  records: TaskRecord[] = [];
  states: TaskState[] = [];
  orphans: OrphanRecord[] = [];
  async append(record: TaskRecord): Promise<void> {
    this.records.push(record);
    this.states.push(record.state);
  }
  async mark(taskId: string, state: TaskState, patch?: Partial<TaskRecord>): Promise<void> {
    const latest = [...this.records].reverse().find((record) => record.taskId === taskId);
    this.records.push({ ...(latest as TaskRecord), ...patch, state, ts: "2026-11-10T00:00:00.000Z" });
    this.states.push(state);
  }
  async settled(): Promise<TaskRecord[]> {
    return this.records.filter((record) => record.state === "settled");
  }
  async recordOrphan(orphan: OrphanRecord): Promise<void> {
    this.orphans.push(orphan);
  }
  async listOrphans(instanceId?: InstanceId): Promise<OrphanRecord[]> {
    return this.orphans.filter((orphan) => instanceId === undefined || orphan.instanceId === instanceId);
  }
  async clearOrphan(pid: number): Promise<void> {
    this.orphans = this.orphans.filter((orphan) => orphan.pid !== pid);
  }
}

export class FakeRuntime {
  prompts: string[] = [];
  resumed: string[] = [];
  closed: string[] = [];
  cancelled: string[] = [];
  shutdowns: string[] = [];
  ensureCalls = 0;
  finalText = "OK";
  usage: TaskUsage | null = null;
  behavior: "ok" | "hang" | "fail" | "timeout" = "ok";
  onPrompt?: (session: SessionRef, text: string) => Promise<void> | void;
  readonly #sessions = new Set<string>();

  async ensureInstance(instance: { instanceId: string }): Promise<InstanceHandle> {
    this.ensureCalls += 1;
    return { instanceId: instance.instanceId, pid: 1234, pgid: 1234 };
  }
  async newSession(instance: InstanceHandle, _cwd: string): Promise<SessionRef> {
    const ref = { sessionId: `s-${this.#sessions.size + 1}`, instanceId: instance.instanceId };
    this.#sessions.add(ref.sessionId);
    return ref;
  }
  async resumeSession(
    instance: InstanceHandle,
    sessionId: string,
    _cwd: string,
    _opts?: { mcpServers?: unknown[]; timeoutMs?: number },
  ): Promise<SessionRef> {
    this.resumed.push(sessionId);
    const ref = { sessionId, instanceId: instance.instanceId };
    this.#sessions.add(ref.sessionId);
    return ref;
  }
  async prompt(session: SessionRef, text: string, opts: PromptOptions): Promise<SessionOutcome> {
    this.prompts.push(text);
    opts.onRawEvent?.({ ts: "2026-11-12T00:00:00.000Z", sessionId: session.sessionId, method: "session/update", params: { sessionId: session.sessionId, update: { sessionUpdate: "agent_message_chunk" } } });
    if (this.onPrompt !== undefined) await this.onPrompt(session, text);
    if (this.behavior === "ok") return { sessionId: session.sessionId, finalText: this.finalText, stopReason: "end_turn", usage: this.usage };
    if (this.behavior === "fail") {
      return { sessionId: session.sessionId, finalText: "", stopReason: null, usage: this.usage, error: { code: "prompt_failed", message: "x", class: "runtime" } };
    }
    if (this.behavior === "timeout") {
      return { sessionId: session.sessionId, finalText: "", stopReason: null, usage: this.usage, error: { code: "timeout", message: "t", class: "timeout" } };
    }
    await new Promise<void>((resolve) => opts.signal.addEventListener("abort", () => resolve(), { once: true }));
    return { sessionId: session.sessionId, finalText: "", stopReason: null, usage: this.usage, error: { code: "cancelled", message: "c", class: "cancelled" } };
  }
  async cancel(session: SessionRef): Promise<void> {
    this.cancelled.push(session.sessionId);
  }
  async closeSession(session: SessionRef): Promise<void> {
    this.closed.push(session.sessionId);
    this.#sessions.delete(session.sessionId);
  }
  async shutdownInstance(instance: InstanceHandle): Promise<void> {
    this.shutdowns.push(instance.instanceId);
    this.#sessions.clear();
  }
  activeSessions(): number {
    return this.#sessions.size;
  }
}

export class FakeInputs implements WorkspaceInputsPort {
  dirs: string[] = [];
  files = new Map<string, { size: number }>();
  writes: { name: string; bytes: number }[] = [];
  symlinkNames = new Set<string>();
  ensureError: WorkspaceError | null = null;
  writeError: WorkspaceError | null = null;
  async ensureDir(taskSpacePath: string): Promise<string> {
    if (this.ensureError !== null) throw this.ensureError;
    this.dirs.push(taskSpacePath);
    return join(taskSpacePath, "inputs");
  }
  async stat(_taskSpacePath: string, name: string): Promise<{ size: number } | null> {
    if (this.symlinkNames.has(name)) throw new WorkspaceError("path_escape", `初始资料路径非法：${name}`);
    return this.files.get(name) ?? null;
  }
  async write(_taskSpacePath: string, name: string, bytes: Uint8Array): Promise<void> {
    if (this.writeError !== null) throw this.writeError;
    if (this.symlinkNames.has(name)) throw new WorkspaceError("path_escape", `初始资料路径非法：${name}`);
    this.files.set(name, { size: bytes.byteLength });
    this.writes.push({ name, bytes: bytes.byteLength });
  }
}

export class FakeWorkspace implements WorkspacePort {
  taskSpaces: string[] = [];
  readonly inputs = new FakeInputs();
  async ensureContainer(): Promise<ContainerPaths> {
    return container;
  }
  async validate(): Promise<LayoutReport> {
    return { ok: true, root: container.root, layout: "container", repos: [], issues: [], warnings: [] };
  }
  async resolve(_container: ContainerPaths, relPath: string): Promise<string> {
    return relPath;
  }
  async assertInsideWorkspace(_root: string, path: string): Promise<string> {
    return path;
  }
  async ensureTaskSpace(_root: string, path: string): Promise<string> {
    this.taskSpaces.push(path);
    return path;
  }
  async packTaskSpace(taskSpacePath: string, targetPath: string): Promise<{ path: string; bytes: number }> {
    this.taskSpaces.push(taskSpacePath);
    return { path: targetPath, bytes: 0 };
  }
}

/** 执行面初始资料拉取替身：按 inputId 发字节，可注入列表/下载失败。 */
export class FakeRunInputs implements RunInputPort {
  refs: ExecutorRunInput[] = [];
  bytes = new Map<string, Uint8Array>();
  listCalls: string[] = [];
  downloadCalls: string[] = [];
  listError: Error | null = null;
  downloadError: Error | null = null;
  async listRunInputs(runId: string): Promise<ExecutorRunInput[]> {
    this.listCalls.push(runId);
    if (this.listError !== null) throw this.listError;
    return this.refs;
  }
  async downloadRunInput(ref: ExecutorRunInput): Promise<Uint8Array> {
    this.downloadCalls.push(ref.inputId);
    if (this.downloadError !== null) throw this.downloadError;
    return this.bytes.get(ref.inputId) ?? new Uint8Array();
  }
}

export class FakeSessionLogs implements SessionLogPort {
  lines: string[] = [];
  async append(_taskId: string, _attempt: number, line: string): Promise<void> {
    this.lines.push(line);
  }
  async read(): Promise<Uint8Array | null> {
    return null;
  }
  async clear(): Promise<void> {
    this.lines = [];
  }
}

export class FakeAssets implements AssetPort {
  installed: string[] = [];
  failWith: { code: string; message: string } | null = null;
  async install(skillSet: { digest: string }): Promise<InstalledSkills> {
    if (this.failWith !== null) throw this.failWith;
    this.installed.push(skillSet.digest);
    return { digest: skillSet.digest, skills: [], changed: true };
  }
  async verify(_pkg: SkillPackageRef) {
    return { ok: true, digest: "sha256:x" };
  }
  async currentDigest(): Promise<string | null> {
    return null;
  }
}

export function makeResult(taskId: string, overrides: Partial<TaskResult> = {}): TaskResult {
  return {
    taskId,
    attempt: 1,
    status: "succeeded",
    message: "OK",
    truncated: false,
    stopReason: "end_turn",
    usage: null,
    error: null,
    ...overrides,
  };
}
