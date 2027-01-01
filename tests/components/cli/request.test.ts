import { describe, expect, test } from "bun:test";
import { mkdtemp, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { loadLocalRequest } from "../../../src/components/cli/request.ts";
import { reviewConfirmationContract, reviewVerdictContract } from "../../support/signal-contract.ts";

async function fixture(extra: Record<string, unknown>): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), "afc-request-"));
  const path = join(dir, "task.json");
  await writeFile(
    path,
    JSON.stringify({
      taskId: "t-1",
      instanceId: "i-1",
      nodeId: "n-1",
      attempt: 1,
      prompt: "HELLO",
      workspacePath: dir,
      timeoutMs: 1000,
      skillSet: { digest: "sha256:d", packages: [] },
      ...extra,
    }),
  );
  return path;
}

describe("run --request（A-15）", () => {
  test("resumePrompt：合法值 trim 透传，缺省/空白不携带", async () => {
    const withPrompt = await loadLocalRequest(
      await fixture({ resumeSessionId: "s-1", resumePrompt: "  人工提示\n第二行  " }),
    );
    expect(withPrompt.task.resumeSessionId).toBe("s-1");
    expect(withPrompt.task.resumePrompt).toBe("人工提示\n第二行");

    for (const extra of [{}, { resumePrompt: "" }, { resumePrompt: " \n\t " }]) {
      const request = await loadLocalRequest(await fixture(extra));
      expect("resumePrompt" in request.task).toBe(false);
    }
  });

  test("resumePrompt：非字符串或超 16384 UTF-8 字节 → RequestError", async () => {
    for (const bad of [null, 1, true, {}, []]) {
      const path = await fixture({ resumePrompt: bad });
      await expect(loadLocalRequest(path)).rejects.toThrow("resumePrompt 必须是字符串");
    }
    const tooLong = await fixture({ resumePrompt: "a".repeat(16385) });
    await expect(loadLocalRequest(tooLong)).rejects.toThrow("resumePrompt 不能超过 16384 字节");

    // trim 后恰好 16384 字节通过（含多字节字符边界）。
    const exact = await fixture({ resumePrompt: `  ${"你".repeat(5461)}a  ` }); // 16383 + 1 = 16384 字节
    const request = await loadLocalRequest(exact);
    expect(Buffer.byteLength(request.task.resumePrompt ?? "", "utf8")).toBe(16384);
  });

  test("resultSignal 透传（单次模式与 serve 同语义）", async () => {
    const request = await loadLocalRequest(await fixture({ resultSignal: reviewVerdictContract }));
    expect(request.task.resultSignal).toMatchObject({ version: 1, kind: "review_verdict" });
  });

  test("缺省或不合法时不带 resultSignal", async () => {
    expect((await loadLocalRequest(await fixture({}))).task.resultSignal).toBeUndefined();
    expect((await loadLocalRequest(await fixture({ resultSignal: { version: 9 } }))).task.resultSignal).toBeUndefined();
  });

  test("confirmation 透传；缺省或空对象时不带该字段", async () => {
    const request = await loadLocalRequest(
      await fixture({ resultSignal: reviewVerdictContract, confirmation: reviewConfirmationContract }),
    );
    expect(request.task.confirmation).toMatchObject({ version: 1, kind: "confirmation_request", required: false });
    expect((await loadLocalRequest(await fixture({ resultSignal: reviewVerdictContract }))).task.confirmation).toBeUndefined();
    expect((await loadLocalRequest(await fixture({ confirmation: {} }))).task.confirmation).toBeUndefined();
  });
});
