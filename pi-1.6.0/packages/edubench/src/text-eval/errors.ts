/** Shared fatal provider error type for text-run v1/v2 runners. */

export class TextRunFatalError extends Error {
	readonly httpStatus: number | null;
	constructor(message: string, httpStatus: number | null) {
		super(message);
		this.name = "TextRunFatalError";
		this.httpStatus = httpStatus;
	}
}
