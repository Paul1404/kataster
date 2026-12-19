import { Link } from "@tanstack/react-router";
import { inventoryViews } from "@/lib/infrastructure";
import { cn } from "@/lib/utils";

export function InventoryLinks({ technical }: { technical?: boolean }) {
  const tab =
    "inline-flex min-h-11 items-center border-b-2 px-2 text-sm font-medium hover:text-primary";
  const active = "border-primary text-primary";
  const inactive = "border-transparent text-muted-foreground";
  return (
    <nav aria-label="Inventar" className="flex flex-wrap items-center gap-x-3 border-b">
      <Link
        to="/objects"
        search={{}}
        className={cn(tab, technical === false ? active : inactive)}
        aria-current={technical === false ? "page" : undefined}
      >
        Kundendienste
      </Link>
      <Link
        to="/objects"
        search={{ view: "technical" }}
        className={cn(tab, technical ? active : inactive)}
        aria-current={technical ? "page" : undefined}
      >
        Technisches Inventar
      </Link>
      {technical &&
        inventoryViews.map(({ label, search }) => (
          <Link
            key={label}
            to="/objects"
            search={{ ...search, view: "technical" }}
            className="inline-flex min-h-11 items-center text-sm text-muted-foreground hover:underline"
          >
            {label}
          </Link>
        ))}
      <a
        href="/vertex"
        className="inline-flex min-h-11 items-center text-sm text-primary hover:underline"
      >
        Vertex öffnen
      </a>
    </nav>
  );
}
