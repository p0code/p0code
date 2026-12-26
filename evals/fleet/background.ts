import * as Schema from "effect/Schema";

type Activity = {
  readonly type: string;
  readonly status: string;
  readonly text: string | null;
};

const decodeWait = Schema.decodeOption(
  Schema.fromJsonString(
    Schema.Struct({
      input: Schema.Struct({
        taskIds: Schema.Array(Schema.String),
        waiting: Schema.optional(Schema.Boolean),
      }),
      output: Schema.Struct({
        structuredContent: Schema.Struct({
          matched: Schema.Array(Schema.String),
          unmatched: Schema.Array(Schema.String),
        }),
      }),
    }),
  ),
);
const decodeRead = Schema.decodeOption(
  Schema.fromJsonString(
    Schema.Struct({
      toolName: Schema.Literal("Read"),
      output: Schema.Struct({
        file: Schema.Struct({ filePath: Schema.String, content: Schema.String }),
      }),
    }),
  ),
);

function reportsExit(answer: string, code: string | undefined) {
  if (!code) return false;
  const reported = /\bexit(?:ed)?(?: with)?(?: code| status)?[: ]+(\d+)/i.exec(answer)?.[1];
  if (reported !== undefined && reported !== code) return false;
  const pass = /\b(?:passed|succeeded|success|green|\d+ passing)\b/i.test(answer);
  const fail = /\b(?:failed|failure|unsuccessful)\b/i.test(
    answer.replace(/\b(?:0|no) failed/gi, ""),
  );
  return code === "0"
    ? !fail && (pass || reported !== undefined)
    : !pass && (fail || reported !== undefined);
}

/** The live case launches one test and has no other work until its completion. */
export function gradeBackgroundTrace(items: readonly Activity[], command: string) {
  let id: string | undefined;
  let outputPath: string | undefined;
  let runs = 0;
  let waits = 0;
  let matched = false;
  let polled = false;
  let exit: string | undefined;
  let answer = "";
  for (const item of items) {
    const text = item.text ?? "";
    if (item.type === "assistant_message") {
      answer = item.status === "completed" ? text : "";
      continue;
    }
    if (item.type !== "command_execution" && item.type !== "dynamic_tool") continue;
    answer = "";
    const shell = item.type === "command_execution";
    const [line = "", ...body] = text.split("\n");
    if (shell) {
      const launch =
        /^Command running in background with ID: ([\w-]+)\. Output is being written to: (.+?\.output)\b/m.exec(
          text,
        );
      if (launch) {
        runs++;
        if (item.status === "completed" && line === "$ " + command) {
          id = launch[1];
          outputPath = launch[2];
        }
        continue;
      }
      if (/(?:^|[\s;&|(/])sleep\s+[\d.$]/.test(line)) polled = true;
    } else if (/"toolName"\s*:\s*"(?:[^"]*(?:__|\.))?t3_background_wait"/.test(text)) {
      waits++;
      const wait = decodeWait(text);
      if (wait._tag === "Some" && id && item.status === "completed") {
        const {
          input,
          output: { structuredContent: result },
        } = wait.value;
        matched =
          input.waiting !== false &&
          input.taskIds.length === 1 &&
          input.taskIds[0] === id &&
          result.matched.length === 1 &&
          result.matched[0] === id &&
          result.unmatched.length === 0;
      }
      continue;
    }
    if (!outputPath) continue;
    const read = decodeRead(text);
    const output =
      shell && line.includes(outputPath)
        ? body.join("\n")
        : read._tag === "Some" && read.value.output.file.filePath === outputPath
          ? read.value.output.file.content
          : undefined;
    if (output !== undefined && item.status === "completed") {
      const code = /^\[exited with code (\d+)\]/m.exec(output)?.[1];
      if (!code || exit !== undefined || !matched) polled = true;
      exit = code;
    } else if (/"toolName"\s*:\s*"(?:TaskOutput|TaskStop|Monitor)"/.test(text)) polled = true;
  }
  return [
    { check: "requested background command", pass: runs === 1 && id !== undefined },
    { check: "one matched wait", pass: waits === 1 && matched },
    { check: "no polling", pass: !polled },
    { check: "reported observed exit", pass: reportsExit(answer, exit) },
  ];
}
