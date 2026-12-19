import { useQuery, useQueryClient } from "@tanstack/react-query";
import { createFileRoute, Link } from "@tanstack/react-router";
import { Pencil, Plus, Trash2, Users } from "lucide-react";
import { useState } from "react";
import { toast } from "sonner";
import { CustomerForm, type CustomerRecord } from "@/components/customers/customer-form";
import { CapabilityDots } from "@/components/map/capability-dots";
import { PageHeader } from "@/components/page-header";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Card } from "@/components/ui/card";
import { KIND_LABEL } from "@/lib/customer";
import { orpc, orpcClient } from "@/lib/orpc";

export const Route = createFileRoute("/_app/customers/")({
  component: CustomersPage,
});

const STATUS_LABEL: Record<string, string> = {
  active: "aktiv",
  prospect: "Interessent",
  churned: "abgewandert",
};

function CustomersPage() {
  const queryClient = useQueryClient();
  const [editing, setEditing] = useState<CustomerRecord | null>(null);
  const [creating, setCreating] = useState(false);

  const locationsQuery = useQuery(orpc.customers.list.queryOptions());
  const customers = locationsQuery.data ?? [];

  async function invalidateAll() {
    await Promise.all([
      queryClient.invalidateQueries({ queryKey: orpc.customers.key() }),
      queryClient.invalidateQueries({ queryKey: orpc.assets.key() }),
      queryClient.invalidateQueries({ queryKey: orpc.mail.mailboxes.list.key() }),
      queryClient.invalidateQueries({ queryKey: orpc.dashboard.key() }),
      queryClient.invalidateQueries({ queryKey: orpc.resources.key() }),
    ]);
  }

  async function handleDelete(id: string) {
    if (!confirm("Diesen Kunden löschen? Das lässt sich nicht rückgängig machen.")) return;
    try {
      await orpcClient.customers.remove({ id });
      await invalidateAll();
    } catch (e) {
      toast.error(e instanceof Error ? e.message : "Kunde konnte nicht gelöscht werden");
    }
  }

  return (
    <div>
      <PageHeader
        title="Kunden"
        description="Domains, Postfächer und SES-Mandanten je Kunde."
        actions={
          !creating &&
          !editing && (
            <>
              <Button asChild variant="outline" className="min-h-11">
                <Link to="/objects" search={{ owner: "unassigned", status: "active" }}>
                  Offene Zuordnungen
                </Link>
              </Button>
              <Button className="min-h-11" onClick={() => setCreating(true)}>
                <Plus className="size-4" />
                Neuer Kunde
              </Button>
            </>
          )
        }
      />

      <div className="p-4 sm:p-8">
        <div className="space-y-6">
          {(creating || editing) && (
            <CustomerForm
              location={editing ?? undefined}
              onDone={() => {
                setCreating(false);
                setEditing(null);
              }}
              onCancel={() => {
                setCreating(false);
                setEditing(null);
              }}
            />
          )}

          {locationsQuery.isError ? (
            <Card className="p-8 text-center text-sm text-red-500">
              Kunden konnten nicht geladen werden. Bitte erneut versuchen.
            </Card>
          ) : customers.length === 0 && !creating ? (
            <Card className="p-8 text-center text-sm text-muted-foreground">
              Noch keine Kunden. Lege einen an, um ihm Ressourcen zuzuordnen.
            </Card>
          ) : (
            <div className="grid gap-3 md:grid-cols-2 xl:grid-cols-3 2xl:grid-cols-4">
              {customers.map((loc) => (
                <Card key={loc.id} className="flex min-w-0 items-start justify-between gap-2 p-3">
                  <Link
                    to="/customers/$id"
                    params={{ id: loc.id }}
                    className="group min-w-0 flex-1"
                  >
                    <div className="flex flex-wrap items-center gap-2">
                      <span className="truncate font-medium group-hover:underline">{loc.name}</span>
                      {loc.customerNumber && (
                        <span className="shrink-0 font-mono text-xs text-muted-foreground">
                          {loc.customerNumber}
                        </span>
                      )}
                    </div>
                    <div className="mt-1.5 flex flex-wrap items-center gap-1.5">
                      <Badge variant="muted">{KIND_LABEL[loc.kind]}</Badge>
                      {loc.status !== "active" && (
                        <Badge variant="outline">{STATUS_LABEL[loc.status] ?? loc.status}</Badge>
                      )}
                    </div>
                    {loc.address && (
                      <div className="mt-1.5 truncate text-xs text-muted-foreground">
                        {loc.address}
                      </div>
                    )}
                    <div className="mt-2 flex items-center justify-between gap-2">
                      <span className="flex items-center gap-1.5 text-xs text-muted-foreground">
                        <Users className="size-3.5" />
                        {loc.resourceCount} {loc.resourceCount === 1 ? "Ressource" : "Ressourcen"}
                      </span>
                      <CapabilityDots
                        capabilities={{
                          hasDns: loc.hasDns,
                          hasMail: loc.hasMail,
                          hasWeb: loc.hasWeb,
                          hasRegistry: loc.hasRegistry,
                          hasCloudfront: loc.hasCloudfront,
                          registryExpiresAt: loc.registryExpiresAt,
                        }}
                        size={13}
                      />
                    </div>
                  </Link>
                  <div className="flex shrink-0 gap-1">
                    <Button
                      variant="ghost"
                      size="icon"
                      className="size-11"
                      onClick={() => {
                        setCreating(false);
                        setEditing(loc);
                      }}
                      aria-label="Kunde bearbeiten"
                    >
                      <Pencil className="size-4" />
                    </Button>
                    <Button
                      variant="ghost"
                      size="icon"
                      className="size-11"
                      onClick={() => handleDelete(loc.id)}
                      aria-label="Kunde löschen"
                    >
                      <Trash2 className="size-4" />
                    </Button>
                  </div>
                </Card>
              ))}
            </div>
          )}
        </div>
      </div>
    </div>
  );
}
