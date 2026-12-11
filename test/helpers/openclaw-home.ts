import { mkdirSync, mkdtempSync, realpathSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const VARS = ["HOME", "OPENCLAW_STATE_DIR", "OPENCLAW_HOME"] as const;

/** Points OpenClaw at an empty state directory under a temporary home; `restore` undoes it. */
export function tempOpenclawHome(): { home: string; state: string; media: string; restore: () => void } {
  const saved = VARS.map((name) => [name, process.env[name]] as const);
  const home = realpathSync(mkdtempSync(join(tmpdir(), "mt-home-")));
  const state = join(home, ".openclaw");
  const media = join(state, "media");
  mkdirSync(media, { recursive: true });
  process.env.HOME = home;
  process.env.OPENCLAW_STATE_DIR = state;
  delete process.env.OPENCLAW_HOME;
  return {
    home,
    state,
    media,
    restore: () => {
      for (const [name, value] of saved) {
        if (value === undefined) delete process.env[name];
        else process.env[name] = value;
      }
      rmSync(home, { recursive: true, force: true });
    }
  };
}
