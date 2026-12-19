// ------------------------------------------------------------
// web-dist/ を走査して src/server/assets.generated.ts (base64 マップ) を生成する。
// web-dist が無ければ空マップを生成する (サーバーはプレースホルダを配信する)。
// ------------------------------------------------------------
import { existsSync, mkdirSync, readdirSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { join, relative, sep } from "node:path";

const root = join(import.meta.dir, "..");
const distDir = join(root, "web-dist");
const outPath = join(root, "src", "server", "assets.generated.ts");

const assets: Record<string, string> = {};
if (existsSync(distDir)) {
  const walk = (dir: string) => {
    for (const name of readdirSync(dir).sort()) {
      const full = join(dir, name);
      if (statSync(full).isDirectory()) walk(full);
      else {
        const key = relative(distDir, full).split(sep).join("/");
        assets[key] = readFileSync(full).toString("base64");
      }
    }
  };
  walk(distDir);
} else {
  console.warn("[embed-assets] web-dist が無いため空マップを生成します");
}

mkdirSync(join(root, "src", "server"), { recursive: true });
const body = `// 自動生成ファイル (scripts/embed-assets.ts)。編集しないこと。gitignore 済み。
export const assets: Record<string, string> = ${JSON.stringify(assets, null, 1)};
`;
writeFileSync(outPath, body);
console.log(`[embed-assets] ${Object.keys(assets).length} 件のアセットを ${outPath} に埋め込みました`);
