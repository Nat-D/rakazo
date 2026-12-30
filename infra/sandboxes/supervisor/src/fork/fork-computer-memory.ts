import { parseMemoryBytes } from "../computer-spec.js";

/**
 * fork: the self-host's default memory ceiling for a bot computer
 * (scripts/self-host/README.md, "Computer memory").
 *
 * It only replaces upstream's built-in default. RAKAZO_COMPUTER_MEMORY, when set and not blank,
 * still wins wherever it comes from (the unit's environment or `.env`). Unset or blank keeps
 * upstream's default, so only a host that sets this variable behaves differently.
 *
 * It is a separate variable, not RAKAZO_COMPUTER_MEMORY itself, because the self-host sets it in a
 * systemd drop-in. A drop-in RAKAZO_COMPUTER_MEMORY would beat an explicit `.env` value (loadRootEnv
 * never overrides the process environment), and would itself lose to a blank one if the unit read
 * `.env` with EnvironmentFile= (systemd lets those files override Environment=).
 */
export const FORK_COMPUTER_MEMORY_DEFAULT_ENV = "FORK_COMPUTER_MEMORY_DEFAULT";

export function forkComputerMemoryDefault(
  upstreamDefault: string,
  env: Readonly<Record<string, string | undefined>> = process.env,
): string {
  const raw = env[FORK_COMPUTER_MEMORY_DEFAULT_ENV];
  if (raw === undefined || raw.trim() === "") return upstreamDefault;
  // Validated under its own name, so a typo in the drop-in fails the supervisor's startup with
  // this variable in the message rather than RAKAZO_COMPUTER_MEMORY, which nobody set.
  parseMemoryBytes(FORK_COMPUTER_MEMORY_DEFAULT_ENV, raw);
  return raw;
}
