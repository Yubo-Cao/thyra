import { isSshDestination } from "../../shared/sshDestination";
import { t } from "./i18n";

export function validateSshDestination(value: unknown): string {
  if (!isSshDestination(value))
    throw new Error(
      t(
        "SSH destination must be an OpenSSH alias or user@host. Use an OpenSSH config alias for custom ports.",
      ),
    );
  return value;
}
