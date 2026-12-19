const label = /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/;
const controllerKind = /^(deployment|statefulset|daemonset)s?$/i;

export function parseController(site: unknown, value: unknown) {
  if (typeof site !== "string" || !label.test(site) || typeof value !== "string") return null;
  const [kind, controller, name, ...extra] = value.split("/");
  if (
    !kind ||
    !controllerKind.test(kind) ||
    !controller ||
    controller.length > 253 ||
    !controller.split(".").every((part) => label.test(part)) ||
    !name ||
    !label.test(name) ||
    extra.length
  )
    return null;
  return { namespace: site, kind, controller, name };
}
