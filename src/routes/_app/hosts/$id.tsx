import { createFileRoute, redirect } from "@tanstack/react-router";

export const Route = createFileRoute("/_app/hosts/$id")({
  beforeLoad: () => {
    throw redirect({ to: "/vertex", replace: true });
  },
});
