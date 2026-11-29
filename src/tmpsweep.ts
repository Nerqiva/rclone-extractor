import { getSetting } from "./db";
import {
  parseTmpDir,
  TMP_DIR,
  type TmpDirSpec,
} from "./tmpdir";
import { parseTrashDir, TRASH, type TrashDirSpec } from "./archive";

export type TmpDirSettings = {
  scanRoot: string;
  spec: TmpDirSpec | null;
  raw: string;
};

export async function loadTmpDirSettings(
  trashDir?: TrashDirSpec,
  settings?: Record<string, string>,
): Promise<TmpDirSettings> {
  const scanRoot = settings?.["scan_root"] ?? ((await getSetting("scan_root", "")) ?? "");
  const trash =
    trashDir ??
    parseTrashDir(settings?.["trash_dir"] ?? "") ??
    parseTrashDir((await getSetting("trash_dir", TRASH)) ?? TRASH) ??
    parseTrashDir(TRASH)!;
  const raw = (settings?.["tmp_dir"] ?? ((await getSetting("tmp_dir", TMP_DIR)) ?? TMP_DIR)).trim();
  const spec = raw
    ? parseTmpDir(raw, scanRoot, trash)
    : { kind: "relative" as const, value: TMP_DIR };
  return { scanRoot, spec, raw };
}
