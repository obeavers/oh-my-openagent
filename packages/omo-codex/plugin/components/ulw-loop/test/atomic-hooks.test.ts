import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";

import { codexAtomicHooks } from "../src/atomic-hooks.js";
import { UlwLoopError } from "../src/types.js";

const cli = fileURLToPath(new URL("./fixtures/atomic-loop-cli.mjs", import.meta.url));

describe("codexAtomicHooks", () => {
	it("#given the Atomic loop CLI #when a plan kicks off #then the session intent is returned", async () => {
		// given
		const hooks = codexAtomicHooks(cli, process.cwd(), "S1");

		// when
		const intent = await hooks.kickoff?.("Ship the fixture");

		// then
		expect(intent).toBe("intent-S1");
	});

	it("#given a settled intent #when the final checkpoint completes #then the commit runs inside the Atomic handshake", async () => {
		// given
		const hooks = codexAtomicHooks(cli, process.cwd(), "S1");
		let commits = 0;

		// when
		await hooks.completeAtomic?.("intent-S1", async () => {
			commits += 1;
		});

		// then
		expect(commits).toBe(1);
	});

	it("#given an unsettled workspace #when the final checkpoint completes #then it is blocked without committing", async () => {
		// given
		const hooks = codexAtomicHooks(cli, process.cwd(), "S1");
		let commits = 0;

		// when
		const failure = await hooks
			.completeAtomic?.("blocked", async () => {
				commits += 1;
			})
			.then(
				() => undefined,
				(error: unknown) => error,
			);

		// then
		expect(failure).toBeInstanceOf(UlwLoopError);
		expect(failure instanceof UlwLoopError && failure.code).toBe("ULW_LOOP_ATOMIC_COMPLETION_BLOCKED");
		expect(commits).toBe(0);
	});

	it("#given a standalone install without the Atomic component #when hooks are built #then none are wired", () => {
		// given
		const missing = fileURLToPath(new URL("./fixtures/absent-atomic-cli.mjs", import.meta.url));

		// when
		const hooks = codexAtomicHooks(missing, process.cwd(), "S1");

		// then
		expect(hooks).toEqual({});
	});
});
