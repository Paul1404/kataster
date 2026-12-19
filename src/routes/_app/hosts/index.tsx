import { createFileRoute, redirect } from "@tanstack/react-router";

export const Route = createFileRoute("/_app/hosts/")({
  beforeLoad: () => {
    throw redirect({ to: "/vertex", replace: true });
  },
});
