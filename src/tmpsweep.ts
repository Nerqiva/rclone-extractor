import { getSetting } from "./db";
import { parseTmpDir, tmp_dir, type TmpDirSpec } from "./tmpdir";
import { app_dir_setting_key, parseAppDir, type AppDirSpec } from "./appdir";

export type TmpDirSettings = {
  scanRoot: string;
  spec: TmpDirSpec | null;
  raw: string;
};

export async function loadTmpDirSettings(
  appDir?: AppDirSpec,
  settings?: Record<string, string>,
): Promise<TmpDirSettings> {
  const scanRoot = settings?.["scan_root"] ?? ((await getSetting("scan_root", "")) ?? "");
  const rawAppDir =
    settings?.[app_dir_setting_key] ??
    ((await getSetting(app_dir_setting_key, "")) ?? "");
  const app = appDir ?? parseAppDir(rawAppDir);
  const raw = (settings?.["tmp_dir"] ?? ((await getSetting("tmp_dir", tmp_dir)) ?? tmp_dir)).trim();
  const spec = raw
    ? parseTmpDir(raw, scanRoot, app)
    : { kind: "relative" as const, value: tmp_dir };
  return { scanRoot, spec, raw };
}
