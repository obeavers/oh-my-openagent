import { createInterface } from "node:readline";

const [, , , verb, , sessionId, , inline] = process.argv;
const input = JSON.parse(inline);
const reply = (value) => process.stdout.write(`${JSON.stringify(value)}\n`);

if (verb === "kickoff") {
	reply({ ok: true, result: { intent: `intent-${sessionId}` } });
} else if (input.intent === "blocked") {
	reply({ ok: false, error: { code: "completion_blocked", message: "workspace fixture is unsettled" } });
	process.exitCode = 1;
} else {
	reply({ commit: true });
	for await (const line of createInterface({ input: process.stdin })) {
		if (line.trim() === "committed") reply({ ok: true, result: null });
		break;
	}
}
