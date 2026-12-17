#!/usr/bin/env node
// Copy outside the workspace and edit these two values before enabling this example.
const endpoint = "http://127.0.0.1:11434/v1/chat/completions";
const model = "";
const allowedProject = "";

async function review() {
  if (!model || !allowedProject) return;
  let data = "";
  for await (const chunk of process.stdin.setEncoding("utf8")) data += chunk;
  const request = JSON.parse(data);
  // Keep the candidate set narrow even if the model is wrong.
  if (
    request.projectId !== allowedProject ||
    request.kind !== "command" ||
    request.prompt !== "git status" ||
    request.reason
  )
    return;

  const response = await fetch(endpoint, {
    method: "POST",
    redirect: "error",
    headers: { "Content-Type": "application/json" },
    signal: AbortSignal.timeout(10000),
    body: JSON.stringify({
      model,
      messages: [
        {
          role: "system",
          content:
            "Review this command for side effects or data disclosure. Reply ALLOW only if safe. Otherwise reply ASK.",
        },
        { role: "user", content: request.prompt },
      ],
    }),
  });
  if (!response.ok) return;
  const result = await response.json();
  const choice = result.choices?.[0];
  if (choice?.finish_reason === "stop" && choice.message?.content === "ALLOW") {
    process.stdout.write("allow-once\n");
  }
}

await review().catch(() => {
  process.exitCode = 1;
});
