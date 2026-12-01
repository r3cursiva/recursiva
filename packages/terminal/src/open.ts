// The browser for a URL, for the CLI and the TUI (apps/tui).

/**
 * The URL with the system's opener; false when there is none or it failed. No shell: the URL is one argument. macOS and
 * the rest of POSIX only, as the editor's `sh -c` and the Keychain are.
 */
export async function open(url: string): Promise<boolean> {
  try {
    return (
      (await Bun.spawn([process.platform === "darwin" ? "open" : "xdg-open", url], {
        stdio: ["ignore", "ignore", "ignore"],
      }).exited) === 0
    );
  } catch {
    // Bun.spawn throws when the program is not there.
    return false;
  }
}
