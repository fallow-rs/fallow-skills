// Built from claude-mod/ in fallow-rs/fallow-skills. Do not edit; run `npm run build`.
/** The whole inspect run must fit in this budget, so a Read, Edit or Write never waits long. */
export declare const BUDGET_MS = 2000;
export interface RunResult {
    exitCode: number;
    stdout: string;
    isStdoutTruncated: boolean;
}
/** The two parts of `$` that the hook uses. */
export interface Host {
    process: {
        run: (argv: readonly string[], init: {
            timeoutMs: number;
        }) => Promise<RunResult>;
    };
    ui: {
        status: (text: string | undefined) => void;
    };
}
/** The input of a Read, Edit or Write call, as far as the hook reads it. */
export interface FileCall {
    file_path: string;
}
/** What a tool call resolved to, as far as the hook reads it. */
export interface Ran {
    deny?: string | undefined;
    isError?: true | undefined;
    context?: readonly string[] | undefined;
}
/** True when the hook should run fallow for this call: the tool answered, and the file is source. */
export declare const wantsFileView: (ran: Ran, path: string) => boolean;
/** The command that the hook runs. The CLI joins the static findings and the production data. */
export declare const inspectArgv: (path: string) => string[];
/** The compact text, or null for a failed start, a timeout, a non-zero exit or empty output. */
export declare const fileViewText: (result: RunResult | null) => string | null;
/** The status line entry for the compact text, or null when the text has no `fallow <path>` header. */
export declare const statusLineOf: (text: string) => string | null;
/** The tool result with the compact text added after the tool output, for the model to read. */
export declare const withFileView: <R extends Ran>(ran: R, text: string) => R;
