/** Resolve explicit revisions and closed visible conclusions ahead of the historical v11 collector. */
import {
	blankCount,
	displayedBlankList,
	displayValue,
	literalChoiceKeys,
	literalFillValues,
} from "./answer-display.ts";
import { normalizeWidthTrim } from "./normalization.ts";
import {
	analyzeCompletionV10,
	analyzeCompletionV11,
	normalizeChoiceDisplayText,
	type PhaseBResult,
	phaseBCandidateOf,
	RECOVERY_VERSION_V10,
	RECOVERY_VERSION_V11,
	type RecoveryOutcomeV8,
	type V8Evidence,
	verifyPhaseBSubmission,
} from "./recovery-v8.ts";
import type { BlindQuestion, ParsedCompletion, TextProtocol } from "./types.ts";

export const RECOVERY_VERSION_V12 = "text-recover-v12";
export const RECOVERY_VERSION_V13 = "text-recover-v13";
export const RECOVERY_VERSION_V14 = "text-recover-v14";
export const RECOVERY_VERSION_V15 = "text-recover-v15";
type Revision = "v12" | "v13" | "v14";
type CompletionGate = { readonly partial?: boolean; readonly protocolErrors?: number };

type Claim = {
	start: number;
	end: number;
	payload: string;
	closed: boolean;
	final: boolean;
	displayed?: readonly string[];
};
const HEADER =
	/^(?:(?:因此|所以|故|综上(?:所述)?|由此可知|那么|thus|therefore)[，,、:：\s]*)?(?:(?:本题|此题|我(?:们)?)(?:会|的)?\s*)?(?:(?:(?:最终|最后|正确)?的?答案|正确的?选项|最终选择|最终正确的?选项|最终结论|最终输出|最终填写内容|结论|选择题(?=[:：]))|(?:final[ _]+)?(?:answer(?: selection)?|choice|decision)|correct\s+(?:answer|option)|故填|应填|填入)\s*(?:(?:应当|应该|应)?(?:是|为|有|选择|选(?!项))|is\b|[：:])\s*[:：]?\s*/iu;
const SELECT =
	/^(?:(?:因此|所以|故|综上(?:所述)?|因此可知|thus|therefore)[，,、:：\s]*)?(?:(?:本题|此题|我(?:们)?)(?:会|的)?\s*)?(?:(?:最终|最后|应该|应当|应|就|决定)*(?:选择(?!题)|选(?!项|择|举|用|出|定|取|手|拔))(?:的是|为)?|(?:I\s+(?:(?:would|will)\s+)?)?(?:choose|select|pick)\b)\s*[:：]?\s*/iu;
const REVISE =
	/(?:^|[。；;！!，,\n]|[.]\s+)\s*(?:\*\*)?(?:(?:现在|我|答案)?(?:更正|纠正|修正|改正)(?:一下|为)?(?=[:：,，\s*]|最终|答案|$)|(?:但|我)?(?:最终)?改(?:为|成|选)|不对[，,]\s*(?:应该|应当|应)?选|correction\b|I\s+(?:change|revise)\s+my\s+answer\s+to\b)\s*[:：,，]?\s*(?:\*\*)?\s*/giu;
const RETRACTION =
	/(?:撤回|撤销|作废|取消提交|忽略(?:上|前|此)|刚才(?:说|选)?错|(?:答案|回答|结论)(?:是|存在)?有误|不对了|我错了|推翻(?:上述|前述|答案)|retract\b|withdraw\b|disregard\b)/iu;
const DOUBT =
	/(?:未确认|未完成|暂无|我不会|无法给出|推理到|以上步骤|不确定|无法(?:判断|确定|作答|回答)|不知道|不作答|放弃作答|未确定|尚未|不能确定|也许|可能(?:是|为|不|选)|有可能|或许|大概|猜测|我猜|暂定|暂选|待定|还需|重新考虑|等等|(?<!\p{L})(?:maybe|if|probably|perhaps|guess|wait|unsure|not sure|not certain|undetermined)\b)/iu;
const EXAMPLE = /(?:示例|样例|例子|举例|比如|例如|假设|假如|如果|假定|仅供参考|引用|草稿|for\s+example|\bexample\b)/iu;
const NEGATED =
	/(?:不是(?:我的)?(?:最终|正确)?答案|不是\s*[A-Z]\b|并非|不正确|答案错误|不能选|不应选|不要选|不成立|不是选项|(?:选项\s*)?[A-Z]\s*(?:是)?(?:不对|错误|是错的|错了)|\b(?:not|wrong|incorrect)\b)/iu;
const ALTERNATIVE = /(?:或(?:者)?|二选一|\bor\b)/iu;
const EXPLANATION =
	/[，,。；;]\s*(?:因为|由于|理由(?:是|为)?|原因(?:是|为)?|解析|解释|说明|分析|依据|根据|由题意|because\b|explanation\b)/iu;
const CONTEXT_CUE =
	/(?:示例|样例|例子|举例|例如|比如|格式示范|仅供参考|引用|草稿|example|for example|撤回以下答案|撤销|以下作废|如果.{0,30}可以写|^假设|^假如|^如果)[：:。.\s*]*$/iu;
