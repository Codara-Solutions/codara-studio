import { isIPv4 } from "node:net";
import { hostname, networkInterfaces } from "node:os";
import { isPrivateOrLocalAddress } from "../remote-access/pairing";

// Where a computer may listen for others, and which others it may meet there.

/** Tailscale's range. Phone networks use it too, so by itself it proves nothing. */
export function isTailscaleAddress(address: string | undefined | null): boolean {
  const parts = /^(?:::ffff:)?100\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/i.exec(address ?? "");
  return !!parts && Number(parts[1]) >= 64 && Number(parts[1]) <= 127 && Number(parts[2]) <= 255 && Number(parts[3]) <= 255;
}

export interface OwnAddress { address: string; tailscale: boolean }

const MAX_ADDRESSES = 6;
// Containers and virtual machines on this computer: nobody else is there.
const INNER = /^(?:docker|br-|veth|virbr|vmnet|vboxnet|podman|cni|flannel|lxc|lxd|bridge\d)/i;

const CARRIER = /^(?:ppp|wwan|wwp|rmnet|pdp_ip)/i;

/** This computer's own private and Tailscale IPv4 addresses, Tailscale last. */
export function ownAddresses(interfaces = networkInterfaces()): OwnAddress[] {
  const found: OwnAddress[] = [];
  for (const [name, entries] of Object.entries(interfaces)) {
    if (INNER.test(name)) continue;
    for (const entry of entries ?? []) {
      if (entry.internal || entry.family !== "IPv4" || found.some(({ address }) => address === entry.address)) continue;
      // On a carrier's network 100.64/10 is the carrier's, on a dialled link as
      // a /32 too. Tailscale's own interface is a /32 on every system.
      const tailscale = isTailscaleAddress(entry.address) && !CARRIER.test(name) && (/tailscale|^utun|^ts/i.test(name) || entry.netmask === "255.255.255.255");
      if (tailscale || isPrivateOrLocalAddress(entry.address) && !entry.address.startsWith("169.254.")) {
        found.push({ address: entry.address, tailscale });
      }
    }
  }
  return found.sort((a, b) => Number(a.tailscale) - Number(b.tailscale)).slice(0, MAX_ADDRESSES);
}

/** Who may use a link here: the local network, and Tailscale when this computer is on it. */
export function mayPairFrom(address: string | undefined, own: readonly OwnAddress[]): boolean {
  return isPrivateOrLocalAddress(address) || isTailscaleAddress(address) && own.some(({ tailscale }) => tailscale);
}

/** What a link, or the other computer itself, may tell us to connect to. */
export function isDialable(address: string): boolean {
  // isIPv4 refuses "010.0.0.1", which the system would read as 8.0.0.1.
  return isIPv4(address) && (isTailscaleAddress(address) || isPrivateOrLocalAddress(address)) || LOCAL_NAME.test(address);
}

const LOCAL_NAME = /^[a-z0-9](?:[a-z0-9-]{0,62})\.local$/i;

/** The name other computers of the network can look up, for when the address changes. */
export function localName(name = hostname()): string | null {
  const local = `${name.replace(/\.(?:local|lan|home)$/i, "")}.local`;
  return LOCAL_NAME.test(local) ? local : null;
}
