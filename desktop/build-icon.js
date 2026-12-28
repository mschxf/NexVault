const fs = require("node:fs/promises");
const path = require("node:path");
const sharp = require("sharp");
const pngToIco = require("png-to-ico");

async function main() {
  const assets = path.join(__dirname, "assets");
  const source = path.join(assets, "nexvault-mark.svg");
  const output = path.join(assets, "nexvault.ico");
  const sizes = [16, 24, 32, 48, 64, 128, 256];
  const pngs = await Promise.all(
    sizes.map((size) =>
      sharp(source)
        .resize(size, size, { fit: "contain" })
        .png()
        .toBuffer()
    )
  );
  await fs.writeFile(output, await pngToIco(pngs));
  console.log("Generated Windows icon:", output);
}

main().catch((error) => {
  console.error("Could not generate NexVault icon:", error);
  process.exitCode = 1;
});
