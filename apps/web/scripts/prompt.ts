/** The parts of a terminal's input stream the prompts use. */
export type TerminalInput = NodeJS.ReadableStream & {
	isTTY?: boolean;
	setRawMode?(raw: boolean): unknown;
};
export type Terminal = {
	input: TerminalInput;
	output: Pick<NodeJS.WritableStream, "write">;
};

type Ask = (
	question: string,
	options?: { hidden?: boolean },
) => Promise<string>;

/**
 * Asks questions on the terminal, one line each. The terminal's own echo is off from before the
 * first question until `work` ends, so a hidden answer never shows, not even one typed early or
 * pasted: it stays out of the scrollback and of container logs, which record what a terminal
 * shows.
 */
export async function withTerminal<T>(
	{ input, output }: Terminal,
	work: (ask: Ask) => Promise<T>,
) {
	if (!input.isTTY || !input.setRawMode)
		throw new Error(
			"Run this command in a terminal: it asks for the new password there. In a container, use an interactive session (docker compose exec, or kubectl exec -it).",
		);
	const keys: string[] = [];
	let ended = false;
	let wake = () => {};
	const read = (chunk: string) => {
		keys.push(...chunk);
		wake();
	};
	const end = () => {
		ended = true;
		wake();
	};
	let returned = false;
	/** The next key. A `\n` right after `\r` belongs to the same line end, so it is skipped when
	 * it arrives, which may be during the next question. */
	async function nextKey() {
		for (;;) {
			while (!keys.length && !ended)
				await new Promise<void>((done) => {
					wake = done;
				});
			const key = keys.shift();
			const sameLineEnd = returned && key === "\n";
			returned = key === "\r";
			if (!sameLineEnd) return key;
		}
	}
	const ask: Ask = async (question, { hidden = false } = {}) => {
		const echo = (text: string) => {
			if (!hidden) output.write(text);
		};
		let answer: string[] = [];
		output.write(question);
		for (;;) {
			const key = await nextKey();
			if (key === "\r" || key === "\n") break;
			// Ctrl-C, Ctrl-D or a closed terminal.
			if (key === undefined || key === "\u0003" || key === "\u0004") {
				output.write("\n");
				throw new Error("Cancelled. Nothing was changed.");
			}
			if (key === "\u007f" || key === "\b") {
				if (answer.pop() !== undefined) echo("\b \b");
			} else if (key === "\u0015") {
				echo("\b \b".repeat(answer.length));
				answer = [];
			} else if (key === "\u001b") {
				// An arrow or function key: skip its whole sequence, up to the final letter or `~`.
				if (keys[0] === "[" || keys[0] === "O") {
					keys.shift();
					while (keys.length && !/[@-~]/.test(keys.shift() ?? ""));
				}
			} else if (key >= " ") {
				answer.push(key);
				echo(key);
			}
		}
		output.write("\n");
		return answer.join("");
	};
	input.setRawMode(true);
	try {
		input.setEncoding("utf8");
		input.on("data", read);
		input.once("end", end);
		input.resume();
		return await work(ask);
	} finally {
		input.off("data", read);
		input.off("end", end);
		input.pause();
		input.setRawMode(false);
	}
}
