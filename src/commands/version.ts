import { Command, CommandContext } from "./types.js";
import { formatReleaseMessage, loadReleases } from "../services/release.service.js";

export const versionCommand: Command = {
  name: "version",
  aliases: ["novedades", "changelog", "actualizacion", "cambios"],
  description: "Muestra la versión actual de Empy-Bot y los últimos cambios realizados.",
  execute: async ({ sock, remoteJid, msg }: CommandContext) => {
    const releases = loadReleases();
    if (releases.length === 0) {
      await sock.sendMessage(
        remoteJid,
        { text: "ℹ️ No hay notas de versión cargadas todavía." },
        { quoted: msg as any }
      );
      return;
    }

    const latest = releases[0];
    let text = formatReleaseMessage(latest, false);

    if (releases.length > 1) {
      const previous = releases
        .slice(1, 4)
        .map((r) => `• *v${r.version}* (${r.date}): ${r.title}`)
        .join("\n");
      text += `\n\n🕒 *Versiones anteriores:*\n${previous}`;
    }

    await sock.sendMessage(remoteJid, { text }, { quoted: msg as any });
  },
};
