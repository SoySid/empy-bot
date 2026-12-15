import assert from "node:assert/strict";
import { extractTargetUrl } from "../src/commands/download.js";
import {
  extractInstagramEmbedMedia,
  normalizeInstagramUrl,
  unwrapInstagramLoginNext,
} from "../src/services/media.service.js";

function runTests(): void {
  console.log("1. Probando unwrapInstagramLoginNext y normalizeInstagramUrl...");
  const loginRedirectUrl =
    "https://www.instagram.com/accounts/login/?next=https%3A%2F%2Fwww.instagram.com%2Freel%2FDg0Onm7xIqD%2F%3Figsh%3Dabc123";
  assert.equal(
    unwrapInstagramLoginNext(loginRedirectUrl),
    "https://www.instagram.com/reel/Dg0Onm7xIqD/?igsh=abc123"
  );
  assert.equal(
    normalizeInstagramUrl(loginRedirectUrl),
    "https://www.instagram.com/reel/Dg0Onm7xIqD/"
  );

  const relativeNextUrl =
    "https://www.instagram.com/accounts/login/?next=%2Fp%2FDgEmerrG5cy%2F%3Futm_source%3Dig_web";
  assert.equal(
    normalizeInstagramUrl(relativeNextUrl),
    "https://www.instagram.com/p/DgEmerrG5cy/"
  );

  const ssrfNextUrl =
    "https://www.instagram.com/accounts/login/?next=http%3A%2F%2F127.0.0.1%2Fadmin";
  assert.equal(unwrapInstagramLoginNext(ssrfNextUrl), ssrfNextUrl);

  assert.equal(
    normalizeInstagramUrl("https://www.instagram.com/share/reel/BAI7xYz999/?igsh=foo"),
    "https://www.instagram.com/share/reel/BAI7xYz999/"
  );
  console.log("   OK: unwrapInstagramLoginNext y normalizeInstagramUrl verificados.");

  console.log("2. Probando extractTargetUrl en enlaces sin vista previa y sin https://...");
  assert.equal(
    extractTargetUrl({
      cleanText: "",
      body: "!d",
      quotedMsg: { conversation: "mirá esto instagram.com/reel/DgB5vIZq55m/?igsh=xyz" },
    }),
    "https://instagram.com/reel/DgB5vIZq55m/?igsh=xyz"
  );

  assert.equal(
    extractTargetUrl({
      cleanText: "www.instagram.com/p/DgEmerrG5cy/",
      body: "!d www.instagram.com/p/DgEmerrG5cy/",
      quotedMsg: undefined,
    }),
    "https://www.instagram.com/p/DgEmerrG5cy/"
  );

  assert.equal(
    extractTargetUrl({
      cleanText: "",
      body: "!d",
      quotedMsg: {
        ephemeralMessage: {
          message: {
            editedMessage: {
              message: {
                extendedTextMessage: {
                  text: "https://www.instagram.com/reel/DfW_rZRBEU4/?bqrl=123",
                },
              },
            },
          },
        },
      },
    }),
    "https://www.instagram.com/reel/DfW_rZRBEU4/?bqrl=123"
  );
  console.log("   OK: extractTargetUrl verificado en texto plano, sin protocolo y wrappers anidados.");

  console.log("3. Probando extractInstagramEmbedMedia (video_url, video_versions y display_url)...");
  const embedWithVideoVersions = `
    <div class="Caption"><a class="CaptionUsername">@usuario</a>Hola mundo<div class="CaptionComments"></div></div>
    <script>{"video_versions":[{"url":"https:\\/\\/scontent.cdninstagram.com\\/v\\/clip.mp4?_nc_ht=scontent&amp;oh=1"}]}</script>
  `;
  const parsedVid = extractInstagramEmbedMedia(embedWithVideoVersions);
  assert.ok(parsedVid);
  assert.equal(parsedVid.type, "video");
  assert.equal(parsedVid.mediaUrl, "https://scontent.cdninstagram.com/v/clip.mp4?_nc_ht=scontent&oh=1");

  const embedWithDisplayUrl = `
    <script>{"display_url":"https:\\/\\/scontent.cdninstagram.com\\/v\\/pic.jpg\\u0026oh=2"}</script>
  `;
  const parsedImg = extractInstagramEmbedMedia(embedWithDisplayUrl);
  assert.ok(parsedImg);
  assert.equal(parsedImg.type, "image");
  assert.equal(parsedImg.mediaUrl, "https://scontent.cdninstagram.com/v/pic.jpg&oh=2");
  console.log("   OK: extractInstagramEmbedMedia verificado.");

  console.log("✅ Todos los tests de Instagram pasaron.");
}

runTests();
