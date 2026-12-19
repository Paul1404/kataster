export const inventoryViews = [
  { label: "Hosts", search: { type: "host" } },
  { label: "Container", search: { type: "container" } },
  { label: "AWS-Infrastruktur", search: { provider: "aws" } },
] as const;

export const manualProviders = ["contabo", "aws", "other"] as const;
const providerNames: Record<string, string> = {
  aws: "AWS",
  contabo: "Contabo",
  other: "Sonstige",
  stalwart: "Stalwart",
  hetzner: "Hetzner",
  railway: "Railway",
  mailcow: "Mailcow",
  backblaze: "Backblaze B2",
};
export const providerLabel = (id: string) => providerNames[id] ?? id;
export function compareProviders(a: string, b: string) {
  const rank = (id: string) => (id === "contabo" ? 0 : id === "aws" ? 1 : 2);
  return rank(a) - rank(b) || providerLabel(a).localeCompare(providerLabel(b), "de");
}
