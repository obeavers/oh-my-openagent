import { spawn } from "node:child_process";
import { existsSync } from "node:fs";
import { createInterface } from "node:readline";
import { fileURLToPath } from "node:url";

import type { ToolkitHostHooks } from "./sdk/types.js";
import { UlwLoopError } from "./types.js";

/** The Atomic component bundled beside this one in the OmO Codex plugin; absent in a standalone install. */
export const siblingAtomicCli = fileURLToPath(new URL("../../atomic/dist/cli.js", import.meta.url));

type LoopReply = {
	readonly ok?: boolean;
	readonly commit?: boolean;
	readonly result?: { readonly intent?: string | null } | null;
	readonly error?: { readonly code?: string; readonly message?: string };
};

async function runLoop(
	cli: string,
	cwd: string,
	sessionId: string,
	verb: "kickoff" | "complete",
	input: Readonly<Record<string, string>>,
	commit?: () => Promise<void>,
): Promise<LoopReply> {
	const child = spawn(
		process.execPath,
		[cli, "loop", verb, "--session-id", sessionId, "--input-json", JSON.stringify(input)],
		{ cwd, stdio: ["pipe", "pipe", "inherit"], shell: false },
	);
	const exited = new Promise<number | null>((resolve, reject) => {
		child.once("error", reject);
		child.once("close", resolve);
	});
	void exited.catch(() => undefined);
	if (commit === undefined) child.stdin.end();
	let reply: LoopReply | undefined;
	try {
		for await (const line of createInterface({ input: child.stdout })) {
			const message = JSON.parse(line) as LoopReply;
			if (message.commit === true && commit !== undefined) {
				await commit();
				child.stdin.end("committed\n");
			} else reply = message;
		}
		await exited;
	} finally {
		if (child.exitCode === null && child.signalCode === null) {
			child.stdin.end();
			await exited;
		}
	}
	return reply ?? { ok: false, error: { code: "no_receipt", message: "Atomic exited without a receipt." } };
}

export function codexAtomicHooks(cli: string, cwd: string, sessionId: string): ToolkitHostHooks {
	if (!existsSync(cli)) return {};
	return {
		async kickoff(title) {
			const reply = await runLoop(cli, cwd, sessionId, "kickoff", { title });
			if (reply.ok === true) return reply.result?.intent ?? undefined;
			process.stderr.write(`[ulw-loop] Atomic intent kickoff skipped: ${reply.error?.code ?? "unknown"}\n`);
			return undefined;
		},
		async completeAtomic(intent, commit) {
			const reply = await runLoop(cli, cwd, sessionId, "complete", { intent }, commit);
			if (reply.ok === true) return;
			const code =
				reply.error?.code === "completion_blocked"
					? "ULW_LOOP_ATOMIC_COMPLETION_BLOCKED"
					: "ULW_LOOP_ATOMIC_COMPLETION_FAILED";
			throw new UlwLoopError(reply.error?.message ?? `Atomic completion failed: ${reply.error?.code}`, code);
		},
	};
}