// The following heading scopes bare values, fenced JSON and even apparent corrections inside the example.
const EXAMPLE_HEADING =
	/^[\t >#*_]*(?:(?:(?:here is|below is|this is)\s+)?(?:an?\s+)?(?:sample|example|illustrative|hypothetical|draft|mock)\s+(?:final\s+)?(?:answer|response|submission)|(?:以下是|下面是|仅供参考的|这是一个)?(?:示例|样例|示范|范例|假设)(?:作答|答案|回答|输出))[\t *_]*[：:]/imu;
const AFTERTHOUGHT =
	/(?:还要选|(?:实际上|其实)(?:我)?(?:选|不是)|不[，,]\s*应(?:该|当)?是|changed my mind|不是(?:我的)?(?:最终|正确)?答案|以上只是|我撤回|应改为)/iu;
const INCOMPLETE_FILL =
	/(?:未完成|未作答|暂无|推理到这里|以上步骤|我不会|未给出|尚未|无从判断|(?<!\*)[+*/^-]\s*$|\\(?:d?frac|tfrac)\s*\{[^{}]*\}\s*$)/iu;
const DISPLAY = /^(?:\$\$|\\\[|\\\(|\\(?:boxed|fbox)\s*\{|\*\*|__|`|\$)/u;

function evidence(content: string, start: number, end: number, source: string): V8Evidence {
	return {
		channel: "content",
		source,
		span: { start, end },
		line: content.slice(0, start).split("\n").length,
		rules: [source],
		excerpt: content.slice(start, end).slice(0, 280),
	};
}

function blocked(detail: string, items: readonly V8Evidence[] = []): RecoveryOutcomeV8 {
	return { status: "parse_error", detail, evidence: items };
}

function markerAt(
	raw: string,
	kind: BlindQuestion["question_type"],
	version: Revision = "v12",
): { payload: string; final: boolean } | null {
	const text = raw
		.trim()
		.replace(/^(?:(?:#{2,6}|>|[-*])\s+)+/u, "")
		.replace(/^(?:the|my)\s+(?=(?:final\s+)?(?:answer|choice|decision)\b)/iu, "")
		.replace(/^(?:我认为|我觉得|在我看来)[，,\s]*/u, "")
		.replace(/^(?:\*\*|__)(?=(?:我的|最终|最后|正确)?(?:答案|最终答案)(?:是|为|选))/u, "");
	let heading = text
		.replace(/^(\*\*|__)((?:最终|最后|正确)?(?:选择|答案|结论)|answer selection)\1\s*[:：]\s*/iu, "$2：")
		.replace(/^(\*\*|__)([^*\n_]{1,25})\1\s*[:：]?\s*/u, (_whole, _mark: string, title: string) =>
			/(?:答案|结论|answer|choice|应填|故填|最终填写内容)/iu.test(title)
				? /[:：].+/u.test(title)
					? title
					: `${title.trim().replace(/[:：]$/u, "")}：`
				: _whole,
		);
	if (version !== "v12") {
		// Only normalize a label at the start of a declaration. Keep the right-hand side byte-for-byte.
		heading = heading.replace(/^参考答案(?=\s*[：:为是])/u, "答案");
		if (kind === "fill_blank") {
			heading = heading.replace(
				/^((?:(?:故|因此|所以|综上所述)[，, \t]*)?(?:最终|最后|正确)?)(?:填空(?:题|后)?的?|应填的|所填的|填写的)答案(?=\s*(?:[：:为是]|$))/u,
				"$1答案",
			);
		}
	}
	if (version === "v14" && kind !== "fill_blank") {
		heading = heading.replace(
			/^(?:(?:最终|本题|我)?(?:所选(?:择)?的?|选择的)?选项的?字母|所选选项)(?=\s*[:：是为])/u,
			"答案",
		);
	}
	if (/^(?:最终|最后|正确)?(?:答案|结论)$/u.test(heading)) return { payload: "", final: /最终|最后/u.test(heading) };
	const front = HEADER.exec(heading) ?? (kind === "fill_blank" ? null : SELECT.exec(heading));
	if (front) return { payload: heading.slice(front[0].length).trim(), final: /(?:最终|最后|final)/iu.test(front[0]) };
	if (kind !== "fill_blank") {
		const suffix =
			/^(?:选项\s*)?([A-Za-zＡ-Ｚａ-ｚ])\s*(?:选项)?\s*(?:是(?:唯一)?正确的?(?:答案|选项)|is (?:the )?correct (?:answer|option))[。.．]?$/iu.exec(
				heading,
			);
		if (suffix) return { payload: suffix[1], final: false };
	}
	return null;
}

function collectClaims(
	text: string,
	offset: number,
	question: BlindQuestion,
	revised: boolean,
	version: Revision,
): Claim[] {
	const claims: Claim[] = [];
	// Split only at sentence boundaries, never inside decimals, labels, ordered lists or TeX fractions.
	const boundaries =
		/(?:[。\n！!]|[.．](?=\s|$)|[；;，,](?=\s*(?:最终答案|答案|我选|正确答案|final[ _]answer|answer)))/giu;
	let start = 0;
	let pending: number | null = null;
	for (const boundary of [...text.matchAll(boundaries), { index: text.length, 0: "" }]) {
		const end = boundary.index;
		const raw = text.slice(start, end);
		const originalStart = offset + start;
		start = end + 1;
		if (!raw.trim()) continue;
		if (
			pending !== null &&
			question.question_type !== "fill_blank" &&
			/^(?:选择题)?请写出所选选项的字母[。；;]?\s*$/u.test(raw.trim())
		)
			continue;
		if (boundary[0] === "." && /^\s*[A-Z]$/u.test(raw) && /^\s+[×√✗✓]/u.test(text.slice(start))) {
			pending = null;
			continue;
		}
		const parsed = markerAt(raw, question.question_type, version);
		if (version === "v14" && question.question_type === "fill_blank") {
			const list =
				/^(?:(?:所以|故|因此)[，,\s]*)?(?:最终|最后)?(?:[一二两三四五六七八九十\d]+个空|各空|答案)(?:分别|依次)(?:是|为)\s*[:：]?\s*(.+)$/u.exec(
					raw.trim(),
				);
			const payload = list?.[1] ?? parsed?.payload;
			const displayed = payload ? displayedBlankList(question, payload) : null;
			if (displayed && payload) {
				claims.push({
					start: pending ?? originalStart,
					end: offset + end,
					payload,
					displayed,
					closed: true,
					final: true,
				});
				pending = null;
				continue;
			}
		}
		if (!parsed && pending === null && !(revised && claims.length === 0 && originalStart === offset)) continue;
		let payload = (parsed?.payload ?? raw.trim())
			.split(EXPLANATION, 1)[0]
			.trim()
			.replace(/[（(](?:理由见上|原因见上|解析见上)[)）]$/u, "")
			.trim();
		const claimStart = pending ?? originalStart;
		if (pending !== null && question.question_type === "fill_blank") {
			const labeled = /^(?:(?:因式分解|化简|计算|运算)(?:后)?的?)?结果(?:是|为)\s*[:：]?\s*(.+)$/u.exec(payload);
			if (labeled && DISPLAY.test(labeled[1])) payload = labeled[1];
		}
		if (/^[*]{2}[A-Z]$/u.test(payload) && boundary[0] === "." && /^[^。\n]*\*\*/u.test(text.slice(start)))
			payload = payload.slice(2);
		// "结论" is often a paragraph heading inside per-option analysis. Only a self-contained value is a claim.
		const prefix = text.slice(claimStart - offset, originalStart - offset + raw.length - payload.length);
		if (
			payload &&
			/结论/u.test(prefix) &&
			(question.question_type === "fill_blank"
				? !literalFillValues(question, payload)
				: !literalChoiceKeys(question, payload))
		) {
			pending = null;
			continue;
		}
		if (!payload && parsed) {
			pending = originalStart;
			continue;
		}
		claims.push({
			start: pending ?? originalStart,
			end: offset + end,
			payload,
			closed:
				/[。．.!！\n]/u.test(boundary[0]) ||
				/[\]}]$/u.test(payload) ||
				(DISPLAY.test(payload) && displayValue(payload) !== null),
			final: parsed?.final ?? false,
		});
		pending = null;
	}
	if (pending !== null)
		claims.push({ start: pending, end: offset + text.length, payload: "", closed: false, final: true });
	return claims;
}

function literalClaim(q: BlindQuestion, claim: Claim): readonly string[] | null {
	if (claim.displayed) return claim.displayed;
	const raw = claim.payload.replace(/^选项\s*[:：]\s*/u, "");
	if (!raw || /[?？]/u.test(raw) || ALTERNATIVE.test(raw)) return null;
	if (raw.startsWith("[")) {
		// Keep lossless numeric JSON parsing in v11. Never coerce numbers through JS floats here.
		let array: unknown;
		try {
			array = JSON.parse(raw);
		} catch {
			return null;
		}
		if (
			!Array.isArray(array) ||
			!array.length ||
			!array.every((value): value is string => typeof value === "string" && !!value.trim())
		)
			return null;
		if (q.question_type !== "fill_blank") {
			if (!array.every((key) => /^[A-Za-zＡ-Ｚａ-ｚ]$/u.test(key))) return null;
			return literalChoiceKeys(q, array.join("、"));
		}
		if (blankCount(q) > 0 && array.length !== blankCount(q)) return null;
		if (array.some((value) => /[\u0000-\u001F]/u.test(value))) return null;
		const values = array.map(displayValue);
		return values.every((value): value is string => !!value) ? values : null;
	}
	return q.question_type === "fill_blank" ? literalFillValues(q, raw) : literalChoiceKeys(q, raw);
}

const PRIOR_CONCLUSION = "another conclusion precedes the transcription candidate";

function safeLegacyCandidate(
	question: BlindQuestion,
	completion: ParsedCompletion,
	outcome: RecoveryOutcomeV8,
): RecoveryOutcomeV8 {
	const candidate = phaseBCandidateOf(outcome);
	if (!candidate) return outcome;
	const beforeSpan = completion.content.slice(0, candidate.span.start);
	const prior = beforeSpan
		.split(/\r?\n/u)
		.some(
			(line) =>
				markerAt(line, question.question_type)?.payload || /(?:答案|各空|个空)(?:分别|依次)(?:是|为)/u.test(line),
		);
	if (prior) return blocked(PRIOR_CONCLUSION, outcome.evidence);
	const span = completion.content.slice(candidate.span.start, candidate.span.end);
	const after = completion.content.slice(candidate.span.end).trim();
	const before = completion.content.slice(0, candidate.span.start).trimEnd().split("\n").at(-1) ?? "";
	if (
		candidate.channel !== "content" ||
		!span.trim() ||
		after ||
		EXAMPLE.test(before) ||
		RETRACTION.test(before) ||
		[EXAMPLE, RETRACTION, DOUBT, NEGATED, ALTERNATIVE, /[?？]/u].some((re) => re.test(span)) ||
		(question.question_type !== "fill_blank" &&
			[...normalizeWidthTrim(span).matchAll(/(?<![A-Za-z])[A-Z](?![A-Za-z])/gu)].some(
				(hit) => !Object.hasOwn(question.choices, hit[0]),
			))
	) {
		return blocked("candidate is not a unique, unretracted visible conclusion", outcome.evidence);
	}
	return outcome;
}

function crossCheckChoice(question: BlindQuestion, completion: ParsedCompletion): RecoveryOutcomeV8 {
	const filtered = completion.content.replace(
		/^[ \t]*(?:[-*][ \t]+)?(?:\*\*)?结论(?:\*\*)?[：:][ \t]*(?:\*\*)?(?:选项[ \t]*)?[A-Z][ \t]*(?:选项)?[ \t]*(?:是)?(?:正确|错误)的?(?:\*\*)?[。.]?(?:\*\*)?[ \t]*$/gmu,
		(line) => " ".repeat(line.length),
	);
	return analyzeCompletionV11(
		question,
		filtered === completion.content ? completion : { ...completion, content: filtered },
	);
}

/** Preserve original offsets, channels, completion reason and ambiguity. Only explicit corrections supersede claims. */
function analyzeDeclarations(
	version: Revision,
	question: BlindQuestion,
	completion: ParsedCompletion,
	gate?: CompletionGate,
): RecoveryOutcomeV8 {
	const original = completion.content;
	const interrupted = gate?.partial === true || completion.finishReason === "length";
	if (gate?.protocolErrors || /�/u.test(original)) return blocked("stream contains damaged or missing frames");
	if (
		!["stop", "tool_calls", "length", "unknown"].includes(completion.finishReason) ||
		(completion.finishReason === "unknown" && !interrupted)
	)
		return analyzeCompletionV11(question, completion, gate);
	const incomplete: RecoveryOutcomeV8 = {
		status: "truncated",
		truncated: true,
		evidence: [],
		detail: "partial or length-limited response has no closed, unambiguous visible final answer",
	};
	if (interrupted && (completion.toolCalls.length || !original.trim())) return incomplete;
	// Some templates put <think> in content. Do not allow intermediate claims to vote or leak into B.
	const hidden = /^(?:(?:\s*<think>)?[\s\S]*?<\/think>\s*)/iu.exec(original);
	const visibleStart = hidden?.[0].length ?? 0;
	const visible = original.slice(visibleStart);
	if (/<\/?think>/iu.test(visible) || (hidden && !visible.trim()))
		return blocked("unclosed or empty visible thinking boundary");
	const example = version !== "v12" ? EXAMPLE_HEADING.exec(visible) : null;
	if (example)
		return blocked("illustrative answer block", [
			evidence(original, visibleStart + example.index, original.length, "v13_example_heading"),
		]);
	if (version !== "v12" && !visible.trim() && EXAMPLE_HEADING.test(completion.reasoningContent ?? ""))
		return blocked("example in reasoning is not a submission");
	const revisions = [...visible.matchAll(REVISE)].filter((match) => {
		const follow = visible.slice(match.index + match[0].length);
		// A model may revise a step ("修正思路") without withdrawing its submission.
		return (
			!follow.trim() ||
			/(?:改为|改成|改选)/u.test(match[0]) ||
			/^(?:\*\*|__|[:：]\s*)?(?:最终|正确|最后|答案|选择|我选|应选|final|answer|[A-ZＡ-Ｚ](?![a-z])|[+\-−\d\\[])/iu.test(
				follow,
			) ||
			/(?:答案|final[ _]answer|我选)/iu.test(visible.slice(Math.max(0, match.index - 70), match.index))
		);
	});
	const revision = revisions.at(-1);
	const offset = visibleStart + (revision ? revision.index + revision[0].length : 0);
	const text = original.slice(offset);
	const revised = !!revision;
	const revisionEvidence = revision
		? [evidence(original, visibleStart + revision.index, offset, "v12_explicit_correction")]
		: [];
	if (
		revision &&
		(/(?:示例|样例|例如|example|假设|如果)/iu.test(
			visible.slice(0, revision.index).trimEnd().split("\n").at(-1) ?? "",
		) ||
			!text.trim() ||
			completion.toolCalls.length)
	)
		return blocked("no independently usable correction", revisionEvidence);
	const legacy = () => analyzeCompletionV11(question, completion, gate);
	if (/```/u.test(visible)) {
		if (
			interrupted ||
			revised ||
			visible.split("```").length % 2 === 0 ||
			/```(?:python|js|ts|bash|sh)\b/iu.test(visible)
		)
			return blocked("incomplete or non-answer fence");
		return safeLegacyCandidate(question, completion, legacy());
	}
	const allClaims = collectClaims(text, offset, question, revised, version);
	const claims = allClaims.filter((claim, i) => {
		if (i < allClaims.length - 1 && /[?？]$/u.test(claim.payload)) return false;
		if (i < allClaims.length - 1 && /(?:填空题的答案通常|直接填入表达式|填空题请按空位)/u.test(claim.payload))
			return false;
		if (question.question_type === "fill_blank" || i === allClaims.length - 1 || literalClaim(question, claim))
			return true;
		// Analytical headings and descriptions are not declarations, but short malformed key lists still veto.
		return /^[\s[\]"'A-ZＡ-Ｚa-zａ-ｚ*_$、，,和与及或?？]+$/u.test(claim.payload) && claim.payload.length < 32;
	});
	if (
		question.question_type === "fill_blank" &&
		!claims.length &&
		DISPLAY.test(text.trim()) &&
		!text.trim().startsWith("```") &&
		!interrupted &&
		!revision &&
		!completion.toolCalls.length
	) {
		const payload = text
			.trim()
			.replace(/[。．]$/u, "")
			.trim();
		if (displayValue(payload) !== null)
			claims.push({ start: offset, end: original.length, payload, closed: true, final: false });
	}
	const displayTail =
		/(?:^|\n)([ \t]*(?:\\\[[\s\S]{1,260}?\\\]|\$\$[^$]{1,260}\$\$|\\boxed\{[^\n]{1,240}\})[ \t]*)[。．]?\s*$/u.exec(
			text,
		);
	if (displayTail && (claims.length === 0 || claims.at(-1)?.payload === "\\[" || claims.at(-1)?.payload === "$$")) {
		const payload = displayTail[1].trim();
		const start = offset + displayTail.index;
		const prior = claims.at(-1);
		const standalone = start === offset || /\\boxed\{/u.test(payload);
		if ((standalone || prior) && (!interrupted || prior) && displayValue(payload) !== null) {
			if (prior) claims.pop();
			claims.push({ start: prior?.start ?? start, end: original.length, payload, closed: true, final: true });
		}
	}
	const first = claims[0];
	if (!first) {
		if (interrupted) return incomplete;
		if (revised || hidden)
			return blocked("no visible final declaration after revision or thinking boundary", revisionEvidence);
		const result = legacy();
		if (
			result.status === "valid" &&
			(RETRACTION.test(visible.slice(-60)) ||
				(question.question_type === "fill_blank" && result.prediction.some((p) => INCOMPLETE_FILL.test(p))) ||
				/(?:不对|更正|改为|修正|不确定|[?？])\s*[。.!！]?\s*$/iu.test(visible))
		)
			return blocked("withdrawn or questioned declaration", result.evidence);
		return safeLegacyCandidate(question, completion, result);
	}
	const items = [
		...revisionEvidence,
		...claims.map((c) => evidence(original, c.start, c.end, "v12_visible_declaration")),
	];
	const tail = original.slice(claims[claims.length - 1].start);
	const finalContext = tail.split(
		/\n\s*(?:#{2,6}\s*)?(?:\*{1,2})?[（(]?(?:解析|解答过程|分析过程|推导过程|解题过程|step.by.step|analysis)[:：*\s]/iu,
		1,
	)[0];
	const previous =
		original
			.slice(offset, claims[claims.length - 1].start)
			.trimEnd()
			.split("\n")
			.at(-1) ?? "";
	const uncertain =
		claims.some(
			(c) =>
				ALTERNATIVE.test(c.payload) ||
				(question.question_type !== "fill_blank" && /[A-Z]\s*[/|]\s*[A-Z]/iu.test(c.payload)) ||
				(question.question_type === "fill_blank" && INCOMPLETE_FILL.test(displayValue(c.payload) ?? c.payload)),
		) || /[?？]/u.test(claims[claims.length - 1].payload);
	if (
		uncertain ||
		AFTERTHOUGHT.test(tail) ||
		RETRACTION.test(tail) ||
		CONTEXT_CUE.test(previous) ||
		/(?:如果|假如|假设|例如|举例|示例|可能|也许|\bif\b|\bexample\b)[^。!！\n]*[，,]\s*$/iu.test(previous) ||
		[
			DOUBT,
			NEGATED,
			EXAMPLE,
			RETRACTION,
			/(?:更正|改为|改成|修正|不对|重新检查|再想想|重新判断|\bcorrection\b)/iu,
		].some((re) => re.test(finalContext))
	) {
		if (/^(?:最终)?答案[:：]\s*(?:无法确定|不知道|不作答|无法作答)[。.]?$/u.test(tail.trim()))
			return { status: "missing_prediction", detail: "explicit abstention", evidence: items };
		return blocked("ambiguous, negated, illustrative or withdrawn answer", items);
	}
	if (completion.toolCalls.length || completion.finishReason === "tool_calls") return legacy();
	const values = claims.map((c) => literalClaim(question, c));
	const last = claims[claims.length - 1];
	const prediction = values[0];
	if (prediction && question.question_type !== "fill_blank") {
		for (const claim of claims) {
			const rest = original.slice(claim.end);
			const labelContinuation = /^[.．][ \t]*([^\r\n。]+)(?:。|\n|$)/u.exec(rest);
			if (
				labelContinuation &&
				prediction.length === 1 &&
				!/^(?:理由|解析|原因|解释|因为|because\b|the\s+|my\s+|I\s+)/iu.test(labelContinuation[1])
			) {
				const option = normalizeChoiceDisplayText(question.choices[prediction[0]]);
				const annotated = normalizeChoiceDisplayText(labelContinuation[1].replace(/\*\*$/u, ""));
				if (annotated !== option && !markerAt(labelContinuation[1], question.question_type))
					return blocked("label and option text do not match", items);
			}
		}
	}
	if (prediction && original.slice(last.end).trim()) {
		const trailing = original
			.slice(last.end)
			.trim()
			.replace(/^[.。．!！]\s*/u, "")
			.trim();
		for (const line of trailing.split(/\r?\n/u)) {
			const bare = line.trim();
			if (!bare) continue;
			const explicitOther =
				bare.startsWith("[") ||
				(question.question_type !== "fill_blank" && /^(?:\*\*)?[A-Z](?:[、,A-Z ]*[A-Z])?(?:\*\*)?$/u.test(bare));
			if (!explicitOther) continue;
			const other = literalClaim(question, { ...last, displayed: undefined, payload: bare });
			if (!other || JSON.stringify(other) !== JSON.stringify(prediction))
				return blocked("trailing submission conflicts with declaration", items);
		}
	}
	if (!prediction || values.some((v) => !v)) {
		if (interrupted) return incomplete;
		if (revised || hidden || !last.payload) return blocked("unresolved final declaration", items);
		if (claims.length > 1) {
			const old = legacy();
			if (
				old.status === "valid" &&
				values.every((v, index) =>
					v ? JSON.stringify(v) === JSON.stringify(old.prediction) : claims[index].payload.length > 10,
				)
			)
				return old;
			return blocked("unresolved final declaration", items);
		}
		const fallback = legacy();
		if (
			fallback.status === "valid" &&
			fallback.rules.some((rule) => /sentence_terminal_value|suffix_sentence/u.test(rule))
		)
			return fallback;
		if (
			/(?:\\boxed|\\fbox|\$|\\\[|\\\(|\*\*|__)/u.test(first.payload) &&
			displayValue(first.payload) === null &&
			question.question_type === "fill_blank" &&
			!/^\[/u.test(first.payload)
		)
			return blocked("incomplete or ambiguous display", items);
		if (
			fallback.status === "valid" &&
			/(?:[?？]|或|不正确|(?:^|[、，,和与])\s*[A-Z]\s*(?:和|与|及|、|,|，)\s*$)/u.test(first.payload)
		)
			return blocked("unsupported answer suffix", items);
		return safeLegacyCandidate(question, completion, fallback);
	}
	if (values.some((v) => JSON.stringify(v) !== JSON.stringify(prediction)))
		return { status: "conflict", detail: "incompatible final declarations without a correction", evidence: items };
	if (interrupted) {
		const suffix = original.slice(last.end);
		const completeKey =
			last.final && question.question_type === "single_choice" && /^[A-Za-zＡ-Ｚａ-ｚ]$/u.test(last.payload);
		if (
			(!last.closed && !completeKey) ||
			(question.question_type === "fill_blank" && /^\d/u.test(last.payload) && suffix.trim() === ".") ||
			!/^([。!！.．\s]*|[。．.]\s*(?:解释|解析|说明|理由)[:：][^?？]*)$/u.test(suffix) ||
			EXPLANATION.test(original.slice(last.start, last.end))
		)
			return incomplete;
	}
	if (!revised && !interrupted && !hidden) {
		// Local per-option judgments are not a submitted set. Remove only those lines, retaining offsets.
		// Never assemble an answer from these judgments: the model must also state its own full set.
		const old = question.question_type === "multiple_choice" ? crossCheckChoice(question, completion) : legacy();
		if (
			old.status === "conflict" ||
			(old.status === "invalid_format" &&
				claims.length === 1 &&
				question.question_type !== "fill_blank" &&
				!/\\(?:boxed|text)|选项/u.test(last.payload) &&
				!(question.question_type === "multiple_choice" && prediction.length > 1 && /[、,，]/u.test(last.payload)))
		)
			return old;
		if (
			old.status === "valid" &&
			JSON.stringify(old.prediction) === JSON.stringify(prediction) &&
			old.evidence.length > 0
		)
			return old;
		// Keep established question-bound unit/left-hand-side handling and veto a second, independent submission.
		if (
			old.status === "valid" &&
			old.rules.some((rule) => /suffix_unit|question_matched_rhs|md_blockquote/u.test(rule))
		)
			return old;
		if (
			old.status === "valid" &&
			question.question_type !== "fill_blank" &&
			JSON.stringify(old.prediction) !== JSON.stringify(prediction)
		)
			return { status: "conflict", detail: "other declarations disagree", evidence: [...items, ...old.evidence] };
	}
	const source = interrupted
		? "v12_closed_interrupted"
		: revised
			? "v12_corrected"
			: last.displayed
				? "v14_displayed_blank_list"
				: "v12_visible_declaration";
	return {
		status: "valid",
		source,
		channel: "content",
		prediction,
		rawPrediction: last.payload,
		legacyPreserved: false,
		recoveredFromReasoning: false,
		rules: [source, ...(revised ? ["v12_explicit_correction"] : [])],
		evidence: items,
	};
}

/** Keep the first streaming reliability pilots readable with their recorded declaration grammar. */
export function analyzeCompletionV12(
	question: BlindQuestion,
	completion: ParsedCompletion,
	gate?: CompletionGate,
): RecoveryOutcomeV8 {
	return analyzeDeclarations("v12", question, completion, gate);
}

/** Also recognize explicit fill labels and exclude bilingual sample-answer blocks. */
export function analyzeCompletionV13(
	question: BlindQuestion,
	completion: ParsedCompletion,
	gate?: CompletionGate,
): RecoveryOutcomeV8 {
	return analyzeDeclarations("v13", question, completion, gate);
}

/** Resolve marked option letters and explicitly grouped blanks, keeping previous seals on their own grammar. */
export function analyzeCompletionV14(
	question: BlindQuestion,
	completion: ParsedCompletion,
	gate?: CompletionGate,
): RecoveryOutcomeV8 {
	return analyzeDeclarations("v14", question, completion, gate);
}

const ORDERED_LIST =
	/(?:最终|最后)?(?:[一二两三四五六七八九十\d]+个空|各空|答案)(?:分别|依次)(?:是|为)\s*[:：]?\s*(.+)$/u;
const NUMBER_TOKEN = /^[+\-−]?(?:\d+(?:\.\d+)?|\.\d+)(?:[eE][+-]?\d+)?$/u;

function explicitNumbers(text: string, count: number): string[] | null {
	const parts = text.split(/\s*(?:、|和|与|以及|,|，|;|；)\s*/u);
	return parts.length === count && parts.every((p) => NUMBER_TOKEN.test(p)) ? parts : null;
}

/** Repeated declarations must reproduce the entire ordered list. A quoted format is not an earlier submission. */
function corroboratedList(question: BlindQuestion, content: string): RecoveryOutcomeV8 | null {
	const count = blankCount(question);
	if (
		count < 2 ||
		count > 16 ||
		[EXAMPLE, DOUBT, NEGATED, RETRACTION, AFTERTHOUGHT, ALTERNATIVE, /[?？]|更正|改为|修正|```/u].some((r) =>
			r.test(content),
		)
	)
		return null;
	const lines = Array.from(content.matchAll(/[^\r\n]+/gu)).filter((m) => m[0].trim());
	const last = lines.at(-1);
	if (!last) return null;
	const raw = last[0]
		.trim()
		.replace(/[。．.]$/u, "")
		.trim();
	const line = raw.replace(/^(?:[-*]\s+)?第[一二三四五六七八九十\d]+行(?:（填空）|\(填空\))?[:：]\s*/u, "");
	const marker = ORDERED_LIST.exec(line);
	const heading = lines.at(-2)?.[0].trim() ?? "";
	const bare = /^(?:提交格式|最终答案|最终提交)[:：]$/u.test(heading);
	if (!(marker?.index === 0 || bare)) return null;
	const values = explicitNumbers(marker?.[1] ?? line, count);
	if (!values) return null;
	const proof: V8Evidence[] = [];
	const slots = new Set<number>();
	const same = (other: string[] | null) => other?.every((value, i) => value === values[i]);
	for (const row of lines.slice(0, -1)) {
		const full = row[0]
			.trim()
			.replace(/[。．.]$/u, "")
			.trim();
		// Ignore only quoted, non-numeric instructions. Never skip a quoted competing numeric answer.
		const text = /(?:题目|要求|格式|语序)/u.test(full) ? full.replace(/[“"「][^“”"「」\d\n]*[”"」]/gu, "") : full;
		let matches = false;
		const list = ORDERED_LIST.exec(text);
		if (list) {
			if (!same(explicitNumbers(list[1], count))) return null;
			matches = true;
		} else if (/(?:最终|正确|最后)?答案\s*(?:[：:]|应?为|是)\s*\S|FINAL_ANSWER\s*:/iu.test(text)) return null;
		const slot =
			/第([一二三四五六七八九十\d]+)个?空(?:（[^（）]*）|\([^()]*\))?\s*(?:应?填(?:入)?|为|是)\s*[:：]?\s*(.+)$/u.exec(
				text,
			);
		if (slot) {
			const index = /^\d+$/u.test(slot[1]) ? Number(slot[1]) - 1 : "一二三四五六七八九十".indexOf(slot[1]);
			const token = displayValue(slot[2].replace(/^["“]([^"”]+)["”]$/u, "$1"));
			if (index < 0 || index >= count || token !== values[index]) return null;
			slots.add(index);
			matches = true;
		}
		// A complete assignment list can confirm an explicit final list, but can never supply one.
		const assignments = text.replace(/^(?:[-*]\s+)?(?:因此|故|所以|即)[，,\s]*/u, "").split(/[，,；;]/u);
		if (assignments.length === count && assignments.every((part) => /^\s*[a-z]\s*=\s*\S+$/iu.test(part))) {
			if (!same(assignments.map((part) => part.slice(part.indexOf("=") + 1).trim()))) return null;
			matches = true;
		}
		if (matches) proof.push(evidence(content, row.index, row.index + row[0].length, "v15_prior_values"));
	}
	if (!proof.length || (slots.size && slots.size !== count)) return null;
	const source = "v15_repeated_ordered_values";
	proof.push(evidence(content, last.index, last.index + last[0].length, source));
	return {
		status: "valid",
		source,
		channel: "content",
		prediction: values,
		rawPrediction: raw,
		recoveredFromReasoning: false,
		rules: [source, "v15_prior_values"],
		evidence: proof,
		legacyPreserved: false,
	};
}

/** Restrict the fallback to normal, visible, previously blocked multi-blank conclusions. */
export function analyzeCompletionV15(
	question: BlindQuestion,
	completion: ParsedCompletion,
	gate?: CompletionGate,
): RecoveryOutcomeV8 {
	const prior = analyzeCompletionV14(question, completion, gate);
	if (
		question.question_type !== "fill_blank" ||
		blankCount(question) < 2 ||
		completion.finishReason !== "stop" ||
		completion.toolCalls.length ||
		gate?.partial ||
		gate?.protocolErrors ||
		/<\/?think>/iu.test(completion.content)
	)
		return prior;
	if (prior.status === "valid") {
		const last =
			completion.content
				.trim()
				.split(/\r?\n/u)
				.at(-1)
				?.trim()
				.replace(/[。．.]$/u, "") ?? "";
		const ordered = ORDERED_LIST.exec(last);
		if (ordered?.index === 0) {
			const declared = explicitNumbers(ordered[1], blankCount(question));
			if (declared && JSON.stringify(declared) !== JSON.stringify(prior.prediction))
				return blocked("conflicting ordered list after submission", prior.evidence);
		}
		if (prior.prediction.length === 1 && /^提交格式[:：]$/u.test(prior.prediction[0]))
			return (
				corroboratedList(question, completion.content) ??
				blocked("format heading without a corroborated submission")
			);
		return prior;
	}
	if (
		prior.status !== "parse_error" ||
		![PRIOR_CONCLUSION, "candidate is not a unique, unretracted visible conclusion"].includes(prior.detail) ||
		EXAMPLE_HEADING.test(completion.content)
	)
		return prior;
	return corroboratedList(question, completion.content) ?? prior;
}

/** Use the same collector when validating the persisted B request and making the live decision. */
export function collectorFor(protocol: Pick<TextProtocol, "recovery_version">): typeof analyzeCompletionV12 {
	switch (protocol.recovery_version) {
		case RECOVERY_VERSION_V10:
			return analyzeCompletionV10;
		case RECOVERY_VERSION_V11:
			return analyzeCompletionV11;
		case RECOVERY_VERSION_V12:
			return analyzeCompletionV12;
		case RECOVERY_VERSION_V13:
			return analyzeCompletionV13;
		case RECOVERY_VERSION_V14:
			return analyzeCompletionV14;
		case RECOVERY_VERSION_V15:
			return analyzeCompletionV15;
		default:
			throw new Error("Unknown streaming recovery version");
	}
}

/** Active V must account for the entire answer payload, even if it contains spaces, braces or units. */
export function verifyTranscription(input: Parameters<typeof verifyPhaseBSubmission>[0]): PhaseBResult {
	const verified = verifyPhaseBSubmission(input);
	if (verified.status !== "accepted") return verified;
	const candidate = phaseBCandidateOf(input.dOutcome);
	const reject: PhaseBResult = {
		status: "rejected",
		detail: "V: transcription must reproduce a complete visible final payload",
	};
	if (
		!candidate ||
		candidate.channel !== "content" ||
		input.phaseA.finishReason !== "stop" ||
		input.phaseA.toolCalls.length
	)
		return reject;
	const text = input.phaseA.content;
	const span = text.slice(candidate.span.start, candidate.span.end);
	if (
		span !== candidate.fragment ||
		text.slice(candidate.span.end).trim() ||
		[RETRACTION, EXAMPLE, NEGATED, DOUBT, ALTERNATIVE, /[?？]/u].some((re) => re.test(span))
	)
		return reject;
	const payload = span
		.trim()
		.replace(/[。．.]$/u, "")
		.replace(/[（(]\s*(?:详见解析|见上文|见解析|见上|如上所述)\s*[)）]$/u, "")
		.trim();
	const marked = markerAt(payload, input.question.question_type);
	if (candidate.kind === "choice") {
		const keys = marked && literalChoiceKeys(input.question, marked.payload);
		return keys && JSON.stringify(keys) === JSON.stringify(verified.prediction) ? verified : reject;
	}
	const count = blankCount(input.question);
	if (count !== verified.prediction.length) return reject;
	const list =
		/^(?:最终|最后)?(?:[一二两三四五六七八九十\d]+个空|各空|答案)?\s*(?:分别|依次)(?:是|为)\s*[:：]?\s*(.+)$/u.exec(
			payload,
		);
	// A bare paragraph is only eligible when it follows a short explicit end-of-analysis cue.
	if (
		candidate.rule === "v10_phase_b_standalone_value" &&
		count === 1 &&
		/^(?:推导|计算|解答)(?:过程)?(?:略|完毕|结束)[。.]?$/u.test(text.slice(0, candidate.span.start).trim()) &&
		literalFillValues(input.question, payload)?.[0] === verified.prediction[0]
	)
		return verified;
	const parts = list || marked ? (list?.[1] ?? marked?.payload ?? "").split(/\s*(?:和|与|以及|及|、|；|;)\s*/u) : [];
	if (
		parts.length !== count ||
		parts.some(
			(part, i) =>
				displayValue(part) !== verified.prediction[i] ||
				INCOMPLETE_FILL.test(part) ||
				/(?:详见|不是答案|未给出|过程|推理|选项|因为|没有答案|不回答|无法|待补)/u.test(part),
		)
	)
		return reject;
	return verified;
}
