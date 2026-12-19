import { Link } from "@tanstack/react-router";
import { inventoryViews } from "@/lib/infrastructure";

export function InventoryLinks() {
  return (
    <nav aria-label="Inventar direkt öffnen" className="flex flex-wrap gap-2">
      {inventoryViews.map(({ label, search }) => (
        <Link
          key={label}
          to="/objects"
          search={search}
          activeOptions={{ exact: true }}
          className="inline-flex min-h-11 items-center rounded-md border px-3 text-sm hover:bg-accent [&.active]:border-primary [&.active]:text-primary"
        >
          {label}
        </Link>
      ))}
      <Link
        to="/objects"
        search={{}}
        activeOptions={{ exact: true }}
        className="inline-flex min-h-11 items-center px-2 text-sm text-muted-foreground hover:underline"
      >
        Alle aktiven Objekte
      </Link>
    </nav>
  );
}
