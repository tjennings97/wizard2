/**
 * The server's clock, as seen from this device. Deadlines (bid turn, seat hold, continue-or-end,
 * time limit) are the server's instants; a device whose clock is off would count down to the
 * wrong moment if it compared them with its own Date.now().
 *
 * Every socket envelope carries the server's send time (`timestamp`). The offset is the server's
 * time minus ours when a message arrives. That includes the message's travel time, so it errs by
 * the latency (well under a second), never by the device's clock error.
 */
let offset = 0;

/** Note the server time an envelope was sent at. Ignores anything unparsable. */
export function noteServerTime(iso: string | undefined): void {
  const t = iso ? Date.parse(iso) : NaN;
  if (!Number.isNaN(t)) offset = t - Date.now();
}

/** Now, by the server's clock (ms since the epoch). */
export function serverNow(): number {
  return Date.now() + offset;
}
