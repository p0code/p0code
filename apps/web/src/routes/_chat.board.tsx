import { createFileRoute } from "@tanstack/react-router";

import { AgentsBoardPage } from "../components/board/AgentsBoardPage";

export const Route = createFileRoute("/_chat/board")({
  component: AgentsBoardPage,
});
