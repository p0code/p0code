import { useState } from "react";

import { api, type Container, type Logs, usePoll } from "../api";
import { bytes, percent } from "../format";
import {
  Badge,
  Button,
  Card,
  Empty,
  ErrorNote,
  LogView,
  Modal,
  PageHeader,
  Status,
  stateTone,
  Table,
  useAction,
  useFeedback,
} from "../ui";

const path = (id: string) => `/api/portal/containers/${id}`;

export function ContainersPage() {
  const { data, error, reload } = usePoll<Container[]>("/api/portal/containers", 8000);
  const [logsOf, setLogsOf] = useState<Container>();
  const { busy, run } = useAction();
  const { confirm } = useFeedback();

  const act = async (container: Container, action: "start" | "stop" | "restart") => {
    if (action !== "start") {
      const ok = await confirm({
        title: `${action === "stop" ? "Stop" : "Restart"} ${container.name}?`,
        body: "p0server did not deploy this container. Whatever depends on it will be interrupted.",
        action: action === "stop" ? "Stop" : "Restart",
      });
      if (!ok) return;
    }
    await run(
      container.id + action,
      async () => {
        await api(`${path(container.id)}/actions`, { action });
        reload();
      },
      "Done.",
    );
  };

  return (
    <>
      <PageHeader title="Containers" subtitle="Everything Docker is running on this server." />
      <ErrorNote message={error} />
      <Card>
        {data?.length ? (
          <Table head={["Name", "Status", "Image", "CPU", "Memory", "Actions"]}>
            {data.map((c) => (
              <tr key={c.id}>
                <td className="font-medium">
                  <span className="inline-flex items-center gap-2">
                    {c.name}
                    {c.app ? <Badge>app</Badge> : null}
                  </span>
                </td>
                <td>
                  <Status tone={stateTone(c.state)}>{c.status}</Status>
                </td>
                <td className="max-w-52 font-mono text-xs">
                  <div className="truncate">{c.image}</div>
                  {c.ports ? <div className="truncate text-muted">{c.ports}</div> : null}
                </td>
                <td className="tabular-nums">
                  {c.cpuPercent === null ? "–" : percent(c.cpuPercent)}
                </td>
                <td className="whitespace-nowrap tabular-nums">
                  {c.memoryBytes === null ? "–" : bytes(c.memoryBytes)}
                </td>
                <td>
                  <div className="flex justify-end gap-1">
                    <Button variant="ghost" onClick={() => setLogsOf(c)}>
                      Logs
                    </Button>
                    {c.app ? (
                      <Button
                        variant="ghost"
                        onClick={() => {
                          window.location.hash = `#/apps/${c.app}`;
                        }}
                      >
                        Open app
                      </Button>
                    ) : c.state === "running" ? (
                      <>
                        <Button
                          variant="ghost"
                          busy={busy === `${c.id}restart`}
                          onClick={() => act(c, "restart")}
                        >
                          Restart
                        </Button>
                        <Button
                          variant="ghost"
                          busy={busy === `${c.id}stop`}
                          onClick={() => act(c, "stop")}
                        >
                          Stop
                        </Button>
                      </>
                    ) : (
                      <Button
                        variant="ghost"
                        busy={busy === `${c.id}start`}
                        onClick={() => act(c, "start")}
                      >
                        Start
                      </Button>
                    )}
                  </div>
                </td>
              </tr>
            ))}
          </Table>
        ) : (
          <Empty>{data ? "No containers." : "Loading…"}</Empty>
        )}
      </Card>
      {logsOf ? <LogsDialog container={logsOf} onClose={() => setLogsOf(undefined)} /> : null}
    </>
  );
}

function LogsDialog({ container, onClose }: { container: Container; onClose: () => void }) {
  const { data, error } = usePoll<Logs>(`${path(container.id)}/logs`, 4000);
  return (
    <Modal title={`${container.name} logs`} onClose={onClose} wide>
      <ErrorNote message={error} />
      <LogView lines={data?.lines ?? []} truncated={data?.truncated ?? false} />
    </Modal>
  );
}
