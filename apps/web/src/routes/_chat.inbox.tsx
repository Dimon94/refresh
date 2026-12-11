import { createFileRoute, redirect } from "@tanstack/react-router";

export const Route = createFileRoute("/_chat/inbox")({
  beforeLoad: () => {
    throw redirect({ to: "/", replace: true });
  },
});
