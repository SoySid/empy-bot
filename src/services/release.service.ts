import fs from "node:fs";
import path from "node:path";
import { WASocket } from "@whiskeysockets/baileys";
import { z } from "zod";
import { prisma, withWriteLock } from "./db/prisma.js";

const RELEASE_META_KEY = "meta:last_announced_version";
const RELEASES_FILE = path.resolve(process.cwd(), "src", "config", "releases.json");

const releaseSchema = z.object({
  version: z.string().min(1),
  date: z.string().min(1),
  title: z.string().min(1),
  changes: z.array(z.string().min(1)).min(1),
});

const releasesListSchema = z.array(releaseSchema).min(1);

export type ReleaseEntry = z.infer<typeof releaseSchema>;

let announcementCheckedInProcess = false;

export function loadReleases(): ReleaseEntry[] {
  try {
    if (!fs.existsSync(RELEASES_FILE)) return [];
    const raw = fs.readFileSync(RELEASES_FILE, "utf8");
    const parsed = releasesListSchema.safeParse(JSON.parse(raw));
    if (!parsed.success) {
      console.warn("[Release] Formato inválido en releases.json:", parsed.error.issues[0]?.message);
      return [];
    }
    return parsed.data;
  } catch (err: any) {
    console.warn("[Release] Error leyendo releases.json:", err?.message || err);
    return [];
  }
}

export function getLatestRelease(): ReleaseEntry | null {
  const releases = loadReleases();
  return releases[0] ?? null;
}

export function formatReleaseMessage(release: ReleaseEntry, isAutoAnnouncement = false): string {
  const header = isAutoAnnouncement
    ? `🚀 *Actualización de Empy-Bot v${release.version}*`
    : `📦 *Empy-Bot v${release.version}* (${release.date})`;

  const bullets = release.changes.map((c) => `• ${c}`).join("\n");
  const footer = isAutoAnnouncement
    ? `\n\n💡 _Mandá \`!version\` cuando quieras ver los cambios._`
    : "";

  return `${header}\n_${release.title}_\n\n📋 *Cambios realizados:*\n${bullets}${footer}`;
}

export async function announceNewReleaseIfNeeded(
  sock: WASocket,
  targetGroupJid: string
): Promise<boolean> {
  if (!targetGroupJid || announcementCheckedInProcess) return false;

  const latest = getLatestRelease();
  if (!latest) return false;

  announcementCheckedInProcess = true;

  try {
    const existing = await prisma.baileysSession.findUnique({
      where: { key: RELEASE_META_KEY },
      select: { value: true },
    });

    if (existing?.value === latest.version) {
      return false;
    }

    const text = formatReleaseMessage(latest, true);
    await sock.sendMessage(targetGroupJid, { text });

    await withWriteLock(async () => {
      await prisma.baileysSession.upsert({
        where: { key: RELEASE_META_KEY },
        update: { value: latest.version },
        create: { key: RELEASE_META_KEY, value: latest.version },
      });
    });

    console.log(`[Release] 📢 Anunciada actualización v${latest.version} en el grupo.`);
    return true;
  } catch (err: any) {
    announcementCheckedInProcess = false;
    console.warn("[Release] Error verificando/anunciando versión:", err?.message || err);
    return false;
  }
}
