import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import { setTimeout as delay } from "node:timers/promises";
import type { BlindQuestion, GoldRecord, ParsedCompletion, TextQuestionType } from "../src/text-eval/types.ts";

export function singleQuestion(id: string, overrides: Partial<BlindQuestion> = {}): BlindQuestion {
	return {
		id,
		school_stage: "高中",
		grade: 10,
		subject: "数学",
		question_type: "single_choice",
		question: "下列各数中，是质数的是（  ）。",
		choices: { A: "9", B: "10", C: "11", D: "12" },
		...overrides,
	};
}

export function multipleQuestion(id: string, overrides: Partial<BlindQuestion> = {}): BlindQuestion {
	return {
		id,
		school_stage: "初中",
		grade: 8,
		subject: "数学",
		question_type: "multiple_choice",
		question: "下列各数中，是偶数的有（  ）。",
		choices: { A: "2", B: "3", C: "4", D: "5" },
		...overrides,
	};
}

export function fillQuestion(id: string, overrides: Partial<BlindQuestion> = {}): BlindQuestion {
	return {
		id,
		school_stage: "初中",
		grade: null,
		subject: "数学",
		question_type: "fill_blank",
		question: "计算 1/2 + 0 = ______．",
		choices: {},
		...overrides,
	};
}

export function questionOfType(type: TextQuestionType, id: string): BlindQuestion {
	if (type === "single_choice") return singleQuestion(id);
	if (type === "multiple_choice") return multipleQuestion(id);
	return fillQuestion(id);
}

export function goldRecord(question: BlindQuestion, answers: readonly string[]): GoldRecord {
	return { id: question.id, question_type: question.question_type, answers };
}

export function blindText(questions: readonly BlindQuestion[]): string {
	return JSON.stringify(questions);
}

export function goldText(rows: readonly GoldRecord[]): string {
	return JSON.stringify(
		rows.map((row) => ({
			id: row.id,
			question_type: row.question_type,
			answers: row.answers,
			answer_text: row.answers,
		})),
	);
}

export function completionOf(input: {
	content?: string | null;
	reasoning_content?: string | null;
	tool_calls?: readonly unknown[];
	finish_reason?: string;
	usage?: unknown;
	system_fingerprint?: string;
}): Record<string, unknown> {
	const message: Record<string, unknown> = {
		role: "assistant",
		content: input.content === undefined ? null : input.content,
	};
	if (input.reasoning_content !== undefined && input.reasoning_content !== null) {
		message.reasoning_content = input.reasoning_content;
	}
	if (input.tool_calls !== undefined) message.tool_calls = input.tool_calls;
	return {
		id: "chatcmpl-fixture",
		object: "chat.completion",
		created: 1797553380,
		model: "fixture-model",
		system_fingerprint: input.system_fingerprint ?? "b11669-fixture",
		choices: [
			{
				index: 0,
				finish_reason: input.finish_reason ?? (input.tool_calls?.length ? "tool_calls" : "stop"),
				message,
			},
		],
		usage: input.usage ?? {
			prompt_tokens: 50,
			completion_tokens: 10,
			total_tokens: 60,
			completion_tokens_details: { reasoning_tokens: 0 },
		},
	};
}

export function toolCall(name: string, args: unknown): Record<string, unknown> {
	return {
		id: "call_fixture_1",
		type: "function",
		function: { name, arguments: JSON.stringify(args) },
	};
}

export function parsedCompletion(input: Parameters<typeof completionOf>[0]): ParsedCompletion {
	const raw = completionOf(input);
	const choice = (raw.choices as Record<string, unknown>[])[0];
	const message = choice.message as Record<string, unknown>;
	return {
		finishReason: choice.finish_reason as string,
		content: typeof message.content === "string" ? message.content : "",
		reasoningContent: typeof message.reasoning_content === "string" ? message.reasoning_content : null,
		toolCalls: Array.isArray(message.tool_calls) ? message.tool_calls : [],
		usage: raw.usage,
		systemFingerprint: "b11669-fixture",
		raw,
	};
}

export type MockHttpRequest = {
	readonly method: string;
	readonly url: string;
	readonly headers: Record<string, string | string[] | undefined>;
	readonly body: Record<string, unknown>;
	readonly rawBody: string;
	readonly index: number;
};

export type MockReply = {
	readonly status?: number;
	readonly body?: unknown;
	readonly rawBody?: string;
	readonly headers?: Readonly<Record<string, string>>;
	readonly delayMs?: number;
};

export type MockServer = {
	readonly baseUrl: string;
	readonly requests: MockHttpRequest[];
	readonly maxActive: number;
	readonly close: () => Promise<void>;
};

export async function startMockServer(
	handler: (request: MockHttpRequest) => MockReply | Promise<MockReply>,
): Promise<MockServer> {
	const requests: MockHttpRequest[] = [];
	let active = 0;
	let maxActive = 0;
	const server = createServer((request: IncomingMessage, response: ServerResponse) => {
		active++;
		maxActive = Math.max(maxActive, active);
		let released = false;
		const release = () => {
			if (!released) {
				released = true;
				active--;
			}
		};
		void handle(request, response)
			.catch(() => {
				if (!response.headersSent)
					response.writeHead(500, { "content-type": "application/json", connection: "close" });
				if (!response.writableEnded) response.end(JSON.stringify({ error: { message: "fixture failure" } }));
			})
			.finally(release);
	});
	async function handle(request: IncomingMessage, response: ServerResponse): Promise<void> {
		const path = request.url?.split("?")[0] ?? "";
		if (request.method !== "POST" || path !== "/v1/chat/completions") {
			response.writeHead(404, { connection: "close" }).end();
			return;
		}
		request.setEncoding("utf8");
		let rawBody = "";
		for await (const chunk of request) rawBody += chunk;
		const body = JSON.parse(rawBody) as Record<string, unknown>;
		const captured: MockHttpRequest = {
			method: request.method,
			url: request.url ?? "",
			headers: request.headers,
			body,
			rawBody,
			index: requests.length,
		};
		requests.push(captured);
		const reply = await handler(captured);
		if (reply.delayMs !== undefined) await delay(reply.delayMs);
		if (response.destroyed || response.writableEnded) return;
		const status = reply.status ?? 200;
		const payload = reply.rawBody ?? JSON.stringify(reply.body ?? {});
		response.writeHead(status, {
			"content-type": "application/json",
			connection: "close",
			...(reply.headers ?? {}),
		});
		response.end(payload);
	}
	await new Promise<void>((resolve, reject) => {
		server.once("error", reject);
		server.listen(0, "127.0.0.1", () => {
			server.removeListener("error", reject);
			resolve();
		});
	});
	const address = server.address();
	if (!address || typeof address === "string") throw new Error("No address for mock server");
	return {
		baseUrl: `http://127.0.0.1:${address.port}/v1`,
		requests,
		get maxActive() {
			return maxActive;
		},
		close: () =>
			new Promise<void>((resolve, reject) => {
				server.close((error) => (error ? reject(error) : resolve()));
				server.closeAllConnections();
			}),
	};
}
